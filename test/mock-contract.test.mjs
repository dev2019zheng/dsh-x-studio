/**
 * dsh-x-studio / mock X API 契约测试（离线自断言）
 *
 * 运行：
 *   node --test test/mock-contract.test.mjs
 *   node test/mock-contract.test.mjs
 *
 * 只连 127.0.0.1 上由本文件启动的 mock 进程内服务器；不访问任何外部主机。
 * 断言口径对齐 docs/api-contract.md §2（工具）/§4（错误）/§5（成本）/§8（Mock）。
 */

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startMockServer } from './mock-x-server.mjs'

/** @type {Awaited<ReturnType<typeof startMockServer>>} */
let mock

const AUTH = { authorization: 'Bearer mock-access' }

before(async () => {
  mock = await startMockServer({ port: 0, scenario: 'ok', slowMs: 0 })
})

after(async () => {
  if (mock) await mock.close()
})

async function call(path, init = {}) {
  const res = await fetch(mock.url + path, init)
  const text = await res.text()
  let body = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  return { res, body, status: res.status, headers: res.headers }
}

function jsonInit(method, body, extra = {}) {
  return {
    method,
    headers: { 'content-type': 'application/json', ...AUTH, ...extra },
    body: JSON.stringify(body),
  }
}

async function reset(scenario) {
  return call('/__mock/reset', jsonInit('POST', scenario ? { scenario } : {}))
}

async function setScenario(scenario) {
  return call('/__mock/scenario', jsonInit('POST', { scenario }))
}

/* ───────────────────────────── 基础设施 ───────────────────────────── */

test('health: 服务存活，fixtures 版本与计数可断言', async () => {
  const { status, body, headers } = await call('/__health')
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.server, 'x-studio-mock-x')
  assert.match(body.fixtures_version, /^\d{4}-\d{2}-\d{2}/)
  assert.equal(body.fixtures.posts, 10)
  assert.equal(body.fixtures.users, 3)
  assert.equal(body.fixtures.timeline, 5)
  assert.equal(body.scenario, 'ok')
  assert.match(headers.get('x-request-id'), /^mock-\d+$/)
  assert.equal(headers.get('x-mock-scenario'), 'ok')
})

test('x-request-id: 单调递增，每个响应都有', async () => {
  const first = await call('/__health')
  const second = await call('/__health')
  const a = Number(first.headers.get('x-request-id').slice('mock-'.length))
  const b = Number(second.headers.get('x-request-id').slice('mock-'.length))
  assert.ok(Number.isInteger(a) && Number.isInteger(b))
  assert.ok(b > a, `expected increasing request ids, got ${a} then ${b}`)
})

/* ───────────────────────────── OAuth ───────────────────────────── */

test('token: authorization_code 缺 code_verifier → 400 invalid_request', async () => {
  const { status, body } = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: 'mock-code' }).toString(),
  })
  assert.equal(status, 400)
  assert.equal(body.error, 'invalid_request')
})

test('token: authorization_code 成功 → mock-access / mock-refresh / 7200s', async () => {
  const { status, body } = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'mock-code',
      code_verifier: 'verifier',
      redirect_uri: 'http://127.0.0.1:56131/callback',
      client_id: 'mock-client',
    }).toString(),
  })
  assert.equal(status, 200)
  assert.equal(body.token_type, 'bearer')
  assert.equal(body.expires_in, 7200)
  assert.equal(body.access_token, 'mock-access')
  assert.equal(body.refresh_token, 'mock-refresh')
  assert.ok(body.scope.split(' ').includes('offline.access'))
})

test('token: 错误 code → 400 invalid_grant', async () => {
  const { status, body } = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: 'wrong', code_verifier: 'v' }).toString(),
  })
  assert.equal(status, 400)
  assert.equal(body.error, 'invalid_grant')
})

test('token: client_secret_post 被拒（契约只允许 none / client_secret_basic）', async () => {
  const { status, body } = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'mock-code',
      code_verifier: 'v',
      client_secret: 'nope',
    }).toString(),
  })
  assert.equal(status, 400)
  assert.equal(body.error, 'invalid_client')
})

