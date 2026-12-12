import crypto from 'node:crypto';
import { getEnv, type AppEnv } from '../../config/env';

const ALGORITHM = 'aes-256-gcm';

function resolveEncryptionKey(env: AppEnv): Buffer {
  const rawKey = env.ENCRYPTION_KEY;
  if (!rawKey) {
    if (env.NODE_ENV === 'production') {
      throw new Error('ENCRYPTION_KEY (min 32 chars) must be configured in production.');
    }
    const devFallback = env.JWT_ACCESS_SECRET || 'whatsapp-crm-dev-only-encryption-key';
    return crypto.createHash('sha256').update(devFallback).digest();
  }
  return crypto.createHash('sha256').update(rawKey).digest();
}

export function encryptSecret(plainText: string, env: AppEnv = getEnv()): string {
  const key = resolveEncryptionKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(cipherText: string, env: AppEnv = getEnv()): string {
  const parts = cipherText.split(':');
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted secret format');
  }
  const [ivHex, tagHex, dataHex] = parts;
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error('Invalid encrypted secret format');
  }
  const key = resolveEncryptionKey(env);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}
