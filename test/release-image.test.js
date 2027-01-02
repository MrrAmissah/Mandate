import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const fixture = String.raw`#!/usr/bin/env python3
import datetime, hashlib, json, os, pathlib, sys
P = pathlib.Path
args = sys.argv[1:]
case = os.environ['CASE']
def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data))
def ref(data, **extra):
    raw = json.dumps(data).encode()
    sha = hashlib.sha256(raw).hexdigest()
    path = P('image/blobs/sha256') / sha
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(raw)
    return dict(digest='sha256:'+sha, size=len(raw), **extra)
if args[0] == 'buildx':
    if args[1] == 'rm':
        P('cleaned').touch()
    if args[1] != 'build': sys.exit(0)
    assert '--push' not in args and '--sbom=true' in args and '--provenance=mode=min' in args
    assert sys.stdin.buffer.read(1)
    rev = args[args.index('--label')+1].split('=')[1]
    assert args[args.index('--tag')+1] == 'localhost/mandate:' + rev
    assert args[args.index('--output')+1] == 'type=oci,dest=image,tar=false'
    platform = dict(os='linux', architecture='amd64')
    cfg = ref(dict(**platform, config=dict(User='10001:10001', Labels={'org.opencontainers.image.revision':rev})))
    layer = ref('bytes')
    image = ref(dict(config=cfg, layers=[layer]), platform=platform)
    if case == 'tamper':
        (P('image/blobs/sha256') / layer['digest'][7:]).write_bytes(b'changed')
    subject = 'a'*64 if case=='wrongSubject' else image['digest'][7:]
    def statement(kind, data):
        return ref(dict(subject=[] if case=="empty" else [dict(digest=dict(sha256=subject))],predicateType=kind,predicate=data),
                   mediaType='application/vnd.in-toto+json')
    layers = [statement('https://spdx.dev/Document',dict(spdxVersion='SPDX-2.3',packages=['pg']))]
    if case != 'missing':
        layers.append(statement('https://slsa.dev/provenance/v1',
                       dict(buildDefinition=dict(buildType='docker',resolvedDependencies=['node']))))
    att = ref(dict(config=ref({}),layers=layers),platform=dict(os='unknown'),annotations={
       'vnd.docker.reference.type':'attestation-manifest','vnd.docker.reference.digest':image['digest']})
    index = ref(dict(manifests=[image,att]))
    write(P('image/index.json'),dict(manifests=[index]))
    write(P('build.json'),{'containerimage.digest':index['digest']})
elif args[0] == 'image':
    if case == 'broken': sys.exit(8)
    assert not os.getenv('TRIVY_IGNORE_UNFIXED')
    src = P(args[args.index('--input')+1])
    ref, = json.loads((src/'index.json').read_text())['manifests']
    config = json.loads((src/'blobs/sha256'/ref['digest'][7:]).read_text())['config']['digest']
    age = 72 if case == 'stale' else 1
    when = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=age)
    write(P(args[args.index('--cache-dir')+1])/'db/metadata.json',dict(UpdatedAt=when.isoformat()))
    results = [{'Class':'os-pkgs','Packages':[{'Name':'musl'}]}]
    if case != 'partial': results.append({'Class':'lang-pkgs','Packages':[{'Name':'pg'}]})
    if case == 'tooling': results[1]['Packages'].append({'Name':'npm'})
    if case == 'missingOS': results[0]['Packages'] = []
    results[0]['Vulnerabilities'] = [{'Severity':case if case.isupper() else 'LOW'}]
    write(P('scan.json'),dict(ArtifactType='container_image',Metadata=dict(OS=dict(Family="alpine"),ImageID='other' if case=='mismatch' else config),
                              Results=results))
`;

test('release gate binds the scanned config, inventory and provenance to one clean image', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mandate release '));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const cwd = join(dir, 'checkout');
  mkdirSync(join(cwd, 'scripts'), { recursive:true });
  copyFileSync('scripts/release-image.py', join(cwd, 'scripts', 'release-image.py'));
  const env = { PATH:dir + ':' + process.env.PATH, HOME:dir, DOCKER_HOST:'unix:///local/socket',
    TRIVY_IGNORE_UNFIXED:'true', GIT_CONFIG_NOSYSTEM:'1' };
  for (const name of ['docker','trivy']) writeFileSync(join(dir, name), fixture, { mode:0o700 });
  const git = (...args) => execFileSync('git', args, { cwd,env,encoding:'utf8' }).trim();
  git('init','-q');
  git('add','scripts');
  git('-c','user.name=Fixture','-c','user.email=local@example.invalid','commit','-qm','fixture');
  const failures = {
    HIGH:'Blocking', CRITICAL:'Blocking', UNKNOWN:'Blocking', missing:'Missing SBOM', tamper:'Corrupt OCI',
    empty:'Wrong attestation', tooling:'Unexpected package manager', missingOS:'Incomplete OS',
    wrongSubject:'Wrong attestation', mismatch:'different image', partial:'Incomplete OS', stale:'Stale',
    broken:'non-zero exit status', dirty:'Clean checkout'
  };
  for (const name of ['pass', ...Object.keys(failures)]) {
    const dest = join(dir,name);
    if (name === 'dirty') writeFileSync(join(cwd,'unexpected'),'uncommitted');
    const result = spawnSync('python3', ['scripts/release-image.py','linux/amd64',dest],
      { cwd, env:{...env, CASE:name}, encoding:'utf8', timeout:30000 });
    const candidate = join(dest,'candidate.json');
    assert.equal(existsSync(join(dest,'cleaned')), name !== 'dirty', result.stderr);
    if (name === 'pass') {
      assert.equal(result.status,0,result.stderr);
      const proof = JSON.parse(readFileSync(candidate,'utf8'));
      assert.equal(proof.revision,git('rev-parse','HEAD'));
      assert.deepEqual(proof.findings,{ LOW:1 });
      for (const artifact of ['scan','sbom','provenance','database','build']) {
        assert.match(proof.files[artifact+'.json'], /^sha256:[0-9a-f]{64}$/);
      }
    } else {
      assert.notEqual(result.status,0,name);
      assert.ok(result.stderr.includes(failures[name]),result.stderr);
      assert.equal(existsSync(candidate),false);
    }
  }
});