test('token: refresh_token 成功；revoked → invalid_grant（XST_TOKEN_REVOKED 上游）', async () => {
  const ok = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'mock-refresh' }).toString(),
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.access_token, 'mock-access')

  const revoked = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'revoked' }).toString(),
  })
  assert.equal(revoked.status, 400)
  assert.equal(revoked.body.error, 'invalid_grant')
})

test('authorize: 302 到 127.0.0.1 回调，带 code=mock-code 与原样 state', async () => {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'mock-client',
    redirect_uri: 'http://127.0.0.1:56131/callback',
    state: 'state-abc123',
    code_challenge: 'challenge',
    code_challenge_method: 'S256',
  })
  const { status, res } = await call(`/i/oauth2/authorize?${query}`, { redirect: 'manual' })
  assert.equal(status, 302)
  const location = res.headers.get('location')
  assert.ok(location.startsWith('http://127.0.0.1:56131/callback?'), location)
  const parsed = new URL(location)
  assert.equal(parsed.searchParams.get('code'), 'mock-code')
  assert.equal(parsed.searchParams.get('state'), 'state-abc123')
})

test('authorize: deny=1 → error=access_denied（XST_AUTH_DENIED 上游）', async () => {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'mock-client',
    redirect_uri: 'http://127.0.0.1:56131/callback',
    state: 's1',
    code_challenge: 'c',
    code_challenge_method: 'S256',
    deny: '1',
  })
  const { status, res } = await call(`/i/oauth2/authorize?${query}`, { redirect: 'manual' })
  assert.equal(status, 302)
  const parsed = new URL(res.headers.get('location'))
  assert.equal(parsed.searchParams.get('error'), 'access_denied')
  assert.equal(parsed.searchParams.get('state'), 's1')
})

test('authorize: localhost 回调被拒（X 只接受 127.0.0.1）', async () => {
  const query = new URLSearchParams({
    response_type: 'code',
    redirect_uri: 'http://localhost:56131/callback',
    state: 's1',
    code_challenge: 'c',
    code_challenge_method: 'S256',
  })
  const { status, body } = await call(`/i/oauth2/authorize?${query}`, { redirect: 'manual' })
  assert.equal(status, 400)
  assert.equal(body.error, 'invalid_request')
})

/* ───────────────────────────── 账号读取 ───────────────────────────── */

test('users/me: 无 Bearer → 401 problem body', async () => {
  const { status, body, headers } = await call('/2/users/me')
  assert.equal(status, 401)
  assert.equal(body.title, 'Unauthorized')
  assert.match(headers.get('www-authenticate') ?? '', /Bearer/)
})

test('users/me: 固定 fixture 账号 + X 形状限流头', async () => {
  const { status, body, headers } = await call('/2/users/me', { headers: AUTH })
  assert.equal(status, 200)
  assert.equal(body.data.id, '1234567890')
  assert.equal(body.data.username, 'mockdev')
  assert.equal(body.data.name, 'Mock Dev')
  // 默认字段只有 id/name/username（X 行为）
  assert.equal(body.data.profile_image_url, undefined)
  assert.equal(headers.get('x-rate-limit-limit'), '75')
  assert.ok(Number(headers.get('x-rate-limit-remaining')) >= 0)
  assert.match(headers.get('x-rate-limit-reset') ?? '', /^\d+$/)
})

test('users/me: user.fields=profile_image_url 才返回扩展字段', async () => {
  const { body } = await call('/2/users/me?user.fields=profile_image_url', { headers: AUTH })
  assert.equal(body.data.profile_image_url, 'https://pbs.twimg.com/profile_images/mock/avatar_normal.png')
  assert.equal(body.data.username, 'mockdev')
})

test('users/by/username/unknown: 404 problem body', async () => {
  const { status, body } = await call('/2/users/by/username/unknown', { headers: AUTH })
  assert.equal(status, 404)
  assert.equal(body.title, 'Not Found Error')
  assert.match(body.detail, /Could not find user with username: unknown/)
})

