/**
 * Round-2 Host regression checks: the gates and paths that round 1 either could
 * not reach or that were added by the round-1 fixes.
 *
 *   H1  approval matrix — askable × confirmed
 *   H2  Remote write access gate (remoteAccess service present/false/absent)
 *   H4  OAuth callback negatives (state mismatch, bare callback) then a valid grant
 *   H5  client_secret_env is sent as `Authorization: Basic`, never in the body
 *   M1  expired access token refreshes, rotation keeps the refresh token
 *   M2  disconnect(keep_events) keeps the log and re-connect works
 *   M3  monthly Post-read cap refuses reads, override_monthly_cap lifts it
 *   M4  store files are 0600
 *
 * This script never talks to api.x.com: everything goes to
 * `test/mock-x-server.mjs` (H5 through a local forwarding proxy that captures
 * the token request headers). It imports `lib/index.js` exactly as the Loader
 * does, so run `npm run build` first.
 *
 * Usage:
 *   npm run build && node test/e2e/run-round2.mjs [--json <path>] [--verbose]
 *
 * Exit code 0 only when every case passes.
 * @module dsh-x-studio/test/e2e/run-round2
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, symbols } from '@deepseek-ai/cordis'
import { startMockServer } from '../mock-x-server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const argv = process.argv.slice(2)
const JSON_OUT = argValue('--json') ?? join(ROOT, 'docs/verify/e2e-host-round2.json')
const VERBOSE = argv.includes('--verbose')

function argValue(name) {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

async function freePort() {
  const server = createServer()
  await new Promise((ok, bad) => {
    server.once('error', bad)
    server.listen(0, '127.0.0.1', ok)
  })
  const { port } = server.address()
  await new Promise(ok => server.close(ok))
  return port
}

async function waitFor(label, predicate, { timeoutMs = 8000, stepMs = 100 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(ok => setTimeout(ok, stepMs))
  }
}

const results = []
let failures = 0
const lines = []
function log(line) {
  lines.push(line)
  console.log(line)
}

async function run(id, title, fn) {
  const t0 = Date.now()
  try {
    const detail = (await fn()) ?? {}
    results.push({ id, title, ok: true, ms: Date.now() - t0, detail })
    log(`PASS ${id} ${title}${detail.note === undefined ? '' : ` — ${detail.note}`}`)
    return true
  } catch (error) {
    failures += 1
    results.push({
      id,
      title,
      ok: false,
      failure: `F${failures}`,
      ms: Date.now() - t0,
      error: {
        message: error.message,
        code: error.code,
        stack: String(error.stack ?? '').split('\n').slice(0, 4).join('\n'),
      },
    })
    log(`FAIL ${id} ${title} → F${failures}: ${error.message}`)
    return false
  }
}

/** Boot the Mock X server, a Cordis app and the plugin from lib/index.js. */
async function boot(options = {}) {
  const mock = await startMockServer({ port: 0, scenario: 'ok' })
  const storeDir = await mkdtemp(join(tmpdir(), 'xst-r2-'))
  const callbackPort = await freePort()
  const app = new Context()
  const tools = []
  const approvals = []
  const access = { allowed: options.allowsRemoteWrites ?? true }

  app.provide('tools')
  app.tools = {
    register(definition) {
      tools.push(definition)
      return () => undefined
    },
  }
  app.provide('approval')
  app.approval = {
    async request(request) {
      approvals.push(request)
      return approvalOutcome
    },
  }
  if (options.remoteAccess !== false) {
    app.provide('remoteAccess')
    app.remoteAccess = { allows: () => access.allowed }
  }

  const { default: XStudio } = await import(join(ROOT, 'lib/index.js'))
  const config = {
    mock: true,
    mock_base_url: options.mockBaseUrl ?? mock.url,
    client_id: 'mock-client-id',
    callback_port: callbackPort,
    store_dir: storeDir,
    post_approval: true,
    cost_confirm: true,
    ...options.config,
  }
  const service = new XStudio(app, config)
  await service[symbols.init]?.()
  await waitFor('nine tools', () => tools.length === 9)
  return { mock, storeDir, callbackPort, app, service, tools, approvals, access }
}

/** Complete the OAuth round trip over loopback; returns the connected state. */
async function connectRoundTrip(bag) {
  const pending = await bag.service.connect(60)
  assert.equal(pending.status, 'pending', `connect: ${JSON.stringify(pending)}`)
  const authorize = await fetch(pending.authorize_url, { redirect: 'manual' })
  const location = authorize.headers.get('location')
  assert.ok(location, `authorize ${authorize.status} has no Location`)
  const callback = await fetch(location)
  assert.equal(callback.status, 200, await callback.text())
  return waitFor('connected state', async () => {
    const state = await bag.service.state()
    return state.status === 'connected' ? state : undefined
  })
}

