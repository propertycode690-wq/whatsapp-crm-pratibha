export const DEFAULT_FAILURE_REASON = 'Failure reason unavailable';

export interface SanitizeProviderErrorOptions {
  code?: string | number | null;
  maxLength?: number;
  fallback?: string;
}

const CLAIM_MARKER_PREFIX = '__CLAIMING__';

/**
 * Strips credentials, bearer tokens, Telegram bot tokens, URL query secrets,
 * and stack trace frames from provider or runtime errors before persistence/display.
 */
export function sanitizeProviderErrorReason(
  input: unknown,
  options: SanitizeProviderErrorOptions = {}
): string {
  const maxLength = options.maxLength ?? 255;
  const fallback = options.fallback ?? DEFAULT_FAILURE_REASON;

  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (input instanceof Error) {
    raw = input.message || '';
  } else if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const candidate = obj.message ?? obj.title ?? obj.error ?? obj.description;
    if (typeof candidate === 'string') {
      raw = candidate;
    }
  }

  if (!raw || raw.trim().startsWith(CLAIM_MARKER_PREFIX)) {
    return formatWithCode('', options.code, maxLength, fallback);
  }

  // Drop stack trace frames (anything from "\n    at " onwards)
  const withoutStack = raw.split(/\r?\n\s+at\s+/)[0] ?? raw;

  let cleaned = withoutStack
    // Telegram Bot API token in URLs or strings: bot123456:ABC-DEF...
    .replace(/\bbot\d+:[A-Za-z0-9_-]{10,}\b/gi, 'bot[REDACTED]')
    // Bearer / Basic auth headers or tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    // Key=value or Key: value secrets in headers/query params
    .replace(
      /\b(authorization|access_token|api_key|apikey|x-api-key|bot_token|secret|password)\s*([=:])\s*([^\s,;]+)/gi,
      '$1$2[REDACTED]'
    )
    // OpenAI / Meta style long tokens if leaked verbatim
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|EAAG[A-Za-z0-9]{16,}|EAA[A-Za-z0-9]{20,})\b/g, '[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleaned) {
    return formatWithCode('', options.code, maxLength, fallback);
  }

  return formatWithCode(cleaned, options.code, maxLength, fallback);
}

function formatWithCode(
  cleaned: string,
  code: string | number | null | undefined,
  maxLength: number,
  fallback: string
): string {
  const codeStr =
    code !== null && code !== undefined && String(code).trim() !== '' ? String(code).trim() : null;

  let result = cleaned;
  if (codeStr) {
    const codeRegex = new RegExp(`(^|\\D)${escapeRegex(codeStr)}(\\D|$)`);
    if (!result) {
      result = `Provider error (Code ${codeStr})`;
    } else if (!codeRegex.test(result)) {
      result = `Code ${codeStr}: ${result}`;
    }
  }

  if (!result) {
    result = fallback;
  }

  if (result.length > maxLength) {
    return `${result.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
  }
  return result;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extracts a numeric or alphanumeric provider error code from a sanitized errorReason string.
 */
export function extractErrorCodeFromReason(reason: string | null | undefined): string | null {
  if (!reason || reason.startsWith(CLAIM_MARKER_PREFIX)) return null;
  const patterns = [
    /\(#(\d{2,10})\)/i,
    /\bCode\s+(\d{2,10})\b/i,
    /\bTelegram\s+(\d{3})\b/i,
    /\berror\s+(\d{2,10})\b/i,
    /\[(\d{2,10})\]/,
  ];
  for (const pattern of patterns) {
    const match = reason.match(pattern);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}
