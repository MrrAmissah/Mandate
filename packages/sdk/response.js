export class MandateError extends Error {
  constructor(code, status = 0) {
    super('Mandate request failed (' + code + ')');
    this.name = 'MandateError';
    this.code = code;
    this.status = status;
  }
}

// Bound decompressed data even when the peer omits Content-Length.
export async function readObject(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new MandateError('RESPONSE_TOO_LARGE', response.status);
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new MandateError('INVALID_RESPONSE');
  return data;
}
