/**
 * Tool surface: the nine definitions, their schemas, their descriptions and
 * the payload/render contract the registry expects (docs/api-contract.md §3).
 *
 * The studio is a stub here on purpose: this file checks the shell the model
 * reads (names, parameters, price hints, approval wording, rendered text), not
 * the X calls — those are covered by `test/mock-x-api.test.ts` and the service.
 * @module dsh-x-studio/test/tools
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import { registerTools } from '../src/tools.ts'
import { resolveConfig } from '../src/config.ts'
import { XstError } from '../src/shared/errors.ts'
import type { TweetSummary } from '../src/shared/types.ts'

/** One parameter node as the DSL compiles it. */
interface Param {
  type?: string
  description?: string
  enum?: unknown[]
}

/** One registered definition, loosely typed (`parameters` is compiled JSON Schema). */
interface Captured {
  name: string
  description: string
  parameters: { type?: string; required?: string[]; properties?: Record<string, Param> }
  output: { schema: unknown; render: (args: Record<string, unknown>, value: unknown) => Array<{ type: string; text?: string }> }
  execute: (args: Record<string, unknown>, exec?: unknown) => Promise<Record<string, unknown>>
}

/** Build the registration harness with a stub context and studio. */
function harness(studio: Record<string, unknown>, config = resolveConfig({})) {
  const captured: Captured[] = []
  const disposers: Array<() => void> = []
  const ctx = {
    tools: {
      register: (definition: Captured) => {
        captured.push(definition)
        const dispose = () => undefined
        disposers.push(dispose)
        return dispose
      },
    },
    logger: { debug: () => undefined, warn: () => undefined },
  } as unknown as Context
  const registered = registerTools(ctx, studio as never, config)
  return { captured, registered }
}

/** A tweet as the tools render it. */
const TWEET: TweetSummary = {
  id: '1900000000000000001',
  text: 'hello',
  created_at: '2026-12-12T06:30:00.000Z',
  author: { id: '1234567890', username: 'mockdev' },
  url: 'https://x.com/mockdev/status/1900000000000000001',
}

/** A studio stub whose reads return one tweet. */
function stubStudio(overrides: Record<string, unknown> = {}) {
  return {
    status: async () => ({
      ok: true,
      state: { status: 'disconnected', mock: true },
      usage: { month: '2026-12', post_reads: 0, usd: 0, cap: 3_000_000, day: '2026-12-12' },
      events: { count: 0, dropped: 0, path: '/tmp/events.json' },
      pricing: { post_read_usd: 0.005, owned_post_read_usd: 0.001, post_create_usd: 0.015, post_create_with_url_usd: 0.2 },
      warnings: ['Mock mode is on'],
    }),
    search: async () => ({ tweets: [TWEET], ids: [TWEET.id], cost_estimate: { usd: 0.005, breakdown: [] }, usage: {} }),
    timeline: async () => ({ tweets: [TWEET], ids: [TWEET.id], cost_estimate: { usd: 0.001, breakdown: [] }, usage: {} }),
    me: async () => ({ account: { id: '1', username: 'mockdev', name: 'Mock Dev' }, cost_estimate: { usd: 0.01, breakdown: [] }, cached: false }),
    post: async () => ({
      tweet: { id: TWEET.id, text: 'hello', url: TWEET.url },
      cost_estimate: { usd: 0.015, breakdown: [] },
      approval: 'not_required',
    }),
    activity: async () => ({ items: [], total: 0, next_cursor: null, cost_total_usd: 0 }),
    connect: async () => ({ status: 'pending', authorize_url: 'https://x.test/authorize', redirect_uri: 'http://127.0.0.1:56131/callback', expires_at: '2026-12-12T00:05:00.000Z', notice: 'open the URL' }),
    disconnect: async () => ({ state: { status: 'disconnected' }, removed: true }),
    ...overrides,
  }
}

/** Find one definition by name. */
function pick(captured: Captured[], name: string): Captured {
  const found = captured.find(definition => definition.name === name)
  assert.ok(found !== undefined, `${name} is registered`)
  return found
}

/** Call a definition with a minimal execution context. */
function exec() {
  return { agent: undefined, callId: 'call-1', signal: new AbortController().signal }
}

test('exactly the nine contract tools are registered, in order', () => {
  const { captured, registered } = harness(stubStudio())
  assert.deepEqual(captured.map(definition => definition.name), [
    'xst_status',
    'xst_connect',
    'xst_disconnect',
    'xst_me',
    'xst_search',
    'xst_user_tweets',
    'xst_post',
    'xst_timeline',
    'xst_activity',
  ])
  assert.equal(registered.length, 9, 'one disposer per tool')
})

