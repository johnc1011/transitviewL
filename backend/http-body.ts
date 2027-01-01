import { CONFIG } from './config.js';

export const MAX_BODY_BYTES = CONFIG.session.maxBodyBytes;

export class HttpError extends Error {
  status: number;
  payload: object;

  constructor(status: number, message: string, payload: object = { status: 'error' }) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.payload = payload;
  }
}

export async function readJsonBody(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
  maxBytes = MAX_BODY_BYTES,
): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, 'Request too large', { status: 'error', message: 'Request too large' });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks, totalBytes).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed as Record<string, any>;
}