test('users/by/username/alice: 返回固定用户', async () => {
  const { status, body } = await call('/2/users/by/username/alice', { headers: AUTH })
  assert.equal(status, 200)
  assert.deepEqual(body.data, { id: '1001', name: 'Alice', username: 'alice' })
})

/* ───────────────────────────── 时间线读取 ───────────────────────────── */

test('users/:id/tweets: 5 条 fixture，按时间倒序；exclude 生效', async () => {
  const all = await call('/2/users/1234567890/tweets?max_results=100', { headers: AUTH })
  assert.equal(all.status, 200)
  assert.equal(all.body.meta.result_count, 5)
  assert.equal(all.body.data[0].id, '1900000000000000110')
  assert.equal(all.body.data.at(-1).id, '1900000000000000104')

  const filtered = await call('/2/users/1234567890/tweets?max_results=100&exclude=retweets,replies', {
    headers: AUTH,
  })
  assert.equal(filtered.body.meta.result_count, 4)
  const ids = filtered.body.data.map((post) => post.id)
  assert.ok(!ids.includes('1900000000000000106'), 'reply should be excluded')
})

test('users/:id/tweets: max_results 越界 → 400', async () => {
  const { status, body } = await call('/2/users/1234567890/tweets?max_results=4', { headers: AUTH })
  assert.equal(status, 400)
  assert.equal(body.title, 'Invalid Request')
})

test('users/:id/timelines/reverse_chronological: 5 条固定顺序', async () => {
  const { status, body } = await call(
    '/2/users/1234567890/timelines/reverse_chronological?max_results=100',
    { headers: AUTH },
  )
  assert.equal(status, 200)
  assert.deepEqual(
    body.data.map((post) => post.id),
    [
      '1900000000000000110',
      '1900000000000000108',
      '1900000000000000107',
      '1900000000000000106',
      '1900000000000000105',
    ],
  )
})

/* ───────────────────────────── 搜索 ───────────────────────────── */

test('search: query=dsh 命中 6 条，recency 顺序固定', async () => {
  const { status, body } = await call('/2/tweets/search/recent?query=dsh', { headers: AUTH })
  assert.equal(status, 200)
  assert.equal(body.meta.result_count, 6)
  assert.deepEqual(
    body.data.map((post) => post.id),
    [
      '1900000000000000108',
      '1900000000000000106',
      '1900000000000000105',
      '1900000000000000104',
      '1900000000000000102',
      '1900000000000000101',
    ],
  )
})

test('search: 多词查询取交集（dsh plugin → 3 条）', async () => {
  const { body } = await call('/2/tweets/search/recent?query=dsh%20plugin', { headers: AUTH })
  assert.equal(body.meta.result_count, 3)
  assert.deepEqual(
    body.data.map((post) => post.id),
    ['1900000000000000106', '1900000000000000102', '1900000000000000101'],
  )
})

test('search: mock-empty → result_count 0 且无 data 键（X 行为）', async () => {
  const { status, body } = await call('/2/tweets/search/recent?query=mock-empty', { headers: AUTH })
  assert.equal(status, 200)
  assert.equal(body.meta.result_count, 0)
  assert.equal(body.data, undefined)
})

test('search: has:links 只命中含 URL 的那条（URL 附加费用例）', async () => {
  const { body } = await call('/2/tweets/search/recent?query=has%3Alinks', { headers: AUTH })
  assert.equal(body.meta.result_count, 1)
  assert.equal(body.data[0].id, '1900000000000000104')
})

test('search: max_results 越界（<10）→ 400；query 超 512 → 400', async () => {
  const tooSmall = await call('/2/tweets/search/recent?query=dsh&max_results=5', { headers: AUTH })
  assert.equal(tooSmall.status, 400)

  const tooLong = await call(`/2/tweets/search/recent?query=${'a'.repeat(513)}`, { headers: AUTH })
  assert.equal(tooLong.status, 400)
})

