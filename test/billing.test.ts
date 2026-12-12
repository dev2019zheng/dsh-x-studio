/**
 * What the month is charged, and what a read really costs.
 *
 * Three review findings live here, all about the same drift: what the panel
 * reports as spent versus what X will bill.
 * - M2: the month counted every post returned, not every post *billed*, so the
 *   cap and the invoice diverged once the 24-hour dedupe kicked in.
 * - M3: an account lookup billed $0.010 but the month only counted the page, and
 *   `userTweets` reported a cost without the lookup line it had just paid.
 * - M1: `disconnect()` reset the month silently, so a reconnect looked free.
 * @module dsh-x-studio/test/billing
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { startMockServer } from './mock-x-server.mjs'
import { XStudio } from '../lib/index.js'
import { AuthStore } from '../src/store/auth.ts'
import type { CostEstimate, UsageSnapshot } from '../src/shared/types.ts'

interface Outcome {
  tweets: { id: string }[]
  cost_estimate: CostEstimate
}

interface Studio {
  status: () => Promise<{ usage: UsageSnapshot }>
  search: (input: { query: string; maxResults: number; sortOrder: 'recency' }) => Promise<Outcome>
  me: () => Promise<{ account?: { id: string }; cost_estimate: CostEstimate }>
  userTweets: (input: {
    username: string
    maxResults: number
    excludeReplies: boolean
    excludeReposts: boolean
  }) => Promise<Outcome>
  disconnect: (keepEvents?: boolean, resetUsage?: boolean) => Promise<{ usage_kept: boolean }>
}

const mock = await startMockServer({ port: 0, host: '127.0.0.1' })
let ctx: Context
let studio: Studio
let dir = ''

/** Price per standard Post read, from the shipped price list. */
const POST_READ_USD = 0.005

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'xst-billing-'))
  const store = new AuthStore(dir)
  await store.save(
    {
      accessToken: 'mock-access',
      refreshToken: 'mock-refresh',
      tokenType: 'bearer',
      scope: 'tweet.read tweet.write users.read offline.access',
      expiresAt: Date.now() + 3_600_000,
    },
    { mock: true },
  )
  ctx = new Context()
  ctx.provide('tools', { register: () => () => {} })
  await ctx.plugin(XStudio, {
    mock: true,
    mock_base_url: mock.url,
    client_id: 'test-client',
    store_dir: dir,
    post_approval: false,
    cost_confirm: false,
  })
  studio = ctx.get('xStudio') as unknown as Studio
})

after(async () => {
  await ctx.fiber.dispose()
  await mock.close()
  await rm(dir, { recursive: true, force: true })
})

describe('read accounting (M2/M3)', () => {
  it('counts the posts it bills, not every post it saw', async () => {
    const first = await studio.search({ query: '#dsh', maxResults: 10, sortOrder: 'recency' })
    const seen = first.tweets.length
    assert.ok(seen > 0, 'the fixture search returns posts')

    const afterFirst = await studio.status()
    assert.equal(
      afterFirst.usage.post_reads,
      seen,
      'the month counts exactly the returned posts before any dedupe',
    )
    assert.equal(Math.round(afterFirst.usage.usd * 1000), Math.round(seen * POST_READ_USD * 1000))

    // The same query inside the same UTC day: X bills nothing twice.
    const second = await studio.search({ query: '#dsh', maxResults: 10, sortOrder: 'recency' })
    const afterSecond = await studio.status()
    assert.equal(afterSecond.usage.post_reads, seen, 'a repeated read does not grow the month')
    assert.equal(afterSecond.usage.usd, afterFirst.usage.usd, 'and does not grow the bill')
    assert.equal(second.cost_estimate.usd, 0, 'the estimate says this page was already paid for')
  })

  it('charges an account lookup to the month and into the reported cost', async () => {
    const before = await studio.status()
    const account = await studio.me()
    const afterMe = await studio.status()
    assert.equal(afterMe.usage.user_reads, before.usage.user_reads + 1, 'the lookup is one user read')
    assert.equal(afterMe.usage.post_reads, before.usage.post_reads, 'a user read is not a post read')
    assert.ok(account.cost_estimate.breakdown.some(line => line.unit === 'user_read'))

    const tweets = await studio.userTweets({
      username: 'alice',
      maxResults: 5,
      excludeReplies: false,
      excludeReposts: false,
    })
    const units = tweets.cost_estimate.breakdown.map(line => line.unit)
    assert.ok(units.includes('user_read'), `the lookup is part of the reported cost: ${units.join(',')}`)
    const summed = tweets.cost_estimate.breakdown.reduce((total, line) => total + line.count * line.unit_usd, 0)
    assert.equal(
      Math.round(tweets.cost_estimate.usd * 1000),
      Math.round(summed * 1000),
      'the total is the sum of its lines',
    )
  })
})

describe('disconnect keeps the month (M1)', () => {
  it('keeps usage by default and only clears it on request', async () => {
    const before = await studio.status()
    const kept = await studio.disconnect()
    assert.equal(kept.usage_kept, true)
    const afterDisconnect = await studio.status()
    assert.equal(afterDisconnect.usage.post_reads, before.usage.post_reads, 'the month survives a disconnect')
    assert.equal(afterDisconnect.usage.user_reads, before.usage.user_reads)

    const cleared = await studio.disconnect(true, true)
    assert.equal(cleared.usage_kept, false)
    const afterReset = await studio.status()
    assert.equal(afterReset.usage.post_reads, 0)
    assert.equal(afterReset.usage.user_reads, 0)
  })
})
