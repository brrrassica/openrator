/**
 * OpenRator — non-secret key fingerprints.
 * The raw key never leaves memory; only this short stable digest is persisted.
 */

/**
 * FNV-1a-ish 32-bit digest of the key. Only the digest is returned: embedding
 * raw key characters (even a short "prefix" slice) would persist secret
 * material — for keys without a fixed public prefix (OpenCode Zen), the first
 * characters ARE part of the secret.
 */
export function shortHash(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
