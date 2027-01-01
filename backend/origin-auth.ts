import { createHash, timingSafeEqual } from 'node:crypto';

export const ORIGIN_SECRET_HEADER = 'x-transitview-origin-secret';

export function isAwsRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.AWS_LAMBDA_HTTP_ENDPOINT || env.AWS_EXECUTION_ENV);
}

export function isAuthorizedOriginRequest(
  headerValue: string | string[] | undefined,
  secretDigest: string | undefined,
  options?: { requireSecret?: boolean },
): boolean {
  const requireSecret = options?.requireSecret ?? isAwsRuntime();
  if (secretDigest === undefined || secretDigest === '') return !requireSecret;
  if (!/^[a-f0-9]{64}$/i.test(secretDigest)) return false;
  if (typeof headerValue !== 'string' || !headerValue) return false;
  const supplied = createHash('sha256').update(headerValue).digest();
  return timingSafeEqual(supplied, Buffer.from(secretDigest, 'hex'));
}
