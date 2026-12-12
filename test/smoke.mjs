#!/usr/bin/env node
/**
 * Host smoke test: load the built bundle, boot the mock X server, and walk the
 * requests the plugin actually makes (fields, expansions, link surcharge).
 *
 * This is deliberately plain (no test runner, no TypeScript): it proves the
 * built `lib/index.js` loads in Node and that the mock answers the shapes the
 * client depends on, against a real HTTP socket.
 *
 * Usage: `npm run build && npm run smoke`
 */

import assert from 'node:assert/strict'
import { startMockServer } from './mock-x-server.mjs'

const TOKEN = 'mock-access'
const TWEET_FIELDS = 'created_at,public_metrics,entities,author_id'
const USER_FIELDS = 'username,name'

/** Print one passing step. */
function ok(label, detail = '') {
  console.log(`  ok  ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

/** GET/POST the mock with the plugin's auth and headers. */
async function call(base, path, init = {}) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      accept: 'application/json',
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init.headers ?? {}),
    },
  })
  const body = await response.json().catch(() => undefined)
  return { status: response.status, body }
}

const mock = await startMockServer({ port: 0, host: '127.0.0.1' })
console.log(`x-studio host smoke\n  mock ${mock.url}`)

try {
  // 1. The built bundle must import cleanly and expose the plugin surface.
  const bundle = await import('../lib/index.js')
  assert.equal(typeof bundle.default, 'function', 'default export is the plugin class')
  assert.equal(typeof bundle.Config, 'function', 'Config is an exported schema')
  assert.equal(typeof bundle.XStudio, 'function')
  assert.equal(typeof bundle.isXstError, 'function')
  assert.equal(typeof bundle.UserConfigError, 'undefined')
  ok('lib/index.js loads', 'default + Config + XStudio + isXstError')

  // 2. users/me is what `state` and `xst_me` read.
  const me = await call(mock.url, '/2/users/me?user.fields=' + encodeURIComponent(USER_FIELDS))
  assert.equal(me.status, 200)
  assert.equal(me.body.data.username, mock.fixtures.account.username)
  ok('GET /2/users/me', `@${me.body.data.username}`)

  // 3. Search must expand authors and carry timestamps — the panel needs both.
  const search = await call(
    mock.url,
    '/2/tweets/search/recent?query=mock&max_results=10' +
      `&tweet.fields=${encodeURIComponent(TWEET_FIELDS)}` +
      `&user.fields=${encodeURIComponent(USER_FIELDS)}&expansions=author_id`,
  )
  assert.equal(search.status, 200)
  const first = search.body.data?.[0]
  assert.ok(first?.id, 'a post comes back')
  assert.ok(first?.created_at, 'created_at is present')
  assert.ok(first?.author_id, 'author_id is present')
  assert.ok(search.body.includes?.users?.length > 0, 'includes.users is present')
  ok('GET /2/tweets/search/recent', `${search.body.data.length} posts, authors expanded`)

  // 4. Posting without a link costs the base price and returns no card.
  const plain = await call(mock.url, '/2/tweets', {
    method: 'POST',
    body: JSON.stringify({ text: `smoke: plain post ${Date.now()}` }),
  })
  assert.equal(plain.status, 201)
  assert.match(plain.body.data.id, /^1900000000/)
  assert.equal(plain.body.data.entities?.urls, undefined, 'no card means no link surcharge')
  ok('POST /2/tweets (no link)', plain.body.data.id)

  // 5. Posting with a link reports `entities.urls`: that is the surcharge gate.
  const linked = await call(mock.url, '/2/tweets', {
    method: 'POST',
    body: JSON.stringify({ text: 'smoke: link post https://example.test/article' }),
  })
  assert.equal(linked.status, 201)
  assert.ok((linked.body.data.entities?.urls?.length ?? 0) >= 1, 'the mock reports the card')
  ok('POST /2/tweets (link)', `$${'0.200'} gate, urls=${linked.body.data.entities.urls.length}`)

  // 6. Reading the new post back, in the single-object shape X uses.
  const fetched = await call(
    mock.url,
    `/2/tweets/${plain.body.data.id}?tweet.fields=${encodeURIComponent(TWEET_FIELDS)}&expansions=author_id`,
  )
  assert.equal(fetched.status, 200)
  assert.equal(fetched.body.data.id, plain.body.data.id)
  assert.ok(!Array.isArray(fetched.body.data), 'single tweet is an object, not a list')
  assert.ok(fetched.body.data.author_id, 'author_id is present on the single read')
  ok('GET /2/tweets/:id', 'single object + author_id')

  // 7. A bad token is a 401 with a www-authenticate challenge.
  const denied = await fetch(`${mock.url}/2/users/me`, { headers: { authorization: 'Bearer nope' } })
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get('www-authenticate') ?? '', /Bearer/)
  ok('GET /2/users/me (bad token)', '401 + www-authenticate')

  // 8. The mock reports its own counters, so the E2E stage can assert on state.
  const snapshot = await call(mock.url, '/__mock/state')
  assert.equal(snapshot.status, 200)
  assert.ok(snapshot.body.counts.created_posts >= 2)
  assert.equal(snapshot.body.scenario, 'ok')
  ok('GET /__mock/state', `created_posts=${snapshot.body.counts.created_posts}`)

  console.log('\nsmoke: PASS (8/8)')
} catch (error) {
  console.error('\nsmoke: FAIL', error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await mock.close()
}
