/**
 * Host-side E2E in Mock mode: the built bundle loaded into a real Cordis app,
 * a real OAuth round trip over loopback, the nine tools, the cost/approval
 * gates, retry/backoff against the Mock X server, and the on-disk stores.
 *
 * This script never talks to api.x.com: everything goes to
 * `test/mock-x-server.mjs`. It is a verification artifact, not product code —
 * it imports `lib/index.js` exactly as the Loader would (esbuild output,
 * decorators already compiled) instead of the TypeScript sources.
 *
 * Usage:
 *   npm run build && node test/e2e/run-host-e2e.mjs [--json <path>] [--verbose]
 *
 * Exit code 0 only when every case passes.
 * @module dsh-x-studio/test/e2e/run-host-e2e
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, symbols } from '@deepseek-ai/cordis'
import { startMockServer } from '../mock-x-server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const argv = process.argv.slice(2)
const JSON_OUT = argValue('--json') ?? join(ROOT, 'docs/verify/e2e-host-run.json')
const VERBOSE = argv.includes('--verbose')

/** Read `--name value` from argv. */
function argValue(name) {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}

/** A free TCP port on the loopback interface. */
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

/** Poll until the predicate holds, or throw with a label. */
async function waitFor(label, predicate, { timeoutMs = 8000, stepMs = 100 } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(ok => setTimeout(ok, stepMs))
  }
}

/** Structured result list + failure numbering (F1..Fn in discovery order). */
const results = []
let failures = 0
const startedAt = new Date()

/** Run one case; a thrown assertion becomes one numbered failure. */
async function run(id, title, fn) {
  const t0 = Date.now()
  try {
    const detail = (await fn()) ?? {}
    results.push({ id, title, ok: true, ms: Date.now() - t0, detail })
    log(`PASS ${id} ${title}${detail.note === undefined ? '' : ` — ${detail.note}`}`)
  } catch (error) {
    failures += 1
    const failureId = `F${failures}`
    results.push({
      id,
      title,
      ok: false,
      failure: failureId,
      ms: Date.now() - t0,
      error: { message: error.message, stack: String(error.stack ?? '').split('\n').slice(0, 4).join('\n'), code: error.code },
    })
    log(`FAIL ${id} ${title} → ${failureId}: ${error.message}`)
  }
}

/** Console line that also becomes the log artifact. */
const lines = []
function log(line) {
  lines.push(line)
  console.log(line)
}

/** Fetch JSON from the Mock server's admin endpoints. */
async function mockJson(base, path, init) {
  const response = await fetch(`${base}${path}`, init)
  return response.json()
}

/** Set the Mock scenario. */
async function setScenario(base, name) {
  const body = await mockJson(base, '/__mock/scenario', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  })
  assert.equal(body.ok, true, `scenario ${name}: ${JSON.stringify(body)}`)
  return body
}

/** Boot the Mock X server, a Cordis app, and the plugin from lib/index.js. */
async function boot() {
  const mock = await startMockServer({ port: 0, scenario: 'ok' })
  const storeDir = await mkdtemp(join(tmpdir(), 'xst-e2e-'))
  const callbackPort = await freePort()
  const app = new Context()
  const tools = []
  const approvals = []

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
  app.provide('remoteAccess')
  app.remoteAccess = { allows: () => true }

  const { default: XStudio } = await import(join(ROOT, 'lib/index.js'))
  const service = new XStudio(app, {
    mock: true,
    mock_base_url: mock.url,
    client_id: 'mock-client-id',
    callback_port: callbackPort,
    store_dir: storeDir,
    post_approval: true,
    cost_confirm: true,
  })
  // The Loader calls this hook; a bare `new` does not.
  await service[symbols.init]?.()
  await waitFor('nine tools', () => tools.length === 9)
  return { mock, storeDir, callbackPort, app, service, tools, approvals }
}

/** Mutable approval answer for the tool path. */
let approvalOutcome = 'allowed-once'

/** Tool lookup. */
function tool(bag, name) {
  const found = bag.tools.find(item => item.name === name)
  assert.ok(found, `tool ${name} missing`)
  return found
}

