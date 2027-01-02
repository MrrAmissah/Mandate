import { strict as assert } from 'node:assert';
import { lstatSync, readFileSync } from 'node:fs';

assert.equal(process.getuid(), 10001);
assert.equal(process.getgid(), 10001);
assert.equal(process.version, 'v22.24.0');
assert.match(readFileSync('/etc/alpine-release','utf8'), /^3\.25\./);
assert.ok(readFileSync('/lib/apk/db/installed','utf8').includes('P:musl\n'));
for (const tool of ['npm','npx','yarn','yarnpkg','corepack']) {
  for (const dir of process.env.PATH.split(':')) {
    assert.equal(lstatSync(dir + '/' + tool, { throwIfNoEntry:false }), undefined, 'Unexpected ' + tool);
  }
}
assert.equal(lstatSync('/usr/local/lib/node_modules',{ throwIfNoEntry:false }), undefined);
await import('pg');
