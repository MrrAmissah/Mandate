import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';

function run(t, endpoint, status, parent) {
  const dir = mkdtempSync(join(tmpdir(), 'mandate-fake-docker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'log');
  writeFileSync(join(dir, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o700 });
  writeFileSync(log, '');
  writeFileSync(join(dir, 'docker'), `#!/usr/bin/env bash
set -e
echo "$*" >> "$LOG"
if [[ $1 == run ]]; then
  while [[ $1 != node ]]; do shift; done
  exec "$@"
elif [[ "$*" == "image inspect "* ]]; then
  echo '10001:10001'
elif [[ "$*" == *"exec -T api node deployment/verify-smoke.js" ]]; then
  test -s "$VERIFY_DIR/private-key"
  test -s "$VERIFY_DIR/public-key"
  grep -q '^postgresql://mandate_api:[a-f0-9]*@127.0.0.1:5432/mandate$' "$VERIFY_DIR/api-url"
  echo "$VERIFY_DIR" > "$LOG.directory"
  exit "$SMOKE_RESULT"
fi
`, { mode: 0o700 });
  const result = spawnSync('bash', ['scripts/verify-containers.sh'], {
    encoding: 'utf8', timeout: 30000,
    env: { HOME: dir, MANDATE_VERIFY_PARENT: parent, PATH: dir + ':' + process.env.PATH, LOG: log, DOCKER_HOST: endpoint, SMOKE_RESULT: String(status) }
  });
  assert.equal(result.status, status, result.stderr);
  return { commands: readFileSync(log, 'utf8'), log, home: dir };
}

test('container gate refuses remote daemons before building', t => {
  assert.equal(run(t, 'ssh://remote', 1).commands, '');
});
for (const status of [0, 17]) {
  test('container gate scopes cleanup after simulated smoke exit ' + status, t => {
    const { commands, log, home } = run(t, 'unix:///var/run/docker.sock', status);
    const dir = readFileSync(log + '.directory', 'utf8').trim();
    assert.ok(dir.startsWith(realpathSync(home) + '/mandate-check.'));
    assert.equal(existsSync(dir), false);
    const project = commands.match(/build --pull --tag mandate:(mandate-verify-[a-f0-9]{24}) /)[1];
    const steps = commands.split('\n').filter(line => line.startsWith('compose --env-file'));
    const prefix = 'compose --env-file ' + dir + '/empty.env -p ' + project + ' -f deployment/verify.compose.yaml ';
    assert.deepEqual(steps, [
      'config --quiet', 'up --wait --wait-timeout 120 db', 'run --rm -T migrate',
      'run --rm -T configure', 'up --wait --wait-timeout 120 api',
      'exec -T api node deployment/verify-smoke.js', 'down --volumes --timeout 5'
    ].map(step => prefix + step));
    assert.ok(commands.endsWith('image rm mandate:' + project + '\n'));
    assert.doesNotMatch(commands, /postgresql:|[a-f0-9]{64}|prune/);
  });
}

test('container gate rejects relative directories and the build context', t => {
  for (const parent of ['relative', process.cwd()]) {
    assert.doesNotMatch(run(t, 'unix:///var/run/docker.sock', 1, parent).commands, /build --pull/);
  }
});

test('container gate supports an explicit shared directory with spaces', t => {
  const parent = mkdtempSync(join(tmpdir(), 'shared folder '));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const { log } = run(t, 'unix:///var/run/docker.sock', 0, parent);
  const dir = readFileSync(log + '.directory', 'utf8').trim();
  assert.equal(dir, join(realpathSync(parent), basename(dir)));
  assert.equal(existsSync(dir), false);
  assert.ok(existsSync(parent));
});