test('search: mock-many 分页：st- 游标 10/10/5 三页无重叠', async () => {
  const page1 = await call('/2/tweets/search/recent?query=mock-many&max_results=10', { headers: AUTH })
  assert.equal(page1.body.data.length, 10)
  assert.equal(page1.body.meta.next_token, 'st-10')

  const page2 = await call(
    `/2/tweets/search/recent?query=mock-many&max_results=10&next_token=${page1.body.meta.next_token}`,
    { headers: AUTH },
  )
  assert.equal(page2.body.data.length, 10)
  assert.equal(page2.body.meta.next_token, 'st-20')

  const page3 = await call(
    `/2/tweets/search/recent?query=mock-many&max_results=10&next_token=${page2.body.meta.next_token}`,
    { headers: AUTH },
  )
  assert.equal(page3.body.data.length, 5)
  assert.equal(page3.body.meta.next_token, undefined)

  const ids = new Set([...page1.body.data, ...page2.body.data, ...page3.body.data].map((post) => post.id))
  assert.equal(ids.size, 25, 'pages must not overlap')
})

test('search: expansions=author_id 返回 includes.users', async () => {
  const { body } = await call(
    '/2/tweets/search/recent?query=dsh&expansions=author_id&user.fields=username',
    { headers: AUTH },
  )
  const usernames = body.includes.users.map((user) => user.username).sort()
  assert.deepEqual(usernames, ['alice', 'bob', 'mockdev'])
})

/* ───────────────────────────── 发帖 ───────────────────────────── */

test('POST /2/tweets: 固定 id 序列 1900000000000000NNN，纯文本无 entities', async () => {
  await reset()
  const created = await call('/2/tweets', jsonInit('POST', { text: 'hello mock world' }))
  assert.equal(created.status, 201)
  assert.equal(created.body.data.id, '1900000000000000001')
  assert.equal(created.body.data.text, 'hello mock world')
  assert.deepEqual(created.body.data.edit_history_tweet_ids, ['1900000000000000001'])
  assert.equal(created.body.data.entities, undefined)
  assert.equal(created.headers.get('x-rate-limit-limit'), '100')

  const fetched = await call('/2/tweets/1900000000000000001', { headers: AUTH })
  assert.equal(fetched.status, 200)
  assert.equal(fetched.body.data.id, '1900000000000000001')
  assert.equal(fetched.body.data.text, 'hello mock world')
})

test('POST /2/tweets: 含 URL → entities.urls 非空（成本闸门判定依据）', async () => {
  const { status, body } = await call(
    '/2/tweets',
    jsonInit('POST', { text: 'ship it https://example.com/x-studio' }),
  )
  assert.equal(status, 201)
  assert.equal(body.data.entities.urls.length, 1)
  assert.equal(body.data.entities.urls[0].url, 'https://example.com/x-studio')
})

test('POST /2/tweets: 空文本 → 400；未授权 → 401', async () => {
  const empty = await call('/2/tweets', jsonInit('POST', { text: '   ' }))
  assert.equal(empty.status, 400)
  assert.equal(empty.body.title, 'Invalid Request')

  const anonymous = await call('/2/tweets', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'nope' }),
  })
  assert.equal(anonymous.status, 401)
})

test('GET /2/tweets/:id: 不存在的 id → 404 problem body', async () => {
  const { status, body } = await call('/2/tweets/1900000000000000999', { headers: AUTH })
  assert.equal(status, 404)
  assert.equal(body.title, 'Not Found Error')
})

/* ───────────────────────────── 剧本 ───────────────────────────── */

test('scenario rate-limited: 第一次 429 带 x-rate-limit-reset≈now+30，第二次成功', async () => {
  await reset('rate-limited')
  const first = await call('/2/users/me', { headers: AUTH })
  assert.equal(first.status, 429)
  assert.equal(first.body.title, 'Too Many Requests')
  const resetAt = Number(first.headers.get('x-rate-limit-reset'))
  const expected = Math.floor(Date.now() / 1000) + 30
  assert.ok(Math.abs(resetAt - expected) <= 5, `reset=${resetAt} expected≈${expected}`)
  assert.equal(first.headers.get('retry-after'), '30')

  const second = await call('/2/users/me', { headers: AUTH })
  assert.equal(second.status, 200)
})

