import { checkServerIdentity } from 'node:tls';
// A connection string must not override the transport selected by the operator.
// Use the same interpretation for node-postgres, readiness and libpq utilities.
export function databaseTransport(connectionString, ssl) {
  let url;
  try { url = new URL(connectionString); } catch { throw new Error('Invalid PostgreSQL connection URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash ||
      url.hostname.includes('%') || !url.pathname.slice(1)) {
    throw new Error('PostgreSQL requires a host and database name.');
  }
  const modes = url.searchParams.getAll('sslmode');
  if (modes.length > 1 || (modes.length && modes[0] !== 'verify-full') ||
      [...url.searchParams.keys()].some(k => !['sslmode', 'application_name'].includes(k))) {
    throw new Error('Only application_name and sslmode=verify-full are supported in PostgreSQL URLs.');
  }
  const secure = ssl === true || modes.length === 1;
  if (!secure && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) {
    throw new Error('Remote PostgreSQL connections require MANDATE_DATABASE_SSL=true.');
  }
  url.searchParams.delete('sslmode');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return { connectionString: url.href, ssl: secure ? {
    rejectUnauthorized: true, minVersion: 'TLSv1.2',
    checkServerIdentity: (_, cert) => checkServerIdentity(host, cert)
  } : false };
}
