/**
 * WhatsApp users with a username can hide their phone number. Meta then identifies them only by a
 * business-scoped user ID such as `US.13491208655302741918`: country code, period, up to 128
 * alphanumeric characters. It must be sent back exactly as received.
 */
const BUSINESS_SCOPED_USER_ID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/;

export function isWhatsAppUserId(value: string | null | undefined): boolean {
  return BUSINESS_SCOPED_USER_ID.test(String(value ?? '').trim());
}

/** Returns the user ID untouched, or the digits of a phone number. */
export function normalizeWhatsAppRecipient(recipient: string): string {
  const trimmed = recipient.trim();
  return isWhatsAppUserId(trimmed) ? trimmed : trimmed.replace(/\D/g, '');
}
