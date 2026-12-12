/**
 * End-to-end against the mock X server: paging, author expansion, link
 * surcharge settlement, dedupe and the failure scenarios a user can hit
 * (docs/api-contract.md §7).
 *
 * The mock lives at `test/mock-x-server.mjs` and is owned by the client/mock
 * workstream; this file only drives it over HTTP through the real X client.
 * @module dsh-x-studio/test/mock-x-api
 */

import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startMockServer } from './mock-x-server.mjs'
import { XApi, TWEET_FIELDS } from '../src/x/api.ts'
import { XHttp } from '../src/x/http.ts'
import { dedupedReadEstimate, postEstimate, settlePostEstimate, withinMonthlyCap } from '../src/x/cost.ts'
import { DEFAULT_PRICING } from '../src/config.ts'
import { isXstError } from '../src/shared/errors.ts'

interface MockServer {
  url: string
  port: number
  fixtures: { account: { id: string; username: string } }
  setScenario: (scenario: string) => void
  snapshot: () => {
    counts: { requests: number; server_errors_left: number; rate_limited_fired: boolean; created_posts: number }
  }
  close: () => Promise<void>
}

const mock = (await startMockServer({ port: 0, host: '127.0.0.1' })) as unknown as MockServer

/** Build a client for one access token. */
function api(token = 'mock-access'): XApi {
  return new XApi(
    new XHttp({
      baseUrl: mock.url,
      userAgent: 'dsh-x-studio/test',
      getToken: () => Promise.resolve(token),
      sleep: () => Promise.resolve(),
    }),
  )
}

before(() => {
  mock.setScenario('ok')
})

after(async () => {
  await mock.close()
})

test('users/me returns the fixture account', async () => {
  const me = await api().me()
  assert.equal(me.username, mock.fixtures.account.username)
  assert.equal(me.id, mock.fixtures.account.id)
})

test('search expands authors and carries created_at', async () => {
  const page = await api().searchRecent({ query: 'mock', maxResults: 10, sortOrder: 'recency' })
  assert.ok(page.tweets.length > 0, 'the fixture search returns posts')
  const tweet = page.tweets[0]
  assert.ok(tweet?.id, 'a post has an id')
  assert.ok(tweet?.created_at, 'created_at requires tweet.fields on the request')
  assert.ok(tweet?.author?.username, 'includes.users requires expansions=author_id')
  assert.match(TWEET_FIELDS, /created_at/)
})

test('search pages with next_token and stops when the mock runs out', async () => {
  const first = await api().searchRecent({ query: 'mock', maxResults: 10, sortOrder: 'recency' })
  assert.ok(first.tweets.length <= 10, 'the page never exceeds max_results')
  const ids = new Set(first.tweets.map(tweet => tweet.id))
  assert.equal(ids.size, first.tweets.length, 'a page carries no duplicate posts')
  if (first.nextToken === undefined) return
  const second = await api().searchRecent({
    query: 'mock',
    maxResults: 10,
    sortOrder: 'recency',
    nextToken: first.nextToken,
  })
  for (const tweet of second.tweets) assert.ok(!ids.has(tweet.id), 'pages do not overlap')
})

test('the owned timeline is readable for the authenticated account', async () => {
  const page = await api().homeTimeline({ userId: mock.fixtures.account.id, maxResults: 5, excludeReplies: false, excludeReposts: false })
  assert.ok(Array.isArray(page.tweets))
})

test('a post without a link costs the base price and is not corrected', async () => {
  const estimate = postEstimate('hello from the mock, no links here')
  assert.equal(estimate.usd, DEFAULT_PRICING.post_create_usd)
  assert.equal(estimate.multiplier, undefined)
  const { tweet, response } = await api().createPost({ text: 'hello from the mock, no links here' })
  assert.match(tweet.id, /^1900000000/)
  assert.equal(tweet.url, `https://x.com/i/status/${tweet.id}`)
  const settled = settlePostEstimate(estimate, response.data?.data?.entities?.urls?.length ?? 0)
  assert.equal(settled.corrected, undefined, 'nothing to refund')
})

