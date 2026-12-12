/**
 * Retry and rate-limit policy: reads back off and retry, writes never do, and
 * no wait may exceed fifteen seconds (docs/design.md §7).
 * @module dsh-x-studio/test/backoff
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  MAX_READ_RETRIES,
  MAX_WAIT_MS,
  RESET_WINDOW_MS,
  backoffDelay,
  isRetryableStatus,
  parseRateLimitHeaders,
  retryWait,
  shouldWait,
  waitUntilReset,
} from '../src/x/ratelimit.ts'
import { XHttp } from '../src/x/http.ts'
import { isXstError } from '../src/shared/errors.ts'

/**
 * A fetch stand-in that replays prepared responses.
 * @param responses - status/body pairs, consumed in order.
 * @returns the fake fetch and a call counter.
 */
function scriptedFetch(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    const next = responses.shift()
    if (next === undefined) throw new Error('scriptedFetch: no response left')
    return new Response(next.body === undefined ? '' : JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json', ...(next.headers ?? {}) },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

/**
 * An XHttp wired to a scripted fetch and an instant clock.
 * @param fetchImpl - the fake transport.
 * @param sleeps - collector for sleep durations.
 * @returns the client.
 */
function client(fetchImpl: typeof fetch, sleeps: number[] = []) {
  return new XHttp({
    baseUrl: 'https://api.x.test',
    userAgent: 'dsh-x-studio/test',
    getToken: async () => 'token-abc',
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    random: () => 0.5,
  })
}

test('backoff stays inside the configured window and grows', () => {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const delay = backoffDelay(attempt, () => 0.5)
    assert.ok(delay >= 0, 'delay is never negative')
    assert.ok(delay <= MAX_WAIT_MS, `delay ${String(delay)} exceeds the ceiling`)
  }
  assert.ok(backoffDelay(2, () => 0.99) > backoffDelay(0, () => 0.99))
})

test('waitUntilReset converts epoch seconds into a bounded wait', () => {
  assert.equal(waitUntilReset(1_000, 1_000_000), 1_000, 'a past reset waits the one-second floor')
  assert.equal(waitUntilReset(1_015, 1_000_000), 16_000, 'the reset second plus one second of slack')
  assert.equal(waitUntilReset(9_999_999, 1_000_000), RESET_WINDOW_MS, 'a far reset is clamped to fifteen minutes')
})

test('retryWait prefers the reset header and falls back to backoff', () => {
  const soon = new Headers({ 'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 2) })
  assert.ok(retryWait(soon, 0, () => 0.5) > 0)
  assert.ok(retryWait(undefined, 0, () => 0.5) >= 0)
  const far = new Headers({
    'x-rate-limit-remaining': '0',
    'x-rate-limit-reset': String(Math.floor(Date.now() / 1000) + 3600),
  })
  assert.equal(shouldWait(retryWait(far, 0, () => 0.5)), false, 'an hour is too long to sit through')
})

test('only 429 and 5xx count as retryable statuses', () => {
  assert.equal(isRetryableStatus(429), true)
  assert.equal(isRetryableStatus(500), true)
  assert.equal(isRetryableStatus(503), true)
  assert.equal(isRetryableStatus(400), false)
  assert.equal(isRetryableStatus(401), false)
  assert.equal(isRetryableStatus(404), false)
})

test('rate-limit headers are parsed into numbers', () => {
  const snapshot = parseRateLimitHeaders(
    new Headers({ 'x-rate-limit-limit': '300', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': '1700000000' }),
  )
  assert.deepEqual(snapshot, { limit: 300, remaining: 0, reset: 1_700_000_000 })
  assert.equal(parseRateLimitHeaders(new Headers()), undefined)
})

test('a read retries a 429 and then succeeds', async () => {
  const { impl, calls } = scriptedFetch([
    { status: 429, body: { title: 'rate limited' }, headers: { 'x-rate-limit-remaining': '0' } },
    { status: 200, body: { data: { id: '1' } } },
  ])
  const sleeps: number[] = []
  const response = await client(impl, sleeps).json<{ data: { id: string } }>('GET', '/2/users/me')
  assert.equal(response.status, 200)
  assert.equal(response.data.data.id, '1')
  assert.equal(calls.length, 2)
  assert.equal(sleeps.length, 1)
  assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, 'Bearer token-abc')
})

test('a read gives up after the retry budget and reports XST_X_API_ERROR', async () => {
  const { impl, calls } = scriptedFetch(
    Array.from({ length: MAX_READ_RETRIES + 1 }, () => ({ status: 503, body: { title: 'unavailable' } })),
  )
  await assert.rejects(
    () => client(impl).json('GET', '/2/tweets/search/recent'),
    (error: unknown) => {
      assert.ok(isXstError(error))
      assert.equal(error.code, 'XST_X_API_ERROR')
      assert.equal(error.retryable, true)
      return true
    },
  )
  assert.equal(calls.length, MAX_READ_RETRIES + 1, 'first attempt plus two retries')
})

test('a write never retries a 429', async () => {
  const { impl, calls } = scriptedFetch([
    { status: 429, body: { title: 'rate limited' } },
    { status: 201, body: { data: { id: '1', text: 'hello' } } },
  ])
  await assert.rejects(
    () => client(impl).json('POST', '/2/tweets', { body: { text: 'hello' } }),
    (error: unknown) => {
      assert.ok(isXstError(error))
      assert.equal(error.code, 'XST_RATE_LIMITED')
      return true
    },
  )
  assert.equal(calls.length, 1, 'a write is never replayed')
})

test('401 and 402 map onto their contract codes without retrying', async () => {
  const unauthorized = scriptedFetch([{ status: 401, body: { title: 'unauthorized' } }])
  await assert.rejects(
    () => client(unauthorized.impl).json('GET', '/2/users/me'),
    (error: unknown) => isXstError(error) && error.code === 'XST_TOKEN_REVOKED',
  )
  assert.equal(unauthorized.calls.length, 1)

  const blocked = scriptedFetch([{ status: 402, body: { title: 'balance' } }])
  await assert.rejects(
    () => client(blocked.impl).json('GET', '/2/users/me'),
    (error: unknown) => isXstError(error) && error.code === 'XST_BALANCE_BLOCKED',
  )
  assert.equal(blocked.calls.length, 1)
})

test('a transport failure becomes XST_NETWORK and leaks no URL', async () => {
  const impl = (async () => {
    throw new TypeError('fetch failed: connect ECONNREFUSED https://api.x.test/2/users/me?secret=1')
  }) as unknown as typeof fetch
  await assert.rejects(
    () => client(impl).json('GET', '/2/users/me'),
    (error: unknown) => {
      assert.ok(isXstError(error))
      assert.equal(error.code, 'XST_NETWORK')
      assert.equal(error.retryable, true)
      assert.ok(!error.message.includes('secret=1'), 'request details must not reach the caller')
      assert.ok(error.message.includes('/2/users/me'), 'the endpoint path still names the failure')
      return true
    },
  )
})
