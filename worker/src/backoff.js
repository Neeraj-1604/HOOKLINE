export const DEFAULT_BASE_DELAY_MS = 5_000;
export const DEFAULT_MAX_DELAY_MS = 300_000;

// Exponential backoff with equal jitter: returns a delay in [cap / 2, cap).
export function computeBackoffMs(
  attemptNumber,
  {
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    random = Math.random,
  } = {}
) {
  const exponent = Math.max(0, attemptNumber - 1);
  const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  const half = cap / 2;
  return Math.floor(half + random() * half);
}
