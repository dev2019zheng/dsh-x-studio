/**
 * Check the built client bundle without a browser.
 *
 * The bundle is loaded exactly the way the module table loads it — through
 * `window.__ModuleLoader__.load` — and its factory runs against a fake `require`
 * that answers the three externals with stubs. Then `apply()` runs against a fake
 * client Context that records slot registrations, so the three seats and their
 * identities are asserted here rather than by eye in a browser.
 *
 * What this cannot prove: React rendering, theme tokens, or that DSH's own
 * sidebar and settings pages place the seats where expected. Those need the
 * browser (`docs/ui-notes.md`).
 * @module dsh-x-studio/test/client-smoke
 */

import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import vm from 'node:vm'

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')

/** A stub that answers every property read and call. */
function stubModule() {
  const target = function stub() {}
  return new Proxy(target, {
    get: (_target, key) => {
      if (key === '__esModule') return true
      if (key === Symbol.toPrimitive || key === 'then') return undefined
      return stub
    },
    apply: () => stub,
    construct: () => stub,
  })
}

const table = new Map([
  ['react', stubModule()],
  ['react/jsx-runtime', stubModule()],
  ['@deepseek-ai/dsh-client-ui-primitives', stubModule()],
])

let registration
const sandbox = {
  window: {
    __ModuleLoader__: {
      load: (value) => {
        registration = value
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  queueMicrotask,
}
vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })

assert.ok(registration, 'the bundle registered with the module loader')
assert.equal(registration.id, 'dsh-x-studio', 'registration id is the package name')
assert.equal(typeof registration.factory, 'function', 'the factory is callable')

const face = registration.factory((specifier) => {
  const found = table.get(specifier)
  assert.ok(found, `unexpected external require: ${specifier}`)
  return found
})

assert.equal(typeof face.apply, 'function', 'the module face exports apply')
assert.deepEqual([...face.inject].sort(), ['configForms', 'locale', 'slots'], 'declared services')

/** Registrations collected from the fake registry. */
const registered = []
/** Effects collected from the fake Context. */
const effects = []

/** The Host namespace the panel expects, answering the two calls `start()` makes. */
const xStudio = {
  state: async () => ({ status: 'disconnected', reason: 'never', mock: true }),
  feedList: async () => ({ items: [], next_cursor: null, total: 0, cost_total_usd: 0 }),
  account: async () => null,
  connect: async () => ({ status: 'pending', authorize_url: 'https://x.test/i/oauth2/authorize', redirect_uri: 'http://127.0.0.1:56131/callback', expires_at: new Date().toISOString() }),
  disconnect: async () => ({ status: 'disconnected', reason: 'user', mock: true }),
  feedRefresh: async () => ({ items: [], next_cursor: null, total: 0, cost_total_usd: 0 }),
  postCreate: async () => {
    throw new Error('the panel does not post')
  },
}

let mounted = false
const fakeCtx = {
  plugin: run => run(fakeCtx),
  remote: {
    async $mount({ descriptors }) {
      assert.deepEqual(Array.from(descriptors, d => d.method).sort(), Object.keys(xStudio).sort())
      for (const d of descriptors) {
        assert.equal(d.namespace, 'xStudio')
        assert.deepEqual(Array.from(d.parameters, p => p.wire), d.method === 'state' ? [] : ['request'])
      }
      mounted = true
    },
    get xStudio() {
      assert.ok(mounted, 'namespace must be mounted before injection')
      return Object.fromEntries(Object.entries(xStudio).map(([name, fn]) => [name, async (...args) => {
        assert.equal(args.length, name === 'state' ? 0 : 1)
        return { ok: true, value: await fn(...args) }
      }]))
    },
  },
  effect(fn, label) {
    effects.push(label)
    const disposer = fn()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  locale: {
    bind: (ns) => (key) => `${ns}:${key}`,
    register: () => () => {},
  },
  slots: {
    inject: (_name, contribution) => contribution(),
    register: (options, component) => {
      registered.push({ options, component })
      return () => {}
    },
  },
  configForms: {
    whileServed: (_names, register) => register(new Set(['x-studio'])),
    get: () => ({ getSnapshot: () => ({ status: 'unavailable', writable: false }), subscribe: () => () => {} }),
  },
  inject: (_names, run) => {
    run(fakeCtx)
  },
}

face.apply(fakeCtx)
// `start()` is async in spirit; give its first reads a turn to settle.
await new Promise((resolve) => setTimeout(resolve, 10))

const byName = new Map(registered.map((entry) => [entry.options.name, entry]))
assert.equal(registered.length, 3, `expected three seats, got ${registered.map((e) => e.options.name).join(', ')}`)

const panel = byName.get('main')
assert.ok(panel, 'the Bread panel occupies main')
assert.equal(panel.options.key, 'x-studio', 'the panel key is stable and unique')
assert.equal(panel.options.locale, 'xStudio', 'the panel speaks this namespace')

const controller = panel.options.inject().hooks.panel
const snapshot = controller.getSnapshot()
assert.equal(snapshot.connection?.status, 'disconnected')
assert.equal(snapshot.phase, 'ready')
assert.equal(snapshot.items.length, 0)
controller.dispose()

const row = byName.get('sidebar.panellist')
assert.ok(row, 'the sidebar row is registered')
assert.equal(row.options.id, panel.options.key, 'the row id is the panel key, so the router can open it')
assert.equal(typeof row.component, 'function', 'the row renders an icon component')

const section = byName.get('settings.section')
assert.ok(section, 'the settings card is registered')
assert.equal(section.options.id, 'x-studio', 'the card has its own id')
assert.equal(typeof section.component, 'function', 'the card renders a component')
assert.ok(typeof section.options.label === 'function', 'the card carries a translated label')

for (const entry of registered) {
  assert.equal(typeof entry.component, 'function', `${entry.options.name}: component is a function`)
  // `main` is keyed and needs no label; the row and the settings card do.
  if (entry.options.name !== 'main') {
    assert.equal(typeof entry.options.label, 'function', `${entry.options.name}: label is a translate thunk`)
  }
}

process.stdout.write(`client smoke: ${registered.length} seats (${[...byName.keys()].join(', ')}) — ok\n`)
