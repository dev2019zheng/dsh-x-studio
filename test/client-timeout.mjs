/**
 * Behavioural checks the bundled smoke test cannot reach: what the panel does
 * when the Host stays silent, and how many times `connect` may open a tab.
 *
 * The controller is compiled on the fly (esbuild) so these assertions run
 * against the same source the bundle ships, not a copy.
 */
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The bound the controller must honour, with a margin for timer jitter. */
const TIMEOUT_MS = 9_000
const GRACE_MS = 700

const opened = []

/** A Host that accepts the call and then says nothing, ever. */
const deadRemote = {
  state: () => new Promise(() => {}),
  feedList: () => new Promise(() => {}),
  feedRefresh: () => new Promise(() => {}),
  connect: async () => ({
    status: 'pending',
    authorize_url: 'https://x.example/authorize?state=stub',
    redirect_uri: 'http://127.0.0.1:56131/callback',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  }),
  disconnect: async () => ({ status: 'disconnected', reason: 'user', mock: false }),
  account: async () => ({}),
  postCreate: async () => ({}),
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @type {Array<[string, boolean, string]>} */
const results = []
const check = (name, ok, detail) => {
  results.push([name, ok, detail])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`)
}

async function loadController() {
  const dir = await mkdtemp(join(tmpdir(), 'xst-ctl-'))
  const out = join(dir, 'controller.mjs')
  await build({
    entryPoints: ['src/client/controller.ts'],
    outfile: out,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    logLevel: 'silent',
  })
  globalThis.window = {
    open: (url) => {
      opened.push(url)
      return { closed: false }
    },
    location: { href: 'https://dsh.example/' },
  }
  const mod = await import(`${pathToFileURL(out).href}?t=${Date.now()}`)
  return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

const { mod, cleanup } = await loadController()
try {
  // F2: a silent Host must become a retryable error, not an endless skeleton.
  const silent = mod.createPanelController()
  const seen = []
  silent.subscribe(() => seen.push(silent.getSnapshot()))
  silent.attach(deadRemote)
  silent.start()
  check('stays loading before the bound', silent.getSnapshot().host === 'present' && silent.getSnapshot().connection === null,
    `host=${silent.getSnapshot().host}`)
  await wait(TIMEOUT_MS + GRACE_MS)
  const stuck = silent.getSnapshot()
  check('feed read fails with a retryable shape', stuck.feedError?.code === 'XST_NETWORK' && stuck.feedError?.retryable === true,
    `feedError=${stuck.feedError?.code ?? 'none'}`)
  check('first load leaves the skeleton state', stuck.phase === 'ready', `phase=${stuck.phase}`)
  check('authorization read also stops waiting', stuck.connectionError?.code === 'XST_NETWORK',
    `connectionError=${stuck.connectionError?.code ?? 'none'}`)
  check('the panel never reports a connection it never saw', stuck.connection === null)
  check('a failed read clears busy', stuck.busy === null, `busy=${stuck.busy}`)
  silent.dispose()

  // F2b: no Host at all is reported instead of probed forever.
  const absent = mod.createPanelController()
  absent.start()
  await wait(4_000 + GRACE_MS)
  check('a missing Host is reported, not awaited', absent.getSnapshot().host === 'absent',
    `host=${absent.getSnapshot().host}`)
  absent.dispose()

  // B1: one automatic open per connect click, even while the grant stays pending.
  opened.length = 0
  const auth = mod.createPanelController()
  auth.attach(deadRemote)
  auth.actions.connect()
  await wait(300)
  check('connect opens the authorization page once', opened.length === 1, `opens=${opened.length}`)
  const pending = auth.getSnapshot().pendingAuth
  check('the panel keeps the URL for a manual retry', pending?.url === 'https://x.example/authorize?state=stub',
    `url=${pending?.url ?? 'none'}`)
  await wait(5_000)
  check('polling never opens another tab', opened.length === 1, `opens=${opened.length} after 5s of polling`)
  auth.dispose()

  // M14: the refresh button spends money, so the first press may only arm it.
  const calls = []
  const paying = {
    ...deadRemote,
    state: async () => ({ status: 'connected', mock: true, token: {}, account: { username: 'mock', user_id: '1' } }),
    feedList: async () => ({ items: [], next_cursor: null, total: 0, cost_total_usd: 0 }),
    feedRefresh: async (request) => {
      calls.push(request)
      return { items: [], next_cursor: null, total: 0, cost_total_usd: 0.02, pulled: { count: 20 } }
    },
  }
  const spend = mod.createPanelController()
  spend.attach(paying)
  spend.start()
  await wait(200)
  spend.actions.pull()
  await wait(200)
  check('the first pull click only arms the price', calls.length === 0 && spend.getSnapshot().armedPull === true,
    `calls=${calls.length} armed=${spend.getSnapshot().armedPull}`)
  check('the armed price is the 20-row owned read', Math.abs(spend.getSnapshot().pullCostUsd - 0.02) < 1e-9,
    `usd=${spend.getSnapshot().pullCostUsd}`)
  spend.actions.cancelPull()
  await wait(50)
  check('cancelling spends nothing', calls.length === 0 && spend.getSnapshot().armedPull === false)
  spend.actions.pull()
  spend.actions.confirmPull()
  await wait(300)
  check('the confirming click performs exactly one pull', calls.length === 1 && calls[0].pull === true,
    `calls=${JSON.stringify(calls)}`)
  spend.actions.pull()
  await wait(9_000)
  check('an ignored arm disarms itself', spend.getSnapshot().armedPull === false, `armed=${spend.getSnapshot().armedPull}`)
  spend.dispose()

  // Reopening the panel must reuse the seat's state, not restart from empty.
  const reopen = mod.createPanelController()
  reopen.attach(paying)
  reopen.start()
  await wait(250)
  const before = reopen.getSnapshot()
  const unsubscribe = reopen.subscribe(() => {})
  unsubscribe()
  const after = reopen.getSnapshot()
  check('a remounted panel keeps its rows', after === before && after.phase === 'ready',
    `same=${after === before} phase=${after.phase}`)
  reopen.dispose()
} finally {
  await cleanup()
}

const failed = results.filter(([, ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
