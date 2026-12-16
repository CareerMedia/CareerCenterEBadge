/** Single-process duplicate-send cooldown (matches current Render single-instance model). */
const recentSends = new Map<string, number>();

const DEFAULT_COOLDOWN_MS = 60_000;

export function clearEmailDedupe(): void {
  recentSends.clear();
}

export function wasRecentlySent(dedupeKey: string, cooldownMs = DEFAULT_COOLDOWN_MS): boolean {
  const previous = recentSends.get(dedupeKey);
  if (previous == null) return false;
  return Date.now() - previous < cooldownMs;
}

export function markSent(dedupeKey: string): void {
  recentSends.set(dedupeKey, Date.now());
  // Opportunistic prune
  if (recentSends.size > 500) {
    const cutoff = Date.now() - DEFAULT_COOLDOWN_MS * 2;
    for (const [key, at] of recentSends) {
      if (at < cutoff) recentSends.delete(key);
    }
  }
}