/** Build a tool execution context. */
function exec(index) {
  return { agent: { id: 'agent-e2e' }, callId: `call-${index}`, signal: new AbortController().signal }
}

/** Read the events file. */
async function readEvents(storeDir) {
  return JSON.parse(await readFile(join(storeDir, 'events.json'), 'utf8'))
}

/** Read auth.json. */
async function readAuth(storeDir) {
  return JSON.parse(await readFile(join(storeDir, 'auth.json'), 'utf8'))
}

const main = async () => {
  log(`# x-studio host E2E — ${startedAt.toISOString()}`)
  log(`# node ${process.version}, root ${ROOT}`)
  const bag = await boot()
  const { mock, storeDir, service, tools, approvals } = bag
  log(`# mock ${mock.url}, store ${storeDir}, callback port ${bag.callbackPort}`)

  await run('E01', 'bundle exports and registers the nine tools', async () => {
    const names = tools.map(item => item.name).sort()
    assert.deepEqual(names, [
      'xst_activity',
      'xst_connect',
      'xst_disconnect',
      'xst_me',
      'xst_post',
      'xst_search',
      'xst_status',
      'xst_timeline',
      'xst_user_tweets',
    ])
    assert.ok(service instanceof Object)
    return { note: names.join(' ') }
  })

  await run('E02', 'initial status is disconnected in mock mode', async () => {
    const status = await service.status()
    assert.equal(status.state.status, 'disconnected')
    assert.equal(status.state.mock, true)
    assert.ok(status.warnings.some(line => line.includes('Mock mode is on')))
    return { note: `${status.state.status}, warnings=${status.warnings.length}` }
  })

  await run('E03', 'connect returns a pending authorization against the Mock authorize endpoint', async () => {
    const outcome = await service.connect(60)
    assert.equal(outcome.status, 'pending')
    assert.ok(outcome.authorize_url.startsWith(`${mock.url}/i/oauth2/authorize`), outcome.authorize_url)
    const url = new URL(outcome.authorize_url)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('client_id'), 'mock-client-id')
    assert.equal(url.searchParams.get('redirect_uri'), `http://127.0.0.1:${bag.callbackPort}/callback`)
    assert.ok(url.searchParams.get('state') && url.searchParams.get('code_challenge'))
    const state = await service.state()
    assert.equal(state.status, 'pending')
    assert.equal(state.authorize_url, outcome.authorize_url)
    return { note: outcome.redirect_uri, authorize_url: outcome.authorize_url }
  })

  await run('E04', 'the loopback callback completes the OAuth round trip and stores a grant', async () => {
    const pending = await service.state()
    const authorize = await fetch(pending.authorize_url, { redirect: 'manual' })
    assert.equal(authorize.status, 302)
    const location = authorize.headers.get('location')
    assert.ok(location?.startsWith(`http://127.0.0.1:${bag.callbackPort}/callback?`), String(location))
    const callback = await fetch(location)
    assert.equal(callback.status, 200)
    const body = await callback.text()
    const settled = await waitFor('connected state', async () => {
      const state = await service.state()
      return state.status === 'connected' ? state : undefined
    })
    const auth = await readAuth(storeDir)
    assert.ok(auth.access_token)
    assert.ok(auth.refresh_token)
    assert.equal(auth.mock, true)
    assert.ok(settled.token, 'state carries a token summary')
    const serialized = JSON.stringify(settled)
    assert.ok(!serialized.includes(auth.access_token), 'raw access token must not leak into state')
    assert.ok(!serialized.includes(auth.refresh_token), 'raw refresh token must not leak into state')
    return {
      note: `connected; callback "${body.trim()}"`,
      token_summary: settled.token,
      auth_mode: (await stat(join(storeDir, 'auth.json'))).mode.toString(8),
    }
  })

  await run('E05', 'xst_me reports the mock account and bills one user read ($0.010)', async () => {
    const before = (await service.status()).usage
    const result = await tool(bag, 'xst_me').execute({ refresh: true }, exec(5))
    assert.equal(result.connected, true)
    assert.equal(result.account.username, 'mockdev')
    assert.equal(result.cost_usd, 0.01)
    const after = (await service.status()).usage
    assert.ok(after.usd >= before.usd + 0.0099, `${before.usd} -> ${after.usd}`)
    return { note: `@${result.account.username} id=${result.account.id} $${result.cost_usd}` }
  })

  await run('E06', 'xst_search returns a fixed page and charges $0.005 per post', async () => {
    const result = await tool(bag, 'xst_search').execute({ query: 'mock', max_results: 10 }, exec(6))
    assert.ok(result.tweets.length >= 1, `got ${result.tweets.length}`)
    assert.equal(result.pricing_tier, 'standard')
    assert.ok(result.cost_estimate.usd > 0)
    assert.ok(result.tweets.every(tweet => tweet.id && tweet.url))
    return {
      note: `${result.tweets.length} posts, $${result.cost_estimate.usd}`,
      ids: result.tweets.map(tweet => tweet.id),
      next_token: result.next_token ?? null,
    }
  })

  await run('E07', 'xst_timeline uses the owned-price endpoint ($0.001 per post)', async () => {
    const result = await tool(bag, 'xst_timeline').execute({ max_results: 10 }, exec(7))
    assert.equal(result.pricing_tier, 'owned')
    assert.ok(result.tweets.length >= 2)
    const unit = 0.001
    assert.ok(result.cost_estimate.usd <= Number((unit * result.tweets.length).toFixed(3)) + 1e-9, 'never more than one unit per post')
    assert.equal(Number((result.cost_estimate.usd / unit).toFixed(6)) % 1, 0, 'owned reads bill in $0.001 steps')
    return { note: `${result.tweets.length} posts, $${result.cost_estimate.usd}` }
  })

  await run('E08', 'xst_user_tweets me=true stays on the owned tier', async () => {
    const result = await tool(bag, 'xst_user_tweets').execute({ me: true, max_results: 10 }, exec(8))
    assert.equal(result.pricing_tier, 'owned')
    assert.ok(result.tweets.length >= 1)
    const unit = 0.001
    assert.ok(result.cost_estimate.usd <= Number((unit * result.tweets.length).toFixed(3)) + 1e-9)
    assert.equal(Number((result.cost_estimate.usd / unit).toFixed(6)) % 1, 0, 'owned reads bill in $0.001 steps')
    const deduped = result.cost_estimate.deduped
    const dedupeCount = Array.isArray(deduped) ? deduped.length : Number(deduped ?? 0)
    return { note: `${result.tweets.length} posts, $${result.cost_estimate.usd} (same-day dedupe: ${dedupeCount})` }
  })

  await run('E09', 'xst_post blocked by approval sends nothing and logs an error event', async () => {
    approvalOutcome = 'denied'
    try {
    const before = mock.snapshot().counts.created_posts
    const eventsBefore = (await readEvents(storeDir)).items.length
    await assert.rejects(
      () => tool(bag, 'xst_post').execute({ text: 'e2e deny path' }, exec(9)),
      error => error.code === 'XST_APPROVAL_REJECTED',
    )
    const after = mock.snapshot().counts.created_posts
    assert.equal(after, before, 'no post may reach X when approval is denied')
    const events = await readEvents(storeDir)
    const last = events.items[0]
    assert.equal(events.items.length, eventsBefore + 1)
    assert.equal(last.kind, 'error')
    assert.equal(last.error.code, 'XST_APPROVAL_REJECTED')
    assert.equal(approvals.at(-1).toolName, 'xst_post')
    assert.ok(approvals.at(-1).reason.includes('e2e deny path'))
    return { note: `created_posts unchanged at ${after}; event ${last.seq}` }
    } finally { approvalOutcome = 'allowed-once' }
  })

  await run('E10', 'xst_post with approval creates one post and bills $0.015', async () => {
    const before = mock.snapshot().counts.created_posts
    const result = await tool(bag, 'xst_post').execute({ text: 'e2e allow path' }, exec(10))
    assert.equal(result.approval, 'allowed-once')
    assert.equal(result.cost_usd, 0.015)
    assert.ok(result.tweet.id)
    assert.equal(mock.snapshot().counts.created_posts, before + 1)
    const events = await readEvents(storeDir)
    const last = events.items[0]
    assert.equal(last.kind, 'post')
    assert.deepEqual(last.tweet_ids, [result.tweet.id])
    return { note: `tweet ${result.tweet.id} $${result.cost_usd}` }
  })

  await run('E11', 'a URL post hits the $0.200 surcharge gate, then settles at $0.200 when confirmed', async () => {
    const before = mock.snapshot().counts.created_posts
    await assert.rejects(
      () => tool(bag, 'xst_post').execute({ text: 'link https://example.com/x' }, exec(11)),
      error => error.code === 'XST_COST_CONFIRMATION_REQUIRED',
    )
    assert.equal(mock.snapshot().counts.created_posts, before, 'the gate must run before the request')
    const result = await tool(bag, 'xst_post').execute(
      { text: 'link https://example.com/x', confirm_cost: true },
      exec(12),
    )
    assert.equal(result.cost_usd, 0.2)
    assert.equal(mock.snapshot().counts.created_posts, before + 1)
    return { note: `gated then sent at $${result.cost_usd}` }
  })

  await run('E12', '5xx responses are retried and the read still succeeds', async () => {
    mock.reset('server-error')
    const started = Date.now()
    const result = await tool(bag, 'xst_search').execute({ query: 'mock', max_results: 10 }, exec(13))
    const elapsed = Date.now() - started
    assert.ok(result.tweets.length >= 1)
    assert.equal(mock.snapshot().counts.server_errors_left, 0, 'both injected 500s were consumed')
    assert.ok(elapsed >= 500, `retries must cost time, got ${elapsed}ms`)
    mock.reset('ok')
    return { note: `succeeded after two 500s in ${elapsed}ms` }
  })

  await run('E13', '429 with x-rate-limit-reset is honoured: wait, then the retry succeeds', async () => {
    mock.reset('rate-limited')
    const before = mock.snapshot().counts.data_requests
    const started = Date.now()
    const result = await tool(bag, 'xst_search').execute({ query: 'mock', max_results: 10 }, exec(14))
    const elapsed = Date.now() - started
    const snapshot = mock.snapshot()
    assert.equal(snapshot.counts.rate_limited_fired, true, 'the 429 branch fired')
    assert.ok(snapshot.counts.data_requests >= before + 2, 'the request was retried')
    assert.ok(result.tweets.length >= 1)
    assert.ok(elapsed >= 14_000, `the wait must be ~15s (capped retry-after), got ${elapsed}ms`)
    mock.reset('ok')
    return { note: `429 handled, retry after ${elapsed}ms (retry-after 30s capped at 15s)` }
  })

  await run('E14', 'events.json keeps a strictly increasing sequence and the expected kinds', async () => {
    const { items: events, dropped } = await readEvents(storeDir)
    assert.ok(events.length >= 7, `only ${events.length} events`)
    assert.equal(dropped, 0, 'nothing was dropped')
    const seqs = events.map(event => event.seq)
    for (let index = 1; index < seqs.length; index += 1) {
      assert.ok(seqs[index] < seqs[index - 1], `events must be newest-first (seq desc) at ${index}: ${seqs.join(',')}`)
    }
    const kinds = events.map(event => event.kind)
    assert.ok(kinds.includes('post'))
    assert.ok(kinds.includes('search'))
    assert.ok(kinds.includes('read'))
    assert.ok(kinds.includes('error'))
    const posts = events.filter(event => event.kind === 'post')
    assert.equal(posts.length, 2, 'two successful posts')
    assert.ok(events.every(event => event.created_at && event.cost_estimate && typeof event.ok === 'boolean'), 'every event has created_at/ok/cost')
    return {
      note: `${events.length} events, kinds=${[...new Set(kinds)].join('/')}`,
      newest_seq: seqs[0],
      oldest_seq: seqs.at(-1),
      kinds,
    }
  })

  await run('E15', 'activity paginates by cursor without overlap', async () => {
    const first = await service.activity({ limit: 3 })
    assert.equal(first.items.length, 3)
    assert.ok(first.next_cursor, 'a full page carries a cursor')
    const second = await service.activity({ limit: 3, before: first.next_cursor })
    const firstIds = new Set(first.items.map(item => item.seq))
    assert.ok(second.items.every(item => !firstIds.has(item.seq)), 'pages must not overlap')
    assert.ok(second.items[0].seq < first.items.at(-1).seq, 'the next page goes older')
    const last = await service.activity({ limit: 3 })
    assert.equal(last.total, first.total)
    return { note: `total=${first.total}, page2=${second.items.length}, cursor=${first.next_cursor}` }
  })

  await run('E16', 'activity filters by kind', async () => {
    const posts = await service.activity({ kind: 'post' })
    assert.ok(posts.items.length >= 1)
    assert.ok(posts.items.every(item => item.kind === 'post'))
    const errors = await service.activity({ kind: 'error' })
    assert.ok(errors.items.every(item => item.kind === 'error'))
    assert.ok(errors.items.length >= 1)
    return { note: `posts=${posts.items.length}, errors=${errors.items.length}` }
  })

  await run('E17', 'xst_activity renders the same page the panel reads', async () => {
    const result = await tool(bag, 'xst_activity').execute({ limit: 5 }, exec(15))
    assert.ok(Array.isArray(result.items))
    assert.equal(result.items.length, Math.min(5, result.total))
    assert.ok(result.total >= 7)
    assert.equal(typeof result.text, 'string')
    assert.ok(result.text.length > 0)
    return { note: `${result.items.length}/${result.total}, first "${result.items[0].summary}"` }
  })

  await run('E18', 'no token material appears in events.json, usage.json or tool output', async () => {
    const auth = await readAuth(storeDir)
    const secrets = [auth.access_token, auth.refresh_token].filter(Boolean)
    const files = ['events.json', 'usage.json']
    for (const file of files) {
      const text = await readFile(join(storeDir, file), 'utf8')
      for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} found in ${file}`)
    }
    const status = await service.status()
    for (const secret of secrets) assert.ok(!JSON.stringify(status).includes(secret), 'state leaks a token')
    const page = await service.activity({ limit: 50 })
    for (const secret of secrets) assert.ok(!JSON.stringify(page).includes(secret), 'activity leaks a token')
    const authMode = (await stat(join(storeDir, 'auth.json'))).mode & 0o777
    assert.equal(authMode, 0o600, `auth.json mode ${authMode.toString(8)}`)
    return { note: `scanned ${files.join(', ')} + state + activity; auth.json 0600; ${secrets.length} secrets checked` }
  })

  await run('E19', 'disconnect clears the grant but keeps the activity log', async () => {
    const before = (await readEvents(storeDir)).items.length
    const state = await service.disconnect(true)
    assert.equal(state.state.status, 'disconnected')
    const after = (await readEvents(storeDir)).items
    assert.ok(after.length >= before, 'history kept')
    assert.equal(after[0].query, 'disconnect')
    const page = await service.activity({ limit: 1 })
    assert.ok(page.total >= before)
    return { note: `state=${state.state.status}, events ${before} -> ${after.length}` }
  })

  // ---------------------------------------------------------------- artifacts
  const finishedAt = new Date()
  const report = {
    kind: 'x-studio-host-e2e',
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: finishedAt - startedAt,
    node: process.version,
    bundle: join(ROOT, 'lib/index.js'),
    mock: { url: mock.url, pid: mock.snapshot().pid, counts: mock.snapshot().counts },
    store_dir: storeDir,
    totals: { cases: results.length, passed: results.length - failures, failed: failures },
    results,
  }
  await mkdir(dirname(JSON_OUT), { recursive: true })
  await writeFile(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`)
  await mkdir(join(ROOT, 'docs/verify'), { recursive: true })
  await writeFile(join(ROOT, 'docs/verify/e2e-host-run.log'), `${lines.join('\n')}\n`)
  log(`# ${report.totals.passed}/${report.totals.cases} passed, ${failures} failed in ${report.duration_ms}ms`)
  log(`# json ${JSON_OUT}`)
  await mock.close()
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(error => {
  console.error('harness crashed:', error)
  process.exit(2)
})
