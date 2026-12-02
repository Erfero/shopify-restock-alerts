import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Shopify access and refresh tokens are encrypted at rest with AES-256-GCM.
 * A database dump alone is not enough to call the Admin API of a merchant:
 * the attacker would also need TOKEN_ENCRYPTION_KEY, which lives in the secret manager.
 *
 * Format: v1:<iv>:<auth tag>:<ciphertext> (base64 parts). The version prefix
 * leaves room for a key rotation later.
 */
export function createTokenCipher(hexKey: string) {
  const key = Buffer.from(hexKey, 'hex');
  if (key.length !== 32) throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes');

  return {
    encrypt(plain: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return ['v1', iv.toString('base64'), tag.toString('base64'), encrypted.toString('base64')].join(':');
    },

    decrypt(payload: string): string {
      const [version, iv, tag, data] = payload.split(':');
      if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unsupported encrypted token format');
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
    },
  };
}

export type TokenCipher = ReturnType<typeof createTokenCipher>;

/** Constant-time comparison: the time taken does not reveal how many characters matched. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function hmacSha256(secret: string, data: string | Buffer, encoding: 'hex' | 'base64'): string {
  return createHmac('sha256', secret).update(data).digest(encoding);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}
