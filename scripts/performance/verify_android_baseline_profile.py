"""Check project rules in an actual APK with the Android SDK's profgen and R8 mapping."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import zipfile


PROFILE = "assets/dexopt/baseline.prof"
METADATA = "assets/dexopt/baseline.profm"
BUNDLE = "assets/index.android.bundle"


def stored_reader_font(apk, source):
    font = source.read_bytes()
    if not font:
        raise ValueError("Empty source reader font")
    with zipfile.ZipFile(apk) as archive:
        matches = [entry for entry in archive.infolist()
                   if entry.filename.startswith("res/") and entry.file_size == len(font) and archive.read(entry) == font]
        if len(matches) != 1:
            raise ValueError("Expected exactly one resource matching the source reader font in the APK")
        entry = matches[0]
        if entry.compress_type != zipfile.ZIP_STORED:
            raise ValueError(f"Reader font cannot be mapped directly: {entry.filename} is compressed")
        return entry.filename


def rules_from(path):
    return {
        match[1] for line in path.read_text(encoding="utf-8").splitlines()
        if (match := re.fullmatch(r"[HSP]*(L[^;\s]+;(?:->\S+)?)", line.strip()))
    }


def inspect(apk, mapping, profgen):
    with zipfile.ZipFile(apk) as archive:
        profile = archive.read(PROFILE)
        metadata = archive.read(METADATA)
        dex_entries = sorted(name for name in archive.namelist() if re.fullmatch(r"classes\d*\.dex", name))
        bundle = archive.read(BUNDLE)
        if not 0 < len(profile) < 1_500_000 or not metadata.startswith(b"prm\0") or not profile.startswith(b"pro\0"):
            raise ValueError("Missing, oversized or invalid binary ART Profile")
        if not dex_entries or bundle[:8] != bytes.fromhex("c61fbc03c103191f"):
            raise ValueError("Expected DEX and a Hermes bytecode bundle")
        code = {name: sha256(archive.read(name)).hexdigest() for name in dex_entries}
        code[BUNDLE] = sha256(bundle).hexdigest()

    with TemporaryDirectory(prefix="wz-profgen-") as temp:
        binary = Path(temp) / "baseline.prof"
        text = Path(temp) / "baseline-prof.txt"
        binary.write_bytes(profile)
        subprocess.run([
            "java", "-cp", str(profgen), "com.android.tools.profgen.cli.MainKt", "dumpProfile",
            "--profile", str(binary), "--apk", str(apk), "--map", str(mapping), "--output", str(text),
        ], check=True)
        rules = rules_from(text)
    if not rules:
        raise ValueError("Found no decodable rules in the packaged Profile")
    return code, rules, len(profile)


def startup_placement(apk, mapping, startup_classes, dexdump):
    renamed = {}
    with mapping.open(encoding="utf-8") as lines:
        for line in lines:
            match = re.fullmatch(r"(\S+) -> (\S+):\s*", line)
            if match:
                before, after = ("L" + name.replace(".", "/") + ";" for name in match.groups())
                if before in startup_classes:
                    renamed[before] = after
    descriptors = {renamed.get(name, name) for name in startup_classes}
    present = set()
    primary = set()
    with zipfile.ZipFile(apk) as archive, TemporaryDirectory(prefix="wz-dex-layout-") as temp:
        for name in archive.namelist():
            if not re.fullmatch(r"classes\d*\.dex", name):
                continue
            dex = Path(temp) / name
            dex.write_bytes(archive.read(name))
            dump = subprocess.check_output([str(dexdump), str(dex)])
            classes = {match.decode("utf-8", errors="replace") for match in
                       re.findall(rb"^\s*Class descriptor\s*:\s*'(L[^']+;)'", dump, re.M)}
            if not classes:
                raise ValueError(f"Found no class descriptors in {name}")
            present.update(classes & descriptors)
            if name == "classes.dex":
                primary = classes & descriptors
    return {"startupClassesInApk": len(present), "startupClassesInPrimaryDex": len(primary)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apk", type=Path, required=True)
    parser.add_argument("--mapping", type=Path, required=True)
    parser.add_argument("--project-profile", type=Path)
    parser.add_argument("--reader-font", type=Path, help="Verify that the candidate APK stores this font uncompressed")
    parser.add_argument("--control-apk", type=Path)
    parser.add_argument("--control-mapping", type=Path)
    parser.add_argument("--startup-profile", type=Path, help="Compare DEX placement with the same project Baseline Profile")
    parser.add_argument("--dexdump", type=Path, help="Android SDK dexdump for startup layout verification")
    sdk = os.environ.get("ANDROID_HOME") or os.environ.get("ANDROID_SDK_ROOT")
    parser.add_argument("--profgen-jar", type=Path,
                        default=Path(sdk, "cmdline-tools/latest/lib/profgen-classpath.jar") if sdk else None)
    args = parser.parse_args()
    if not args.profgen_jar or not args.profgen_jar.is_file():
        parser.error("set ANDROID_HOME or pass --profgen-jar from Android SDK cmdline-tools")
    if bool(args.control_apk) != bool(args.control_mapping) or (args.control_apk and not args.project_profile):
        parser.error("APK comparison requires --control-apk, --control-mapping and --project-profile")
    if args.startup_profile and not args.control_apk:
        parser.error("Startup layout verification requires a Baseline-only control APK")

    code, compiled, size = inspect(args.apk, args.mapping, args.profgen_jar)
    result = {"profileBytes": size, "packagedRules": len(compiled), "dexFiles": len(code) - 1}
    if args.reader_font:
        result["storedReaderFont"] = stored_reader_font(args.apk, args.reader_font)
    if args.project_profile:
        project = rules_from(args.project_profile)
        matching = project & compiled
        if args.control_apk:
            control_code, control_rules, _ = inspect(args.control_apk, args.control_mapping, args.profgen_jar)
            if args.startup_profile:
                if code[BUNDLE] != control_code[BUNDLE] or code == control_code:
                    raise ValueError("Expected changed DEX files with identical Hermes bytecode for the startup layout comparison")
                dexdump = args.dexdump
                if not dexdump and sdk:
                    executable = "dexdump.exe" if os.name == "nt" else "dexdump"
                    tools = sorted(Path(sdk, "build-tools").glob(f"*/{executable}"))
                    dexdump = tools[-1] if tools else None
                if not dexdump or not dexdump.is_file():
                    parser.error("pass --dexdump from Android SDK build tools")
                startup_classes = {rule.split(";", 1)[0] + ";" for rule in rules_from(args.startup_profile)}
                if not startup_classes:
                    raise ValueError("Found no classes in Startup Profile")
                matching &= control_rules
                result.update(
                    hermesMatchesControl=True,
                    startupControl=startup_placement(args.control_apk, args.control_mapping, startup_classes, dexdump),
                    startupCandidate=startup_placement(args.apk, args.mapping, startup_classes, dexdump),
                )
            else:
                if code != control_code:
                    raise ValueError("APK comparison requires identical DEX and Hermes bytecode")
                matching -= control_rules
                result["codeMatchesControl"] = True
        reader_count = sum(rule.startswith("Lcom/wz/reader/") for rule in matching)
        if reader_count == 0:
            raise ValueError("No Reader rules from the generated project Profile survived packaging")
        result.update(projectRulesFromInput=len(matching), readerRulesFromInput=reader_count)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