function tool(bag, name) {
  const found = bag.tools.find(item => item.name === name)
  assert.ok(found, `tool ${name} missing`)
  return found
}

function exec(index) {
  return { agent: { id: 'agent-r2' }, callId: `call-r2-${index}`, signal: new AbortController().signal }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

let approvalOutcome = 'allowed-once'

/**
 * A forwarding proxy in front of the Mock server that records the
 * `Authorization` header of the token request. Only used by H5.
 */
async function startCaptureProxy(target) {
  const captured = []
  const server = createHttpServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.url?.startsWith('/2/oauth2/token')) {
      captured.push({ url: req.url, authorization: req.headers.authorization ?? null, body: body.toString('utf8') })
    }
    const response = await fetch(`${target}${req.url}`, {
      method: req.method,
      headers: Object.fromEntries(Object.entries(req.headers).filter(([key]) => key !== 'host' && key !== 'content-length')),
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    })
    const payload = Buffer.from(await response.arrayBuffer())
    const headers = Object.fromEntries(response.headers)
    res.writeHead(response.status, headers)
    res.end(payload)
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    captured,
    close: () => new Promise(ok => server.close(ok)),
  }
}

const main = async () => {
  const startedAt = new Date()
  log(`# x-studio host regression round 2 — ${startedAt.toISOString()}`)
  log(`# node ${process.version}, root ${ROOT}`)

  // ---------------------------------------------------------------- H1 + H2
  const bag = await boot()
  const oauthBag = await boot()
  log(`# mock ${bag.mock.url}, store ${bag.storeDir}`)
  // H1/H2 post through the gates, which need a grant first.
  await connectRoundTrip(bag)

  await run('H1a', 'askable approval + denied ⇒ XST_APPROVAL_REJECTED and no post', async () => {
    approvalOutcome = 'denied'
    try {
      const before = bag.mock.snapshot().counts.created_posts
      await assert.rejects(
        () => tool(bag, 'xst_post').execute({ text: 'H1a denied' }, exec(1)),
        error => error.code === 'XST_APPROVAL_REJECTED',
      )
      assert.equal(bag.mock.snapshot().counts.created_posts, before)
      assert.equal(bag.approvals.at(-1).toolName, 'xst_post')
      return { note: 'no post reached X' }
    } finally {
      approvalOutcome = 'allowed-once'
    }
  })

  await run('H1b', 'askable approval + allowed-once ⇒ post is created', async () => {
    const before = bag.mock.snapshot().counts.created_posts
    const result = await tool(bag, 'xst_post').execute({ text: 'H1b allowed' }, exec(2))
    assert.equal(bag.mock.snapshot().counts.created_posts, before + 1)
    assert.ok(result.tweet?.id, JSON.stringify(result))
    assert.equal(result.cost_usd, 0.015)
    return { note: `id ${result.tweet.id}` }
  })

  await run('H1c', 'non-askable (no agent) + no confirmation ⇒ XST_APPROVAL_REQUIRED, nothing sent', async () => {
    const before = bag.mock.snapshot().counts.created_posts
    await assert.rejects(
      () => tool(bag, 'xst_post').execute({ text: 'H1c unconfirmed' }, { callId: 'call-r2-3', signal: new AbortController().signal }),
      error => error.code === 'XST_APPROVAL_REQUIRED' && /human must approve/i.test(error.message),
    )
    assert.equal(bag.mock.snapshot().counts.created_posts, before)
    const events = await readJson(join(bag.storeDir, 'events.json'))
    assert.equal(events.items[0].kind, 'error')
    assert.equal(events.items[0].error.code, 'XST_APPROVAL_REQUIRED')
    return { note: 'error event logged' }
  })

  await run('H2a', 'remote postCreate without a confirmation ⇒ XST_APPROVAL_REQUIRED', async () => {
    const before = bag.mock.snapshot().counts.created_posts
    await assert.rejects(
      () => bag.service.postCreateRemote({ text: 'H2a remote unconfirmed' }),
      error => error.code === 'XST_APPROVAL_REQUIRED',
    )
    assert.equal(bag.mock.snapshot().counts.created_posts, before)
    return { note: 'refused before the network' }
  })

  await run('H2b', 'remote postCreate with confirmed ⇒ posted (panel path)', async () => {
    const before = bag.mock.snapshot().counts.created_posts
    const result = await bag.service.postCreateRemote({ text: 'H2b panel confirmed', confirmed: true })
    assert.equal(bag.mock.snapshot().counts.created_posts, before + 1)
    assert.ok(result.tweet?.id)
    return { note: `id ${result.tweet.id}` }
  })

  await run('H2c', 'remoteAccess.allows=false ⇒ XST_ACCESS_DENIED, nothing sent', async () => {
    bag.access.allowed = false
    try {
      const before = bag.mock.snapshot().counts.created_posts
      await assert.rejects(
        () => bag.service.postCreateRemote({ text: 'H2c denied', confirmed: true }),
        error => error.code === 'XST_ACCESS_DENIED',
      )
      assert.equal(bag.mock.snapshot().counts.created_posts, before)
      return { note: 'denied by allows()' }
    } finally {
      bag.access.allowed = true
    }
  })

  const noAccess = await boot({ remoteAccess: false })
  await run('H2d', 'no remoteAccess service ⇒ XST_ACCESS_DENIED (no_access_service), nothing sent', async () => {
    await connectRoundTrip(noAccess)
    const before = noAccess.mock.snapshot().counts.created_posts
    await assert.rejects(
      () => noAccess.service.postCreateRemote({ text: 'H2d no service', confirmed: true }),
      error => error.code === 'XST_ACCESS_DENIED' && /does not expose remote access/i.test(error.message),
    )
    assert.equal(noAccess.mock.snapshot().counts.created_posts, before)
    return { note: 'fail-closed without the service' }
  })

  // ------------------------------------------------------------------- H4
  await run('H4a', 'callback with a wrong state ⇒ 400 and the grant is not stored', async () => {
    const pending = await oauthBag.service.connect(60)
    assert.equal(pending.status, 'pending')
    const url = new URL(pending.authorize_url)
    const state = url.searchParams.get('state')
    assert.ok(state)
    const response = await fetch(
      `http://127.0.0.1:${oauthBag.callbackPort}/callback?code=mock-code&state=${encodeURIComponent(state)}-tampered`,
    )
    assert.equal(response.status, 400)
    const body = await response.text()
    await new Promise(ok => setTimeout(ok, 300))
    const after = await oauthBag.service.state()
    assert.notEqual(after.status, 'connected', `state became ${after.status}`)
    await assert.rejects(() => readJson(join(oauthBag.storeDir, 'auth.json')), error => error.code === 'ENOENT')
    return { note: body.trim().slice(0, 60) }
  })

  await run('H4b', 'bare callback (no code, no error) ⇒ 400 and no settlement', async () => {
    const response = await fetch(`http://127.0.0.1:${oauthBag.callbackPort}/callback`)
    assert.equal(response.status, 400)
    const after = await oauthBag.service.state()
    assert.notEqual(after.status, 'connected')
    return { note: (await response.text()).trim().slice(0, 60) }
  })

  await run('H4c', 'a valid round trip still completes after the negatives', async () => {
    const state = await connectRoundTrip(oauthBag)
    assert.ok(state.token?.has_refresh_token === true)
    return { note: `connected as @${state.account?.username ?? '?'}` }
  })

  // ------------------------------------------------------------------- M4
  await run('M4', 'auth.json is 0600; non-secret state stays 0644; the directory is 0700', async () => {
    const modes = {}
    for (const name of ['auth.json', 'events.json', 'usage.json']) {
      modes[name] = (await stat(join(bag.storeDir, name))).mode.toString(8)
    }
    modes.dir = (await stat(bag.storeDir)).mode.toString(8)
    assert.equal(modes['auth.json'], '100600', 'the credential file is owner-only')
    assert.equal(modes['events.json'], '100644', 'the activity log is not secret')
    assert.equal(modes['usage.json'], '100644')
    assert.equal(modes.dir, '40700')
    return { note: JSON.stringify(modes) }
  })

  // ------------------------------------------------------------------- M1
  await run('M1', 'an expired access token refreshes without losing the refresh token', async () => {
    const authPath = join(bag.storeDir, 'auth.json')
    const auth = await readJson(authPath)
    const oldAccess = auth.access_token
    const oldRefresh = auth.refresh_token
    assert.ok(oldAccess && oldRefresh)
    await writeFile(authPath, JSON.stringify({ ...auth, expires_at: Date.now() - 60_000 }, null, 2))
    await chmod(authPath, 0o600)
    const requestsBefore = bag.mock.snapshot().counts.requests
    const me = await bag.service.me(true)
    assert.equal(me.account.username, 'mockdev')
    const rotated = await readJson(authPath)
    assert.ok(rotated.access_token, 'a usable access token must be stored')
    assert.ok(rotated.refresh_token, 'refresh token must survive the refresh')
    if (bag.mock.snapshot().rotate_refresh) assert.notEqual(rotated.refresh_token, oldRefresh)
    else assert.equal(rotated.refresh_token, oldRefresh)
    assert.ok(rotated.expires_at > Date.now(), 'the new grant must not be expired')
    assert.ok(bag.mock.snapshot().counts.requests > requestsBefore)
    const events = await readJson(join(bag.storeDir, 'events.json'))
    const refreshEvent = events.items.find(item => item.query === 'oauth/refresh')
    assert.ok(refreshEvent, 'the refresh is recorded as its own event')
    assert.equal(refreshEvent.cost_estimate?.usd ?? 0, 0, 'refreshing is free')
    return { note: `refresh event seq ${refreshEvent.seq}, rotated=${bag.mock.snapshot().rotate_refresh}` }
  })

  // ------------------------------------------------------------------- M2
  await run('M2', 'disconnect(keep_events) keeps the log, then reconnect works', async () => {
    const eventsBefore = (await readJson(join(bag.storeDir, 'events.json'))).items.length
    assert.ok(eventsBefore > 0)
    const after = await bag.service.disconnectRemote({ keep_events: true })
    assert.equal(after.status, 'disconnected')
    const eventsAfter = await readJson(join(bag.storeDir, 'events.json'))
    assert.ok(eventsAfter.items.length >= eventsBefore, 'events must be kept')
    await connectRoundTrip(bag)
    const state = await bag.service.state()
    assert.equal(state.status, 'connected')
    return { note: `${eventsBefore} → ${eventsAfter.items.length} events` }
  })

  // ------------------------------------------------------------------- M3
  const capped = await boot({ config: { pricing: { monthly_post_read_cap: 3 } } })
  await run('M3a', 'monthly Post-read cap refuses a page that would cross it', async () => {
    await connectRoundTrip(capped)
    await assert.rejects(
      () => tool(capped, 'xst_search').execute({ query: 'mock-all', max_results: 10 }, exec(30)),
      error => error.code === 'XST_MONTHLY_CAP_REACHED',
    )
    return { note: 'XST_MONTHLY_CAP_REACHED' }
  })

  const overridden = await boot({ config: { pricing: { monthly_post_read_cap: 3 }, override_monthly_cap: true } })
  await run('M3b', 'override_monthly_cap=true lets the same read through', async () => {
    await connectRoundTrip(overridden)
    const result = await tool(overridden, 'xst_search').execute({ query: 'mock-all', max_results: 10 }, exec(31))
    assert.equal(result.tweets.length, 10)
    return { note: `${result.tweets.length} posts read past a cap of 3` }
  })

  // ------------------------------------------------------------------- H5
  const proxyTarget = await startMockServer({ port: 0, scenario: 'ok' })
  const proxy = await startCaptureProxy(proxyTarget.url)
  process.env.XST_E2E_CLIENT_SECRET = 'e2e-secret-value'
  const secretBag = await boot({
    mockBaseUrl: proxy.url,
    config: { client_secret_env: 'XST_E2E_CLIENT_SECRET' },
  })
  await run('H5', 'client_secret_env is sent as Basic auth on the token request, never in the body', async () => {
    await connectRoundTrip(secretBag)
    assert.equal(proxy.captured.length, 1, `token requests: ${proxy.captured.length}`)
    const [tokenRequest] = proxy.captured
    const expected = `Basic ${Buffer.from('mock-client-id:e2e-secret-value').toString('base64')}`
    assert.equal(tokenRequest.authorization, expected)
    assert.ok(!tokenRequest.body.includes('e2e-secret-value'), 'secret must not appear in the body')
    assert.ok(!tokenRequest.body.includes('client_secret'), 'no client_secret field in the body')
    return { note: tokenRequest.authorization.replace(/Basic .{6}.*/, 'Basic <redacted>') }
  })

  const summary = {
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
    node: process.version,
    root: ROOT,
    total: results.length,
    passed: results.filter(item => item.ok).length,
    failed: failures,
    cases: results,
  }
  log(`# ${summary.passed}/${summary.total} cases passed`)
  await writeFile(JSON_OUT, `${JSON.stringify(summary, null, 2)}\n`)
  log(`# report ${JSON_OUT}`)

  await proxy.close()
  await Promise.all([bag, oauthBag, noAccess, capped, overridden, secretBag, proxyTarget].map(item => item.mock?.close() ?? item.close()))
  process.exitCode = failures === 0 ? 0 : 1
}

await main()
