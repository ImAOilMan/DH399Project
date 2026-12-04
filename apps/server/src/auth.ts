// Constant-time string comparison for tokens and secrets (avoids leaking how many leading characters matched).
import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s: string) => createHash('sha256').update(s).digest();

export function safeEqual(given: string, expected: string): boolean {
  return given.length > 0 && expected.length > 0 && timingSafeEqual(digest(given), digest(expected));
}
