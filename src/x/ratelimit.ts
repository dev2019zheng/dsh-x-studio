/**
 * Rate-limit headers, waiting policy and retry backoff.
 *
 * The numbers here are the contract's: at most two retries, a `retry-after` is
 * honoured exactly, and a wait longer than {@link MAX_WAIT_MS} is not slept
 * through at all — the call fails with the reset time instead of retrying early
 * into the same window. Writes are never retried (docs/design.md §7).
 * @module dsh-x-studio/x/ratelimit
 */

/** Read retries after the first attempt. */
export const MAX_READ_RETRIES = 2

/**
 * Length of X's shortest rate-limit window: a reset can never be further away
 * than this, so a reset-derived wait is clamped to it.
 */
export const RESET_WINDOW_MS = 15 * 60 * 1000

/**
 * Longest wait this plugin will sit through before failing fast.
 *
 * X's shortest window is 15 minutes, so a reset-based wait usually exceeds this
 * and becomes a `XST_RATE_LIMITED` answer with the reset time. What this cap must
 * never do is shorten a server-provided `retry-after`: retrying early burns the
 * same window twice.
 */
export const MAX_WAIT_MS = 45_000

/** Header snapshot of one X API response. */
export interface RateLimitSnapshot {
  limit?: number
  remaining?: number
  /** Unix seconds at which the window resets. */
  reset?: number
}

/**
 * Read `x-rate-limit-*` headers.
 * @param headers - response headers.
 * @returns the parsed snapshot, or `undefined` when the response carried none.
 */
export function parseRateLimitHeaders(headers: Headers): RateLimitSnapshot | undefined {
  const limit = readInt(headers.get('x-rate-limit-limit'))
  const remaining = readInt(headers.get('x-rate-limit-remaining'))
  const reset = readInt(headers.get('x-rate-limit-reset'))
  if (limit === undefined && remaining === undefined && reset === undefined) return undefined
  const snapshot: RateLimitSnapshot = {}
  if (limit !== undefined) snapshot.limit = limit
  if (remaining !== undefined) snapshot.remaining = remaining
  if (reset !== undefined) snapshot.reset = reset
  return snapshot
}

/**
 * Parse one integer header, tolerating junk.
 * @param raw - header value.
 * @returns the integer, or `undefined`.
 */
function readInt(raw: string | null): number | undefined {
  if (raw === null) return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? Math.trunc(value) : undefined
}

/**
 * Convert a window reset into a wait duration.
 * @param resetSeconds - unix seconds from `x-rate-limit-reset`.
 * @param nowMs - current epoch milliseconds.
 * @returns a wait clamped to [1 s, {@link RESET_WINDOW_MS}].
 */
export function waitUntilReset(resetSeconds: number, nowMs: number = Date.now()): number {
  return Math.min(Math.max(resetSeconds * 1000 - nowMs + 1000, 1000), RESET_WINDOW_MS)
}

/**
 * Exponential backoff with ±20% jitter.
 * @param attempt - 1-based retry attempt.
 * @param random - injectable randomness in [0, 1).
 * @returns the delay for this attempt (1 s, 2 s, 4 s, ... ±20%).
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const base = 1000 * 2 ** Math.max(0, attempt - 1)
  const jitter = 0.8 + random() * 0.4
  return Math.round(base * jitter)
}

/**
 * Pick the wait before a retry.
 * @param headers - response headers, when the failure had a response.
 * @param attempt - 1-based retry attempt.
 * @param random - injectable randomness.
 * @returns the wait in milliseconds.
 */
export function retryWait(headers: Headers | undefined, attempt: number, random: () => number = Math.random): number {
  const retryAfter = headers?.get('retry-after')
  if (retryAfter !== null && retryAfter !== undefined) {
    const seconds = Number(retryAfter)
    // Exact, not clamped: {@link shouldWait} decides whether we may sit it out.
    if (Number.isFinite(seconds) && seconds >= 0) return Math.max(seconds * 1000, 1000)
  }
  const snapshot = headers === undefined ? undefined : parseRateLimitHeaders(headers)
  if (snapshot?.reset !== undefined && snapshot.remaining === 0) return waitUntilReset(snapshot.reset)
  return backoffDelay(attempt, random)
}

/**
 * Report whether an HTTP status is worth another attempt.
 * @param status - response status.
 * @returns true for 429 and 5xx.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

/**
 * Report whether this process may sleep for the computed wait instead of failing.
 * @param waitMs - computed wait.
 * @returns whether to retry.
 */
export function shouldWait(waitMs: number): boolean {
  return waitMs <= MAX_WAIT_MS
}
