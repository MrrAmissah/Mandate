import { createDecisionMetrics } from './application/decision-metrics.js';
import { withAdmission } from './http/admission.js';
import { createServer } from 'node:http';
import { createServerHandler } from './http/server-handler.js';
import { createRuntime } from './runtime.js';

const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const runtime = await createRuntime();
const decisionMetrics = createDecisionMetrics(record => console.log(JSON.stringify(record)));
setInterval(() => console.log(JSON.stringify(decisionMetrics.snapshot())), 60000).unref();
const server = createServer({
  headersTimeout: 10000, requestTimeout: 30000, keepAliveTimeout: 5000,
  connectionsCheckingInterval: 1000, maxHeaderSize: 16384
}, withAdmission(createServerHandler({ ...runtime, decisionMetrics })));
server.maxConnections = 1024;
server.maxRequestsPerSocket = 500;
let closing = false;

async function shutdown(signal) {
  if (closing) return;
  closing = true;
  runtime.health.beginShutdown();
  console.log(`Received ${signal}; shutting down Mandate-API.`);
  await new Promise((resolve) => server.close(resolve));
  await runtime.close();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown(signal).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}

const host = process.env.MANDATE_BIND_HOST ?? (runtime.mode === 'memory' ? '127.0.0.1' : '0.0.0.0');
server.listen(port, host, () => {
  console.log(`Mandate-API listening on http://${host}:${port}`);
  console.log(`Persistence mode: ${runtime.mode}`);
  if (runtime.mode === 'memory') {
    console.warn('The in-memory reference store is not restart-safe.');
  }
  if ((process.env.MANDATE_API_KEY ?? 'local-development-only') === 'local-development-only') {
    console.warn('Using the local development API key. Set MANDATE_API_KEY before deployment.');
  }
});
