import crypto from 'node:crypto';

/**
 * INT-2 request signing (HMAC-SHA256).
 *
 *   signature = "sha256=" + hex(HMAC_SHA256(secret, `${timestamp}.${rawBody}`))
 *
 * Headers: `X-WCRM-Timestamp` (unix seconds) and `X-WCRM-Signature`.
 */
export const SIGNATURE_HEADER = 'x-wcrm-signature';
export const TIMESTAMP_HEADER = 'x-wcrm-timestamp';
export const DEFAULT_SIGNATURE_TOLERANCE_SEC = 300;
const SIGNATURE_PREFIX = 'sha256=';
const HEX_SHA256 = /^[0-9a-f]{64}$/i;

export type SignatureFailureReason =
  | 'missing_secret'
  | 'missing_raw_body'
  | 'missing_timestamp'
  | 'missing_signature'
  | 'malformed_timestamp'
  | 'malformed_signature'
  | 'timestamp_expired'
  | 'timestamp_in_future'
  | 'signature_mismatch';

export type SignatureVerification =
  | { ok: true }
  | { ok: false; reason: SignatureFailureReason };

export function generateSigningSecret(): string {
  return `whsec_${crypto.randomBytes(32).toString('hex')}`;
}

export function computeSignatureHex(
  secret: string,
  timestamp: string | number,
  rawBody: Buffer | string
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.`, 'utf8')
    .update(rawBody)
    .digest('hex');
}

/** Builds the pair of headers an outbound request must carry. */
export function buildSignatureHeaders(
  secret: string,
  rawBody: Buffer | string,
  nowMs: number = Date.now()
): { timestamp: string; signature: string } {
  const timestamp = String(Math.floor(nowMs / 1000));
  return {
    timestamp,
    signature: `${SIGNATURE_PREFIX}${computeSignatureHex(secret, timestamp, rawBody)}`,
  };
}

export function verifyRequestSignature(input: {
  secret: string | null | undefined;
  rawBody: Buffer | string | undefined;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  toleranceSec?: number;
  nowMs?: number;
}): SignatureVerification {
  if (!input.secret) return { ok: false, reason: 'missing_secret' };
  if (!input.timestampHeader?.trim()) return { ok: false, reason: 'missing_timestamp' };
  if (!input.signatureHeader?.trim()) return { ok: false, reason: 'missing_signature' };
  if (
    input.rawBody === undefined ||
    (typeof input.rawBody === 'string' && input.rawBody.length === 0) ||
    (Buffer.isBuffer(input.rawBody) && input.rawBody.length === 0)
  ) {
    return { ok: false, reason: 'missing_raw_body' };
  }

  const tsText = input.timestampHeader.trim();
  if (!/^\d{1,13}$/.test(tsText)) return { ok: false, reason: 'malformed_timestamp' };
  const ts = Number(tsText);

  const sig = input.signatureHeader.trim();
  if (!sig.toLowerCase().startsWith(SIGNATURE_PREFIX)) {
    return { ok: false, reason: 'malformed_signature' };
  }
  const providedHex = sig.slice(SIGNATURE_PREFIX.length);
  if (!HEX_SHA256.test(providedHex)) return { ok: false, reason: 'malformed_signature' };

  // Signature first (constant-time), then freshness, so timing never reveals which failed first.
  const expected = Buffer.from(computeSignatureHex(input.secret, tsText, input.rawBody), 'hex');
  const provided = Buffer.from(providedHex, 'hex');
  const matches = expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
  if (!matches) return { ok: false, reason: 'signature_mismatch' };

  const toleranceSec = input.toleranceSec ?? DEFAULT_SIGNATURE_TOLERANCE_SEC;
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (ts < nowSec - toleranceSec) return { ok: false, reason: 'timestamp_expired' };
  if (ts > nowSec + toleranceSec) return { ok: false, reason: 'timestamp_in_future' };
  return { ok: true };
}
