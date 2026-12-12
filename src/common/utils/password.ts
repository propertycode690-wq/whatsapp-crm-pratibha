import argon2 from 'argon2';

/**
 * Hash a plaintext password using Argon2id.
 */
export async function hashPassword(plainText: string): Promise<string> {
  return argon2.hash(plainText, {
    type: argon2.argon2id,
  });
}

/**
 * Verify a plaintext password against a stored Argon2id hash.
 * Returns false if verification fails or the hash format is invalid.
 */
export async function verifyPassword(hash: string, plainText: string): Promise<boolean> {
  if (!hash || !plainText) {
    return false;
  }
  try {
    return await argon2.verify(hash, plainText);
  } catch {
    return false;
  }
}
