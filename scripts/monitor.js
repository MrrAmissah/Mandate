// Private Compose-network sampler. No forwarded identity, request secrets or configurable URLs.
import { deploymentScope, evidenceSample } from './monitor-evidence.js';
import { get } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { apiHealthContract } from '../src/application/api-health.js';

const services = [
  ['api', 8787],
  ['attempt-expiry', 8788, 'action_attempt_expiry'],
  ['approval-expiry', 8790, 'approval_expiry'],
  ['outbox', 8789, 'outbox']
];

function probe(host, port, path) {
  return new Promise((resolve, reject) => {
    const req = get({ host, port, path, agent: false, signal: AbortSignal.timeout(4000) }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.destroy();
        return reject(new Error('Service unavailable'));
      }
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 32768) return res.destroy(new Error('Probe too large'));
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', reject);
  });
}

function samples(text, prefix) {
  const values = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [name, value, ...extra] = line.trim().split(/\s+/);
    if (!name.startsWith('mandate_' + prefix + '_') || extra.length ||
        !/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value)) || values.has(name)) {
      throw new Error('Unexpected metrics');
    }
    values.set(name, Number(value));
  }
  return (key, flag = false) => {
    const value = values.get('mandate_' + prefix + '_' + key);
    if (value === undefined || (flag && ![0, 1].includes(value))) throw new Error('Invalid metric');
    return value;
  };
}

export function createMonitor({ read = probe, clock = Date.now } = {}) {
  const active = new Map();
  let previousDead;
  return async function sample() {
    const signals = new Map();
    const signal = (name, after = 120, severity = 'page') => signals.set(name, { after, severity });
    await Promise.all(services.map(async ([host, port, prefix]) => {
      try {
        const health = JSON.parse(await read(host, port, '/health/ready'));
        if (!(Math.abs(Date.parse(health.checkedAt) - clock()) < 30000)) throw new Error('Clock skew');
        if (!prefix) {
          if (health.ready !== true || health.mode !== 'postgres' || health.reason !== 'READY' ||
              health.requiredMigration !== apiHealthContract.requiredMigration ||
              !(Math.abs(Date.parse(health.databaseObservedAt) - clock()) < 30000)) signal('api.unready');
          return;
        }
        const service = host === 'outbox' ? 'mandate-outbox-worker' : 'mandate-' + prefix.replaceAll('_', '-');
        if (health.service !== service || health.status !== 'ready') signal(host + '.unready');
      } catch { signal(host + '.unready'); }
      if (!prefix) return;
      try {
        const metric = samples(await read(host, port, '/metrics'), prefix);
        const age = clock() / 1000 - metric('last_success_unixtime_seconds');
        if (!metric('ready', true) || age > 120 || age < -30) signal(host + '.unready');
        if (host !== 'outbox') {
          const overdue = metric('oldest_overdue_seconds');
          if (overdue > 60) signal(host + '.overdue', 120, 'warn');
          if (overdue > 300) signal(host + '.overdue-critical');
          return;
        }
        const dead = metric('dead_lettered_total');
        if (previousDead !== undefined && dead > previousDead) signal('outbox.new-dead-letter', 0);
        previousDead = dead;
        if (metric('has_dead_letter', true)) signal('outbox.dead-letter', 0);
        if (metric('has_stale', true)) {
          signal('outbox.stale', 120, 'warn');
          signal('outbox.stale-critical', 300);
        }
        if (metric('has_due', true)) signal('outbox.due', 300, 'warn');
      } catch { signal(host + '.metrics-invalid'); }
    }));
    const now = clock();
    for (const code of active.keys()) if (!signals.has(code)) active.delete(code);
    const alerts = [...signals.keys()].sort().map(code => {
      if (!active.has(code)) active.set(code, now);
      const ageSeconds = Math.max(0, Math.floor((now - active.get(code)) / 1000));
      const { after, severity } = signals.get(code);
      return { code, ageSeconds, severity: ageSeconds >= after ? severity : 'pending' };
    });
    return { event: 'mandate.monitor', checkedAt: new Date(now).toISOString(), ok: alerts.length === 0, alerts };
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const phase = process.argv[3];
  const evidence = mode === '--evidence';
  if (evidence ? process.argv.length !== 4 || !['review','promotion'].includes(phase)
    : process.argv.length !== 3 || !['--once', '--watch'].includes(mode)) {
    throw new Error('Use --once, --watch or --evidence review|promotion');
  }
  const scope = evidence ? deploymentScope(process.env) : null;
  const sample = createMonitor();
  while (true) {
    const result = await sample();
    console.log(JSON.stringify(evidence ? evidenceSample(result, scope, phase) : result));
    if (mode !== '--watch') {
      process.exitCode = result.ok ? 0 : 1;
      break;
    }
    await delay(15000);
  }
}
