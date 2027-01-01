import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);

test('the README demo exercises the runtime with temporary credentials', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['examples/approval-demo.js'], {
    cwd: fileURLToPath(root), timeout: 20000
  });
  assert.deepEqual(stdout.trim().split('\n').map(line => line.trim().split(/\s+/).at(-1)), [
    'DENY', 'REQUIRE_APPROVAL', 'APPROVED', 'ALLOW', 'RESERVED', 'COMPLETED', 'true', 'false'
  ]);
});

test('local README links resolve and the walkthrough follows published API routes', async () => {
  const readme = await readFile(new URL('README.md', root), 'utf8');
  const spec = await readFile(new URL('openapi.yaml', root), 'utf8');
  for (const [, path] of readme.matchAll(/(?:\]\(|src=")(\.\/[^"#)]+)/g)) {
    await access(new URL(path, root));
  }
  const flow = readme.split('## Core flow')[1].split('## Example mandate')[0];
  const paths = new Set(Array.from(flow.matchAll(/`POST (\/v1\/[^`]+)`/g), match => match[1]));
  assert.ok(paths.has('/v1/authorize') && paths.has('/v1/receipts'));
  for (const path of paths) assert.ok(spec.includes(`  ${path}:\n    post:`), path);
});
