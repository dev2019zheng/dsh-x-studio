/**
 * A failed refresh must not be reported as a revoked grant.
 *
 * Review finding M15: every refresh failure was classified `XST_TOKEN_REVOKED`,
 * so one 500 or one timeout from X told the user to reconnect and the stored
 * refresh token was treated as dead. Only `invalid_grant` means revocation;
 * anything else keeps the grant and stays retryable.
 * @module dsh-x-studio/test/refresh
 */

import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { XStudio } from '../lib/index.js'
import { AuthStore } from '../src/store/auth.ts'

/** A record whose access token already expired, written straight to the store. */
const EXPIRED_TOKENS = {
  accessToken: 'stale-access',
  refreshToken: 'live-refresh',
  tokenType: 'bearer',
  scope: 'tweet.read tweet.write users.read offline.access',
  expiresAt: Date.now() - 60_000,
}

/** What the stub token endpoint answers on the next call. */
type TokenMode = 'server-error' | 'invalid-grant' | 'ok'

let mode: TokenMode = 'server-error'
let tokenCalls = 0
let stub: Server
let baseUrl = ''
let dir = ''

/** Answer the token endpoint according to {@link mode}. */
function answer(response: ServerResponse): void {
  tokenCalls += 1
  if (mode === 'ok') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        access_token: 'fresh-access',
        refresh_token: 'fresh-refresh',
        token_type: 'bearer',
        scope: EXPIRED_TOKENS.scope,
        expires_in: 7200,
      }),
    )
    return
  }
  if (mode === 'invalid-grant') {
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'invalid_grant', error_description: 'Value passed for the token was invalid.' }))
    return
  }
  response.writeHead(500, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: 'internal_error' }))
}

/** Start the stub token endpoint on a loopback port. */
async function startStub(): Promise<void> {
  stub = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'POST' && request.url === '/2/oauth2/token') {
      request.resume()
      answer(response)
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', () => resolve()))
  const address = stub.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  baseUrl = `http://127.0.0.1:${String(port)}`
}

/** Build one service whose stored grant is already stale. */
async function boot(): Promise<Context> {
  dir = await mkdtemp(join(tmpdir(), 'xst-refresh-'))
  const store = new AuthStore(dir)
  await store.save(EXPIRED_TOKENS, { mock: false })
  const ctx = new Context()
  ctx.provide('tools', { register: () => () => {} })
  await ctx.plugin(XStudio, {
    mock: false,
    base_url: baseUrl,
    client_id: 'test-client',
    store_dir: dir,
  })
  return ctx
}

/** Newest error event written by the refresh path. */
async function lastRefreshEvent(ctx: Context): Promise<{ code?: string; summary: string } | undefined> {
  const studio = ctx.get('xStudio') as unknown as {
    activity: (query: { kind: 'error'; limit: number }) => Promise<{ items: { query?: string; error?: { code: string }; summary: string }[] }>
  }
  const page = await studio.activity({ kind: 'error', limit: 5 })
  const matching = page.items.filter(item => item.query === 'oauth/refresh')
  const newest = matching[0]
  if (newest === undefined) return undefined
  return { code: newest.error?.code, summary: newest.summary }
}

describe('refresh failure classification (M15)', () => {
  before(startStub)
  after(async () => {
    await new Promise<void>(resolve => stub.close(() => resolve()))
    if (dir !== '') await rm(dir, { recursive: true, force: true })
  })

  it('keeps the grant and stays retryable after a 5xx', async () => {
    mode = 'server-error'
    tokenCalls = 0
    const ctx = await boot()
    try {
      const studio = ctx.get('xStudio') as unknown as { state: () => Promise<{ status: string }> }
      const state = await studio.state()
      assert.equal(state.status, 'expired', 'a stale token with a failed refresh is not connected')
      assert.equal(tokenCalls, 1, 'the refresh was attempted')

      const event = await lastRefreshEvent(ctx)
      assert.ok(event !== undefined, 'the failure is visible to the panel')
      assert.equal(event.code, 'XST_X_API_ERROR', 'a 5xx is an X error, not a revocation')
      assert.match(event.summary, /kept/i, 'the summary says the grant was kept')

      // The fix under test: the grant was not marked dead, so a later success revives it.
      mode = 'ok'
      const recovered = await studio.state()
      assert.equal(recovered.status, 'connected', 'a retry after the outage reconnects without user action')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports revocation only for invalid_grant, and latches it', async () => {
    mode = 'invalid-grant'
    tokenCalls = 0
    const ctx = await boot()
    try {
      const studio = ctx.get('xStudio') as unknown as { state: () => Promise<{ status: string }> }
      const state = await studio.state()
      assert.equal(state.status, 'expired')

      const event = await lastRefreshEvent(ctx)
      assert.ok(event !== undefined)
      assert.equal(event.code, 'XST_TOKEN_REVOKED', 'invalid_grant is a revocation')
      assert.match(event.summary, /reconnect/i)

      // Even after X would answer again, the rejected grant is not retried silently.
      mode = 'ok'
      const stillExpired = await studio.state()
      assert.equal(stillExpired.status, 'expired', 'the rejection latches until the user reconnects')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
