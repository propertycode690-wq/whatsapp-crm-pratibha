import crypto from 'node:crypto';
import type { AppEnv } from '../../config/env';

/**
 * Derives a per-channel Telegram webhook secret from dedicated webhook/encryption secrets
 * (never from JWT_ACCESS_SECRET).
 */
export function deriveTelegramWebhookSecret(channelId: string, env: AppEnv): string | null {
  const secretBase = env.TELEGRAM_WEBHOOK_SECRET || env.ENCRYPTION_KEY;
  if (!secretBase) {
    return null;
  }
  return crypto
    .createHmac('sha256', secretBase)
    .update(`tg_webhook_${channelId}`)
    .digest('hex')
    .slice(0, 64);
}
