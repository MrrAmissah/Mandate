// Single-user, in-memory sample. Reserve stdout exclusively for JSON-RPC.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { reportRouter, reportTools } from './autonomous.js';
import { sandbox } from './github-sandbox.js';

async function serve(router) {
  let phase = 'new';
  const seen = new Set();
  async function processLine(line) {
    let request;
    try { request = JSON.parse(line); } catch { return error(null, -32700, 'Parse error'); }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return error(null, -32600, 'Invalid request');
    }
    const { id, method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'negotiating') phase = 'ready';
      return;
    }
    if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.length <= 128))) {
      return error(null, -32600, 'Invalid ID');
    }
    if (seen.has(id) || seen.size >= 1024) return error(id, -32600, 'Duplicate ID or session limit');
    seen.add(id);
    const ok = result => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize' && phase === 'new') {
      if (typeof params?.protocolVersion !== 'string') return error(id, -32602, 'Missing version');
      phase = 'negotiating';
      return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'mandate-sample', version: '0.1.0' } });
    }
    if (method === 'ping') return ok({});
    if (phase !== 'ready') return error(id, -32600, 'Initialize first');
    if (method === 'tools/list') return ok({ tools: reportTools });
    if (method !== 'tools/call') return error(id, -32601, 'Unknown method');
    if (!reportTools.some(tool => tool.name === params?.name)) return error(id, -32602, 'Unknown tool');
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
      return error(id, -32602, 'Expected empty arguments');
    }
    try {
      return ok(await router.mcp({ name: params.name, arguments: args }, { invocationId: randomUUID() }));
    } catch {
      return ok({ isError: true, content: [{ type: 'text', text: 'Call stopped. Check the execution record.' }] });
    }
  }
  function error(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }
  process.stdin.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      if (index > 65536) return;
      const response = await processLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (response && !process.stdout.write(JSON.stringify(response) + '\n')) await once(process.stdout, 'drain');
    }
    if (buffer.length > 65536) return;
  }
}

await sandbox(async context => serve(await reportRouter(context)));
