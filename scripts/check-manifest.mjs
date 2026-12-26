import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const manifest = JSON.parse(
  await readFile(process.argv[2] ?? '.output/chrome-mv3/manifest.json', 'utf8'),
);
assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.incognito, 'not_allowed');
assert.equal(manifest.action.default_popup, 'popup.html');
assert.deepEqual(manifest.permissions.sort(), [
  'activeTab',
  'scripting',
  'storage',
  'webRequest',
]);
for (const key of [
  'host_permissions',
  'optional_host_permissions',
  'optional_permissions',
  'content_scripts',
  'externally_connectable',
  'web_accessible_resources',
]) {
  assert.equal(manifest[key], undefined, key);
}
console.log(
  'Chrome MV3 manifest permissions:',
  manifest.permissions.join(', '),
);
