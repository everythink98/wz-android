import { sourceCatalog } from '../../../src/domain/forum/sourceCatalog.ts';

// Gradle turns only reviewed, public networking fields into Android constants.
const rows = Object.entries(sourceCatalog).map(([source, site]) => {
  const url = new URL(site.baseUrl);
  const host = url.hostname;
  const root = host.replace(/^www\./, '');
  if (!/^[a-z][a-z0-9_-]*$/.test(source) || url.origin !== site.baseUrl || url.protocol !== 'https:' || url.port ||
      !root.includes('.') || !/^[a-z0-9.-]+$/.test(host)) throw new Error('Invalid forum origin ' + source);
  const session = site.managedSession;
  const verification = site.verificationHosts ?? [];
  const cookies = site.cookieHosts ?? [];
  for (const name of [...verification, ...cookies]) {
    if (!session || !/^[a-z0-9.-]+$/.test(name) || !(name === root || name.endsWith('.' + root)))
      throw new Error('Invalid session boundary ' + source);
  }
  return [source, host, root, String(session), verification.join(','), cookies.join(',')];
});
for (const [source, , root] of rows) {
  if (rows.some(([other, , domain]) => source !== other && (root === domain || root.endsWith('.' + domain))))
    throw new Error('Overlapping forum scopes ' + source);
}
process.stdout.write(JSON.stringify(rows));