test('every description says when to use it and what it costs', () => {
  const { captured } = harness(stubStudio())
  for (const definition of captured) {
    assert.ok(definition.description.length > 80, `${definition.name} describes its use`)
    assert.match(definition.description, /cost|costs|price|\$/i, `${definition.name} states a price`)
  }
  assert.match(pick(captured, 'xst_status').description, /costs nothing/)
  const post = pick(captured, 'xst_post')
  assert.match(post.description, /0\.015/)
  assert.match(post.description, /approval/)
  assert.match(post.description, /never post the same text twice/i)
})

test('mock mode is disclosed in every description', () => {
  const { captured } = harness(stubStudio(), resolveConfig({ mock: true }))
  for (const definition of captured) {
    assert.match(definition.description, /Mock X server/, `${definition.name} mentions mock mode`)
  }
})

test('required parameters and enums match the contract', () => {
  const { captured } = harness(stubStudio())
  const props = (name: string) => pick(captured, name).parameters.properties ?? {}
  assert.deepEqual(pick(captured, 'xst_search').parameters.required, ['query'])
  assert.deepEqual(pick(captured, 'xst_post').parameters.required, ['text'])
  assert.deepEqual(props('xst_activity').kind?.enum, ['all', 'post', 'search', 'read', 'error'])
  assert.deepEqual(props('xst_search').sort_order?.enum, ['recency', 'relevancy'])
  assert.equal(pick(captured, 'xst_status').parameters.required, undefined)
  assert.equal(props('xst_status').query, undefined, 'no parameters at all')
  assert.match(props('xst_post').confirm_cost?.description ?? '', /0\.200/)
  // M13: X rejects search pages under 10 and user-tweet pages under 5, so the
  // advertised range has to match what the endpoint accepts.
  assert.match(props('xst_search').max_results?.description ?? '', /10–100/)
  assert.match(props('xst_user_tweets').max_results?.description ?? '', /5–100/)
})

test('xst_status renders a summary and passes the report through', async () => {
  const { captured } = harness(stubStudio())
  const definition = pick(captured, 'xst_status')
  const result = await definition.execute({}, exec())
  assert.equal(result.ok, true)
  assert.match(String(result.summary), /state: disconnected \(mock\)/)
  assert.match(String(result.summary), /warning: Mock mode is on/)
  const blocks = definition.output.render({}, result)
  assert.equal(blocks[0]?.type, 'text')
  assert.match(blocks[0]?.text ?? '', /state: disconnected/)
})

test('xst_search renders one line per post and keeps the cost', async () => {
  const { captured } = harness(stubStudio())
  const definition = pick(captured, 'xst_search')
  const result = await definition.execute({ query: 'mock', max_results: 10 }, exec())
  assert.match(String(result.text), /1900000000000000001/)
  assert.equal((result.cost_estimate as { usd: number }).usd, 0.005, 'the read price rides on the estimate')
  assert.ok(Array.isArray(result.tweets))
})

test('xst_post forwards the approval context and reports the approval outcome', async () => {
  const seen: unknown[] = []
  const studio = stubStudio({
    post: async (input: unknown, context: unknown) => {
      seen.push({ input, context })
      return { tweet: { id: TWEET.id, text: 'hi', url: TWEET.url }, cost_estimate: { usd: 0.015, breakdown: [] }, approval: 'granted' }
    },
  })
  const { captured } = harness(studio)
  const definition = pick(captured, 'xst_post')
  const result = await definition.execute({ text: 'hi' }, exec())
  assert.equal(seen.length, 1)
  const forwarded = seen[0] as { input: { text: string; confirmCost: boolean }; context: { callId: string; signal: unknown } }
  assert.equal(forwarded.input.text, 'hi')
  assert.equal(forwarded.input.confirmCost, false, 'absent confirm_cost defaults to false')
  assert.equal(forwarded.context.callId, 'call-1')
  assert.match(String(result.text), /approval: granted/)
  assert.equal(result.cost_usd, 0.015)
})

test('a failing studio call surfaces as an XstError for the model', async () => {
  const studio = stubStudio({
    search: async () => {
      throw new XstError('XST_RATE_LIMITED', 'slow down', { retryable: true })
    },
  })
  const { captured } = harness(studio)
  await assert.rejects(
    () => pick(captured, 'xst_search').execute({ query: 'mock' }, exec()),
    (error: unknown) => error instanceof XstError && error.code === 'XST_RATE_LIMITED',
  )
})

test('xst_timeline and xst_activity render their own summaries', async () => {
  const { captured } = harness(stubStudio())
  const timeline = await pick(captured, 'xst_timeline').execute({ max_results: 20 }, exec())
  assert.match(String(timeline.text), /@mockdev|1900000000000000001/)
  const activity = await pick(captured, 'xst_activity').execute({}, exec())
  assert.match(String(activity.text), /^history: 0 event\(s\)/)
})
