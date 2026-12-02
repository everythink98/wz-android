package com.wz.reader.hermessamplingtest;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Application;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Point;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Process;
import android.os.SystemClock;
import android.os.Trace;
import android.util.Base64;
import android.util.Log;
import android.view.Display;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.LinkedHashSet;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.zip.GZIPOutputStream;
import org.json.JSONObject;

/** The test shares the optimized target's process and uses only Android framework classes. */
public final class HermesReturnInstrumentation extends Instrumentation {
    private static final String READER = "com.wz.reader";
    private static final String DETAIL = "topic-detail-loaded";
    private static final int CONTENT_TIMEOUT_MS = 45_000;
    private Bundle arguments;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        arguments = args;
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            sampleReturns();
            result.putString("wzComplete", "true");
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putString("wzFailure", Log.getStackTraceString(failure));
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private void sampleReturns() throws Exception {
        Context target = getTargetContext();
        require(READER.equals(target.getPackageName()) && READER.equals(Application.getProcessName()), "Wrong target process");
        require((target.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) == 0, "Expected an ordinary release");
        require(target.getPackageManager().checkSignatures(READER, getContext().getPackageName()) == PackageManager.SIGNATURE_MATCH, "Signer mismatch");
        String sha = sha256(new File(target.getApplicationInfo().sourceDir));
        String testSha = sha256(new File(getContext().getApplicationInfo().sourceDir));
        require(sha.equals(arguments.getString("expectedSha")) && testSha.equals(arguments.getString("testSha")), "APK identity mismatch");
        JSONObject topic = new JSONObject(new String(Base64.decode(arguments.getString("topic"), Base64.URL_SAFE), StandardCharsets.UTF_8));
        int rounds = Integer.parseInt(arguments.getString("rounds", "3"));
        require(rounds >= 1 && rounds <= 10, "Expected 1–10 return samples");

        UiAutomation ui = getUiAutomation();
        AccessibilityServiceInfo service = ui.getServiceInfo();
        service.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS |
            AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        ui.setServiceInfo(service);
        Intent launch = target.getPackageManager().getLaunchIntentForPackage(READER);
        require(launch != null, "Missing target launch intent");
        target.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        String source = topic.getString("source");
        Pattern feed = Pattern.compile("feed-outcome-(data|partial)-" + Pattern.quote(source) + "-.*");
        Rect tab = new Rect();
        awaitTree(ui, root -> has(root, n -> {
            if (!("feed-source-" + source).equals(resource(n)) || !n.isVisibleToUser()) return false;
            n.getBoundsInScreen(tab);
            return !tab.isEmpty();
        }), "Public source tab unavailable");
        long tap = SystemClock.uptimeMillis();
        touch(ui, tap, MotionEvent.ACTION_DOWN, tab.centerX(), tab.centerY());
        touch(ui, tap, MotionEvent.ACTION_UP, tab.centerX(), tab.centerY());
        awaitTree(ui, root -> has(root, n -> feed.matcher(resource(n)).matches()) &&
            has(root, n -> "feed-topic-first".equals(resource(n))), "Initial public Feed content unavailable");
        Class<?> profiler = target.getClassLoader().loadClass("com.facebook.hermes.instrumentation.HermesSamplingProfiler");
        Method enable = profiler.getMethod("enable"), dump = profiler.getMethod("dumpSampledTraceToFile", String.class), disable = profiler.getMethod("disable");
        for (int i = 1; i <= rounds; i++) {
            openTopic(target, ui, topic);
            File raw = File.createTempFile("hermes-return-", ".json", target.getCacheDir());
            try {
                JSONObject window = new JSONObject().put("clockStart", clocks());
                enable.invoke(null);
                try {
                    SystemClock.sleep(140);
                    Trace.beginSection("wz.hermes.back." + i);
                    try {
                        long down = SystemClock.uptimeMillis();
                        window.put("injectBeginNs", System.nanoTime());
                        require(injectBack(ui, down, down, KeyEvent.ACTION_DOWN), "Back down rejected");
                        long up = SystemClock.uptimeMillis();
                        require(injectBack(ui, down, up, KeyEvent.ACTION_UP), "Back up rejected");
                        window.put("injectEndNs", System.nanoTime()).put("keyDownUptimeMs", down).put("keyUpUptimeMs", up);
                    } finally {
                        Trace.endSection();
                    }
                    // Avoid accessibility tree traversal on the target UI thread during the measured 300 ms.
                    SystemClock.sleep(320);
                    dump.invoke(null, raw.getAbsolutePath());
                } finally {
                    disable.invoke(null);
                }
                awaitTree(ui, root -> !has(root, n -> DETAIL.equals(resource(n))) &&
                    has(root, n -> feed.matcher(resource(n)).matches()) &&
                    !has(root, n -> "linuxdo-read-recovery-close".equals(resource(n))), "Feed not restored after Back");
                window.put("feedConfirmedNs", System.nanoTime()).put("clockEnd", clocks());
                JSONObject profile = new JSONObject(new String(Files.readAllBytes(raw.toPath()), StandardCharsets.UTF_8));
                require(profile.getJSONArray("samples").length() > 0, "Hermes returned no samples");
                JSONObject capturedTopic = new JSONObject().put("source", source).put("id", topic.getString("id"));
                sendReport(new JSONObject().put("schema", 2).put("round", i).put("topic", capturedTopic).put("targetSha256", sha)
                    .put("runnerSha256", testSha).put("pid", Process.myPid()).put("window", window).put("profile", profile));
            } finally {
                Files.deleteIfExists(raw.toPath());
            }
        }
    }

