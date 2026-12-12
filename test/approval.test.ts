/**
 * The write gates: access control and approval.
 *
 * Two review findings live here. H1: the Remote post path called `post()` with
 * no tool identity, so `askApproval` returned `skipped` and every panel write
 * went out unapproved even with `post_approval` on. H2: `assertAccess` treated a
 * missing access service as permission. Both now fail closed, and each test
 * below fails if either regresses.
 * @module dsh-x-studio/test/approval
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


interface MockServer {
  url: string
  setScenario: (scenario: string) => void
  snapshot: () => { counts: { created_posts: number } }
  close: () => Promise<void>
}

interface Studio {
  post(text: object, exec?: object): Promise<{ approval: string; tweet: { id: string } }>
  state(): Promise<unknown>
  activity(query: object): Promise<unknown>
  feedListRemote(query: object): Promise<unknown>
  postCreateRemote(request: object): Promise<{ approval: string }>
  connect(): Promise<unknown>
  disconnect(keepEvents?: boolean): Promise<unknown>
  status(): Promise<{ usage: { post_reads: number; user_reads: number }; events: { count: number } }>
}

const mock = (await startMockServer({ port: 0, host: '127.0.0.1' })) as unknown as MockServer
let dir = ''
let ctx: Context
let studio: Studio

/** Boot one Host instance against the Mock X server with a stored grant. */
async function boot(options: { approvalEnabled?: boolean; client_secret_env?: string } = {}): Promise<void> {
  dir = await mkdtemp(join(tmpdir(), 'xst-gate-'))
  const auth = new AuthStore(dir)
  await auth.save(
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
  const fiber = ctx.plugin(XStudio, {
    mock: true,
    mock_base_url: mock.url,
    client_id: 'test-client',
    store_dir: dir,
    post_approval: options.approvalEnabled !== false,
    ...(options.client_secret_env === undefined ? {} : { client_secret_env: options.client_secret_env }),
  })
  await (fiber as unknown as Promise<void>)
  await new Promise(resolve => setTimeout(resolve, 20))
  studio = ctx.get('xStudio') as Studio
}

/** Tear one instance down. */
async function shutdown(): Promise<void> {
  await ctx.fiber.dispose()
  await rm(dir, { recursive: true, force: true })
}

/** A tool identity shaped like the one `ctx.tools` hands to `execute`. */
function exec(callId = 'call-1'): { agent: object; callId: string; signal: AbortSignal } {
  return { agent: { id: 'agent' }, callId, signal: new AbortController().signal }
}

/**
 * Read the contract code off a thrown value.
 *
 * A Remote method hands the client a transport envelope, not the class
 * instance, so the code is read off the wire shape instead of `instanceof`.
 */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  assert.equal(typeof code, 'string', `expected a contract code, got ${String(error)}`)
  return code as string
}

after(async () => {
  await mock.close()
})

describe('access control (H2)', () => {
  let allow = true
  before(async () => {
    await boot()
  })
  after(shutdown)

  it('refuses a Remote write when the service is absent', async () => {
    const created = mock.snapshot().counts.created_posts
    await assert.rejects(
      () => studio.postCreateRemote({ text: 'should not be sent', confirmed: true }),
      (error: unknown) => codeOf(error) === 'XST_ACCESS_DENIED',
    )
    assert.equal(mock.snapshot().counts.created_posts, created, 'nothing may reach X')
  })

  it('lets a Remote write through when the service allows global access', async () => {
    ctx.provide('remoteAccess', { allows: () => allow })
    const result = await studio.postCreateRemote({ text: 'panel confirmed', confirmed: true })
    assert.equal(result.approval, 'panel-confirmed')
  })

  it('refuses when the service denies', async () => {
    allow = false
    try {
      await assert.rejects(
        () => studio.postCreateRemote({ text: 'denied', confirmed: true }),
        (error: unknown) => codeOf(error) === 'XST_ACCESS_DENIED',
      )
    } finally {
      allow = true
    }
  })
})

describe('approval gate (H1)', () => {
  let outcome = 'rejected'

  before(async () => {
    await boot()
  })
  after(shutdown)

  it('refuses a panel write that carries no confirmation', async () => {
    ctx.provide('remoteAccess', { allows: () => true })
    const created = mock.snapshot().counts.created_posts
    await assert.rejects(
      () => studio.postCreateRemote({ text: 'unconfirmed panel post' }),
      (error: unknown) => codeOf(error) === 'XST_APPROVAL_REQUIRED',
    )
    assert.equal(mock.snapshot().counts.created_posts, created, 'an unapproved write sends nothing')
  })

  it('refuses a tool write when no approval surface can answer', async () => {
    const created = mock.snapshot().counts.created_posts
    await assert.rejects(
      () => studio.post({ text: 'no surface' }, exec('call-2')),
      (error: unknown) => codeOf(error) === 'XST_APPROVAL_REQUIRED',
    )
    assert.equal(mock.snapshot().counts.created_posts, created, 'a missing surface is not permission')
  })

  it('refuses when the approval surface rejects', async () => {
    ctx.provide('approval', { request: () => Promise.resolve(outcome) })
    const created = mock.snapshot().counts.created_posts
    await assert.rejects(
      () => studio.post({ text: 'rejected by human' }, exec('call-3')),
      (error: unknown) => codeOf(error) === 'XST_APPROVAL_REJECTED',
    )
    assert.equal(mock.snapshot().counts.created_posts, created)
  })

  it('sends when the approval surface answers allowed-once', async () => {
    outcome = 'allowed-once'
    const result = await studio.post({ text: 'approved by human' }, exec('call-4'))
    assert.equal(result.approval, 'allowed-once')
    assert.ok(result.tweet.id.length > 0)
  })
})

describe('secret exposure (H5)', () => {
  const SECRET = 'sup3r-secret-client-key'

  before(async () => {
    process.env.DSH_X_STUDIO_CLIENT_SECRET = SECRET
    await boot({ client_secret_env: 'DSH_X_STUDIO_CLIENT_SECRET' })
  })
  after(async () => {
    delete process.env.DSH_X_STUDIO_CLIENT_SECRET
    await shutdown()
  })

  it('keeps the resolved secret out of every Remote payload', async () => {
    assert.equal(process.env.DSH_X_STUDIO_CLIENT_SECRET, SECRET, 'the environment still holds it')
    const payloads = [
      await studio.state(),
      await studio.status(),
      await studio.feedListRemote({ kind: 'post', limit: 5 }),
      await studio.activity({ limit: 5 }),
    ]
    for (const payload of payloads) {
      assert.ok(!JSON.stringify(payload).includes(SECRET), 'a Remote payload carried the client secret')
    }
    // Resolution itself (env → config.client_secret) is asserted in test/config.test.ts.
  })
})

describe('approval gate can be turned off', () => {
  before(async () => {
    await boot({ approvalEnabled: false })
  })
  after(shutdown)

  it('reports disabled and writes without asking', async () => {
    ctx.provide('remoteAccess', { allows: () => true })
    const result = await studio.postCreateRemote({ text: 'gate off' })
    assert.equal(result.approval, 'disabled')
  })
})