test('scenario server-error: 前两次 500，第三次成功', async () => {
  await reset('server-error')
  const first = await call('/2/users/me', { headers: AUTH })
  const second = await call('/2/users/me', { headers: AUTH })
  const third = await call('/2/users/me', { headers: AUTH })
  assert.equal(first.status, 500)
  assert.equal(second.status, 500)
  assert.equal(third.status, 200)
  assert.equal(first.body.title, 'Internal Server Error')
})

test('scenario balance-blocked: 数据端点 402，token 端点不受影响', async () => {
  await reset('balance-blocked')
  const blocked = await call('/2/tweets/search/recent?query=dsh', { headers: AUTH })
  assert.equal(blocked.status, 402)
  assert.equal(blocked.body.title, 'Account Access Blocked')

  const token = await call('/2/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'mock-refresh' }).toString(),
  })
  assert.equal(token.status, 200)
})

test('scenario unauthorized: 数据端点全部 401', async () => {
  await reset('unauthorized')
  const { status, body } = await call('/2/users/me', { headers: AUTH })
  assert.equal(status, 401)
  assert.equal(body.title, 'Unauthorized')
})

test('scenario dedupe: 两次不同查询返回同一批 id（验证 24h 去重）', async () => {
  await reset('dedupe')
  const first = await call('/2/tweets/search/recent?query=alpha', { headers: AUTH })
  const second = await call('/2/tweets/search/recent?query=beta', { headers: AUTH })
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  const idsA = first.body.data.map((post) => post.id)
  const idsB = second.body.data.map((post) => post.id)
  assert.deepEqual(idsA, idsB)
  assert.equal(idsA.length, 10)
})

test('请求级覆盖：x-mock-scenario 与 x-mock-force-status 不改全局状态', async () => {
  await reset('ok')
  const forced = await call('/2/users/me', { headers: { ...AUTH, 'x-mock-scenario': 'balance-blocked' } })
  assert.equal(forced.status, 402)

  const status500 = await call('/2/users/me', { headers: { ...AUTH, 'x-mock-force-status': '500' } })
  assert.equal(status500.status, 500)

  const normal = await call('/2/users/me', { headers: AUTH })
  assert.equal(normal.status, 200)
})

test('未知端点：404 + x-mock-unsupported（映射 XST_MOCK_UNSUPPORTED）', async () => {
  const { status, body, headers } = await call('/2/lists/123', { headers: AUTH })
  assert.equal(status, 404)
  assert.equal(headers.get('x-mock-unsupported'), '1')
  assert.match(body.detail, /does not implement/)
})

test('method 不符：405 且带 allow 头', async () => {
  const { status, headers } = await call('/2/users/me', { method: 'POST', headers: AUTH })
  assert.equal(status, 405)
  assert.equal(headers.get('allow'), 'GET')
})

/* ───────────────────────────── 慢响应 ───────────────────────────── */

test('scenario slow: 每个响应延迟（用 slowMs=120 验证，真实默认 2000ms）', async () => {
  const slow = await startMockServer({ port: 0, scenario: 'slow', slowMs: 120 })
  try {
    const started = Date.now()
    const { status } = await call2(slow, '/2/users/me', { headers: AUTH })
    const elapsed = Date.now() - started
    assert.equal(status, 200)
    assert.ok(elapsed >= 110, `expected slow delay, elapsed=${elapsed}ms`)
  } finally {
    await slow.close()
  }
})

async function call2(instance, path, init = {}) {
  const res = await fetch(instance.url + path, init)
  await res.text()
  return { status: res.status, headers: res.headers }
}

/* ───────────────────────────── 复位 ───────────────────────────── */

test('reset: 清空计数器、创建序号与剧本状态', async () => {
  await reset('ok')
  const before = await call('/__health')
  assert.equal(before.body.scenario, 'ok')
  assert.equal(before.body.counts.created_posts, 0)
  assert.equal(before.body.counts.server_errors_left, 2)
  assert.equal(before.body.counts.rate_limited_fired, false)

  const created = await call('/2/tweets', jsonInit('POST', { text: 'after reset' }))
  assert.equal(created.body.data.id, '1900000000000000001')
})
