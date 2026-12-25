/**
 * WhatsApp link generation + validation for Instagram automation replies.
 *
 * Replies may contain `{{whatsapp_link}}` (or `{{whatsapp_link|Prefilled text}}`). It expands to
 * `https://wa.me/<business number>[?text=...]`, where the number is the workspace's own configured
 * business number. Any literal WhatsApp link written in a reply must point at that same number,
 * so an automation can never route customers to a different or malformed destination.
 */

const PLACEHOLDER = /\{\{\s*whatsapp_link(?:\s*\|\s*([^}]{1,200}))?\s*\}\}/gi;
const URL_TOKEN = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|\bwa\.me\b|\b(?:api\.)?whatsapp\.com\b)[^\s<>"')\]]*/gi;
const MAX_PREFILL_LENGTH = 200;

/** E.164 digits only (8-15 digits, no leading zero). */
export function normalizeBusinessPhoneDigits(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15 || digits.startsWith('0')) return null;
  return digits;
}

export function buildWhatsAppLink(businessPhone: string, prefillText?: string | null): string {
  const digits = normalizeBusinessPhoneDigits(businessPhone);
  if (!digits) {
    throw new Error('A valid WhatsApp business phone number is required to build a wa.me link');
  }
  const text = (prefillText ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_PREFILL_LENGTH);
  return text ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : `https://wa.me/${digits}`;
}

export interface WhatsAppLinkCheck {
  ok: boolean;
  reasons: string[];
}

function checkToken(token: string, businessDigits: string | null): string | null {
  const trimmed = token.replace(/[.,;:!?]+$/, '');
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  let url: URL;
  try {
    url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    return `Malformed URL: ${trimmed.slice(0, 60)}`;
  }

  if (url.protocol !== 'https:') return `Only https links are allowed: ${trimmed.slice(0, 60)}`;
  if (url.username || url.password) return 'Links must not contain credentials';
  if (url.port) return 'Links must not specify a port';

  const host = url.hostname.toLowerCase();
  const looksWhatsApp = host.includes('whatsapp') || host.includes('wa.me') || /^wa\./.test(host);
  if (!looksWhatsApp) return null; // ordinary https links are not WhatsApp links

  const isWaMe = host === 'wa.me';
  const isApi = host === 'api.whatsapp.com' || host === 'wa.whatsapp.com';
  if (!isWaMe && !isApi) return `Unrecognised WhatsApp link host: ${host}`;

  let digits: string | null;
  if (isWaMe) {
    const m = url.pathname.match(/^\/(\d{8,15})\/?$/);
    if (!m) return 'wa.me links must look like https://wa.me/<number>';
    digits = m[1] ?? null;
    for (const key of url.searchParams.keys()) {
      if (key !== 'text') return `Unsupported wa.me query parameter: ${key}`;
    }
  } else {
    if (url.pathname !== '/send') return 'api.whatsapp.com links must use /send?phone=<number>';
    digits = normalizeBusinessPhoneDigits(url.searchParams.get('phone'));
    if (!digits) return 'WhatsApp link has no valid phone number';
  }

  if ((url.searchParams.get('text') ?? '').length > 500) return 'WhatsApp link text is too long';
  if (!businessDigits) return 'No WhatsApp business number is configured for this workspace';
  if (digits !== businessDigits) return 'WhatsApp link does not point at the workspace business number';
  return null;
}

/** Validates every URL in `text`. WhatsApp links must match `businessPhone`; other links must be https. */
export function validateReplyLinks(text: string, businessPhone: string | null | undefined): WhatsAppLinkCheck {
  const businessDigits = normalizeBusinessPhoneDigits(businessPhone);
  const reasons: string[] = [];
  // Placeholders are validated separately at render time.
  const withoutPlaceholders = text.replace(PLACEHOLDER, ' ');
  if (/\b(?:javascript|data|vbscript|file):/i.test(withoutPlaceholders)) {
    reasons.push('Unsafe URL scheme');
  }
  for (const match of withoutPlaceholders.matchAll(URL_TOKEN)) {
    const problem = checkToken(match[0], businessDigits);
    if (problem) reasons.push(problem);
  }
  return { ok: reasons.length === 0, reasons };
}

export function containsWhatsAppPlaceholder(text: string): boolean {
  PLACEHOLDER.lastIndex = 0;
  return PLACEHOLDER.test(text);
}

/**
 * Expands `{{whatsapp_link}}` placeholders and validates the final text. Never throws: callers
 * skip the automation (and log why) when `ok` is false.
 */
export function renderReplyWithWhatsAppLink(
  template: string,
  businessPhone: string | null | undefined
): { ok: true; text: string } | { ok: false; reasons: string[] } {
  const digits = normalizeBusinessPhoneDigits(businessPhone);
  let missingNumber = false;
  const expanded = template.replace(PLACEHOLDER, (_m, prefill?: string) => {
    if (!digits) {
      missingNumber = true;
      return '';
    }
    return buildWhatsAppLink(digits, prefill);
  });
  if (missingNumber) {
    return { ok: false, reasons: ['No WhatsApp business number is configured for this workspace'] };
  }
  const check = validateReplyLinks(expanded, businessPhone);
  return check.ok ? { ok: true, text: expanded } : { ok: false, reasons: check.reasons };
}
