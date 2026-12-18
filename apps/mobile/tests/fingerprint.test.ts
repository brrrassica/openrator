import { describe, expect, it } from 'vitest';

import { shortHash } from '../src/core/fingerprint';

describe('shortHash', () => {
  it('never embeds raw key characters in the persisted digest', () => {
    // Zen keys have no fixed public prefix, so every character is secret.
    const zenKey = 'Zx9kQ2v7Lp4rTn8m';
    const digest = shortHash(zenKey);
    expect(digest).toMatch(/^[0-9a-f]{8}$/);
    for (let i = 1; i <= zenKey.length; i++) {
      expect(digest.includes(zenKey.slice(0, i).toLowerCase())).toBe(false);
      expect(digest.includes(zenKey.slice(0, i))).toBe(false);
    }
  });

  it('is stable and differs per key', () => {
    expect(shortHash('sk-or-v1-abc')).toBe(shortHash('sk-or-v1-abc'));
    expect(shortHash('sk-or-v1-abc')).not.toBe(shortHash('sk-or-v1-abd'));
  });
});
