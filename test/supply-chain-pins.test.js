import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const NODE_DIGEST = 'sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400';
const POSTGRES_DIGEST = 'sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777';

test('production and CI base images are digest-pinned', async () => {
  const [dockerfile, workflow] = await Promise.all([
    readFile(new URL('../Dockerfile', import.meta.url), 'utf8'),
    readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  ]);
  assert.deepEqual(dockerfile.split('\n').filter(line => /^FROM /i.test(line)), [
    'FROM node:22.24.0-alpine3.25@' + NODE_DIGEST + ' AS node-base',
    'FROM node-base AS dependencies', 'FROM node-base AS runtime-files', 'FROM scratch AS runtime'
  ]);
  assert.ok(dockerfile.includes('COPY --from=runtime-files / /'));
  assert.ok(dockerfile.includes('RUN node deployment/check-runtime.js'));
  assert.doesNotMatch(dockerfile, /ARG NODE_IMAGE/);
  assert.match(workflow, new RegExp(`postgres:16-alpine@${POSTGRES_DIGEST}`));
});