test('a post with a link pays the surcharge and keeps it when X attaches a card', async () => {
  const text = 'reading https://example.test/article right now'
  const estimate = postEstimate(text)
  assert.equal(estimate.breakdown[0]?.unit, 'post_create_with_url')
  assert.equal(estimate.breakdown[0]?.unit_usd, DEFAULT_PRICING.post_create_with_url_usd)
  assert.equal(estimate.reason, 'url_surcharge')
  const { response } = await api().createPost({ text })
  const urls = response.data?.data?.entities?.urls?.length ?? 0
  assert.ok(urls >= 1, 'the mock always reports entities.urls for a link post')
  const settled = settlePostEstimate(estimate, urls)
  assert.equal(settled.corrected, undefined)
  assert.equal(settled.breakdown[0]?.unit_usd, DEFAULT_PRICING.post_create_with_url_usd)
})

test('an uncharged surcharge is refunded when X attaches no card', () => {
  const estimate = postEstimate('look https://example.test/x')
  const settled = settlePostEstimate(estimate, 0)
  assert.equal(settled.corrected, true)
  assert.equal(settled.breakdown[0]?.unit, 'post_create')
})

test('a second read of the same posts on the same day costs nothing', () => {
  const ids = ['1900000000000000001', '1900000000000000002']
  const first = dedupedReadEstimate('owned', ids, {}, '2026-12-12')
  assert.equal(first.estimate.usd, 0.002)
  const seen = Object.fromEntries(first.billableIds.map(id => [id, '2026-12-12']))
  const again = dedupedReadEstimate('owned', ids, seen, '2026-12-12')
  assert.equal(again.estimate.usd, 0)
  assert.deepEqual(again.estimate.deduped, ids)
  assert.deepEqual(again.billableIds, [])
  const tomorrow = dedupedReadEstimate('owned', ids, seen, '2026-12-13')
  assert.equal(tomorrow.estimate.usd, 0.002, 'dedupe is per UTC day')
})

test('the monthly cap is enforced unless explicitly overridden', () => {
  assert.equal(withinMonthlyCap(2_999_999, DEFAULT_PRICING, false, 10), false)
  assert.equal(withinMonthlyCap(2_999_990, DEFAULT_PRICING, false, 10), true)
  assert.equal(withinMonthlyCap(9_000_000, DEFAULT_PRICING, true, 10), true)
})

test('a bad token maps to XST_TOKEN_REVOKED', async () => {
  await assert.rejects(
    () => api('not-a-token').me(),
    (error: unknown) => isXstError(error) && error.code === 'XST_TOKEN_REVOKED',
  )
})

test('a blocked balance maps to XST_BALANCE_BLOCKED', async () => {
  mock.setScenario('balance-blocked')
  try {
    await assert.rejects(
      () => api().me(),
      (error: unknown) => isXstError(error) && error.code === 'XST_BALANCE_BLOCKED',
    )
  } finally {
    mock.setScenario('ok')
  }
})

test('one 429 is retried transparently and the read succeeds', async () => {
  mock.setScenario('rate-limited')
  try {
    const page = await api().searchRecent({ query: 'mock', maxResults: 10, sortOrder: 'recency' })
    assert.ok(page.tweets.length > 0)
  } finally {
    mock.setScenario('ok')
  }
})

test('5xx responses are retried until the budget is spent', async () => {
  mock.setScenario('server-error')
  try {
    const armed = mock.snapshot().counts.server_errors_left
    assert.ok(armed > 0, 'the scenario arms at least one 500')
    const requestsBefore = mock.snapshot().counts.requests
    const me = await api().me()
    assert.equal(me.username, mock.fixtures.account.username)
    const spent = mock.snapshot().counts.requests - requestsBefore
    assert.equal(spent, armed + 1, 'one attempt per armed error plus the successful one')
    assert.equal(mock.snapshot().counts.server_errors_left, 0, 'the retry budget outlasted the errors')
  } finally {
    mock.setScenario('ok')
  }
})

test('a persistently limited read fails fast instead of sleeping 30s', async () => {
  mock.setScenario('rate-limited-always')
  try {
    await assert.rejects(
      () => api().me(),
      (error: unknown) => {
        assert.ok(isXstError(error))
        assert.equal(error.code, 'XST_RATE_LIMITED')
        assert.equal(error.retryable, true)
        return true
      },
    )
  } finally {
    mock.setScenario('ok')
  }
})

test('a local copy of the tweet is readable after posting', async () => {
  const before = mock.snapshot().counts.created_posts
  const { tweet } = await api().createPost({ text: 'round trip through GET /2/tweets/:id' })
  assert.equal(mock.snapshot().counts.created_posts, before + 1)
  const fetched = await api().tweet(tweet.id)
  assert.equal(fetched.id, tweet.id)
  assert.equal(fetched.text, 'round trip through GET /2/tweets/:id')
})