    private static void openTopic(Context target, UiAutomation ui, JSONObject topic) throws Exception {
        Uri link = new Uri.Builder().scheme("exp+wz-android").authority("open-topic")
            .appendQueryParameter("url", topic.getString("url")).build();
        target.startActivity(new Intent(Intent.ACTION_VIEW, link).setPackage(READER).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        String topicId = "topic-screen-" + topic.getString("source") + "-" + topic.getString("id");
        String title = topic.getString("title");
        // The selectable article lives in a native sibling of the active route marker.
        awaitTree(ui, root -> has(root, n -> topicId.equals(resource(n)) && n.isVisibleToUser()) &&
            has(root, n -> DETAIL.equals(resource(n)) && n.isVisibleToUser()) &&
            has(root, n -> "topic-opening-title".equals(resource(n)) && n.isVisibleToUser() &&
                n.getText() != null && n.getText().toString().contains(title)),
            "Requested public topic did not become readable");
        Point size = new Point();
        Display display = target.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY);
        require(display != null, "Default display unavailable");
        display.getRealSize(size);
        swipe(ui, size.x / 2, size.y * 1890 / 2400, size.y * 670 / 2400);
        SystemClock.sleep(250);
        swipe(ui, size.x / 2, size.y * 670 / 2400, size.y * 1620 / 2400);
        SystemClock.sleep(1100);
    }

    private static boolean injectBack(UiAutomation ui, long down, long at, int action) {
        KeyEvent key = new KeyEvent(down, at, action, KeyEvent.KEYCODE_BACK, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD,
            0, KeyEvent.FLAG_FROM_SYSTEM | KeyEvent.FLAG_VIRTUAL_HARD_KEY, InputDevice.SOURCE_KEYBOARD);
        return ui.injectInputEvent(key, true);
    }

    private static void swipe(UiAutomation ui, int x, int start, int end) {
        long down = SystemClock.uptimeMillis();
        for (int i = 0; i <= 34; i++) {
            int action = i == 0 ? MotionEvent.ACTION_DOWN : i == 34 ? MotionEvent.ACTION_UP : MotionEvent.ACTION_MOVE;
            touch(ui, down, action, x, start + (end - start) * i / 34f);
            if (i < 34) SystemClock.sleep(5);
        }
    }

    private static void touch(UiAutomation ui, long down, int action, float x, float y) {
        MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0);
        try {
            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            require(ui.injectInputEvent(event, true), "Touch injection rejected");
        } finally {
            event.recycle();
        }
    }

    private static String resource(AccessibilityNodeInfo node) {
        String id = node.getViewIdResourceName();
        return READER.contentEquals(String.valueOf(node.getPackageName())) && id != null ? id.substring(id.lastIndexOf('/') + 1) : "";
    }

    private static boolean has(AccessibilityNodeInfo node, Predicate<AccessibilityNodeInfo> match) {
        if (match.test(node)) return true;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child == null) continue;
            try {
                if (has(child, match)) return true;
            } finally {
                child.recycle();
            }
        }
        return false;
    }

    private static void awaitTree(UiAutomation ui, Predicate<AccessibilityNodeInfo> ready, String message) {
        long end = SystemClock.uptimeMillis() + CONTENT_TIMEOUT_MS;
        String packageName = "";
        do {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) ui.clearCache();
            AccessibilityNodeInfo root = ui.getRootInActiveWindow();
            if (root != null) {
                try {
                    packageName = String.valueOf(root.getPackageName());
                    if (ready.test(root)) return;
                } finally {
                    root.recycle();
                }
            }
            SystemClock.sleep(150);
        } while (SystemClock.uptimeMillis() < end);
        LinkedHashSet<String> visible = new LinkedHashSet<>();
        AccessibilityNodeInfo root = ui.getRootInActiveWindow();
        if (root != null) {
            try {
                has(root, n -> {
                    String id = resource(n);
                    if (id.startsWith("feed-outcome-") || id.startsWith("main-tab-") || id.startsWith("topic-screen-") ||
                        id.equals(DETAIL) || id.equals("topic-opening-title")) visible.add(id);
                    return false;
                });
            } finally {
                root.recycle();
            }
        }
        throw new IllegalStateException(message + " (active package " + packageName + ", surfaces " + visible + ")");
    }

    private static void require(boolean condition, String error) {
        if (!condition) throw new IllegalStateException(error);
    }

    private static JSONObject clocks() throws Exception {
        long before = System.nanoTime(), boot = SystemClock.elapsedRealtimeNanos(), after = System.nanoTime();
        return new JSONObject().put("monoBeforeNs", before).put("bootNs", boot).put("monoAfterNs", after);
    }

    private static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = Files.newInputStream(file.toPath())) {
            byte[] buffer = new byte[64 * 1024];
            int n;
            while ((n = input.read(buffer)) != -1) digest.update(buffer, 0, n);
        }
        StringBuilder result = new StringBuilder();
        for (byte item : digest.digest()) result.append(String.format(Locale.ROOT, "%02x", item & 0xff));
        return result.toString();
    }

    private void sendReport(JSONObject report) throws Exception {
        ByteArrayOutputStream compressed = new ByteArrayOutputStream();
        try (GZIPOutputStream gzip = new GZIPOutputStream(compressed)) {
            gzip.write(report.toString().getBytes(StandardCharsets.UTF_8));
        }
        String body = Base64.encodeToString(compressed.toByteArray(), Base64.NO_WRAP);
        int limit = 12_000, chunks = (body.length() + limit - 1) / limit;
        for (int i = 0; i < chunks; i++) {
            Bundle fields = new Bundle();
            fields.putString("wzHermes", report.getInt("round") + "," + i + "," + chunks + "," +
                body.substring(i * limit, Math.min((i + 1) * limit, body.length())));
            sendStatus(2, fields);
        }
    }
}
