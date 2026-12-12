#!/usr/bin/env node
/**
 * dsh-x-studio / Mock X API v2 server
 *
 * 目标：完全离线、零依赖、确定可断言的 X API v2 替身。
 * 契约来源：docs/api-contract.md §8（Mock 契约）、docs/design.md §10（Mock 一等公民）。
 *
 * 用法：
 *   node test/mock-x-server.mjs --port 56132
 *   XST_MOCK_SCENARIO=rate-limited node test/mock-x-server.mjs
 *
 * 作为库：
 *   import { startMockServer } from './mock-x-server.mjs'
 *   const mock = await startMockServer({ port: 0, scenario: 'ok' })
 *   mock.url  // http://127.0.0.1:<ephemeral>
 *   await mock.close()
 *
 * 只绑定 127.0.0.1；不读环境变量以外的配置；不发起任何出站请求。
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE_DIR = join(HERE, '..', 'fixtures')
const FIXTURES_VERSION = '2026-12-12.1'

const DEFAULT_PORT = 56132
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_SLOW_MS = 2000
const MAX_BODY_BYTES = 1024 * 1024
const MAX_MEDIA_BODY_BYTES = 16 * 1024 * 1024

/* ────────────────────────────── 固定凭证与数据常量 ────────────────────────────── */

const ACCESS_TOKEN = 'mock-access'
const ACCESS_TOKEN_ROTATED = 'mock-access-2'
const REFRESH_TOKEN = 'mock-refresh'
const REFRESH_TOKEN_ROTATED = 'mock-refresh-2'
const AUTHORIZATION_CODE = 'mock-code'
const SCOPE = 'tweet.read tweet.write users.read offline.access'
const POST_ID_PREFIX = '1900000000000000'
/** 新建帖子的 created_at 基准：2026-12-12T06:30:00.000Z，按创建序号 +1s，保证确定性 */
const CREATED_AT_BASE = Date.UTC(2026, 11, 12, 6, 30, 0)

const SCENARIOS = Object.freeze([
  'ok',
  'rate-limited',
  'rate-limited-always',
  'balance-blocked',
  'server-error',
  'slow',
  'dedupe',
  'unauthorized',
])

/** X 官方窗口（15 分钟）对应的每端点 limit，仅用于响应头与断言 */
const RATE_LIMITS = Object.freeze({
  'users/me': 75,
  'users/by/username': 300,
  'users/tweets': 900,
  'users/timeline': 900,
  'tweets/search': 300,
  'tweets/create': 100,
  'tweets/get': 300,
  'media/upload': 415,
})

const TWEET_DEFAULT_FIELDS = Object.freeze(['id', 'text', 'edit_history_tweet_ids'])
const USER_DEFAULT_FIELDS = Object.freeze(['id', 'name', 'username'])
/** fixture 内部字段，永不进入 API 响应 */
const INTERNAL_KEYS = Object.freeze(new Set(['keywords']))

/** x-mock-force-status 扩展：把强制状态码映射到 problem body */
const FORCED_STATUS = Object.freeze(
  new Map([
    [400, 'invalidRequest'],
    [401, 'unauthorized'],
    [402, 'balanceBlocked'],
    [403, 'forbidden'],
    [404, 'notFound'],
    [429, 'rateLimited'],
    [500, 'internalError'],
    [503, 'internalError'],
  ]),
)

const ENDPOINT_LIST = Object.freeze([
  'GET /i/oauth2/authorize',
  'POST /2/oauth2/token',
  'GET /2/users/me',
  'GET /2/users/by/username/:username',
  'GET /2/users/:id/tweets',
  'GET /2/users/:id/timelines/reverse_chronological',
  'GET /2/tweets/search/recent',
  'POST /2/tweets',
  'GET /2/tweets/:id',
  'POST /2/media/upload',
  'GET /__health',
  'POST /__mock/reset',
  'POST /__mock/scenario',
])

/* ────────────────────────────────── fixtures ────────────────────────────────── */

function readFixture(name) {
  const path = join(FIXTURE_DIR, name)
  let raw
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    throw new Error(`[mock-x] 无法读取 fixture ${path}: ${err.message}`)
  }
  try {
    return JSON.parse(raw)
  } catch (err) {
    throw new Error(`[mock-x] fixture 不是合法 JSON ${path}: ${err.message}`)
  }
}

export function loadFixtures() {
  const account = readFixture('account.json')
  const users = readFixture('users.json')
  const rawPosts = readFixture('posts.json')
  const timelineIds = readFixture('timeline.json')
  const searchCases = readFixture('search-cases.json')
  const problems = readFixture('problems.json')

  for (const user of [account, ...users]) {
    if (!user || typeof user.id !== 'string' || typeof user.username !== 'string') {
      throw new Error('[mock-x] account.json / users.json 里的用户必须含字符串 id 与 username')
    }
  }
  if (!Array.isArray(rawPosts) || rawPosts.length === 0) {
    throw new Error('[mock-x] fixtures/posts.json 必须是非空数组')
  }

  const posts = rawPosts.map((post) => {
    if (typeof post.id !== 'string' || typeof post.text !== 'string' || typeof post.created_at !== 'string') {
      throw new Error('[mock-x] fixtures/posts.json 每条帖子必须含字符串 id/text/created_at')
    }
    return { ...post, edit_history_tweet_ids: post.edit_history_tweet_ids ?? [post.id] }
  })
  const byId = new Map(posts.map((post) => [post.id, post]))
  const usersById = new Map([[account.id, account], ...users.map((user) => [user.id, user])])
  const usersByName = new Map([
    [account.username.toLowerCase(), account],
    ...users.map((user) => [user.username.toLowerCase(), user]),
  ])
  const timeline = timelineIds.map((id) => {
    const post = byId.get(id)
    if (!post) throw new Error(`[mock-x] fixtures/timeline.json 引用了不存在的帖子 ${id}`)
    return { ...post }
  })

  return {
    account,
    users,
    posts,
    byId,
    timeline,
    searchCases,
    problems,
    usersById,
    usersByName,
    meta: {
      version: FIXTURES_VERSION,
      account: account.username,
      posts: posts.length,
      users: users.length + 1,
      timeline: timeline.length,
    },
  }
}

/* ──────────────────────────────── 小工具 ──────────────────────────────── */

function delay(ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function toNonNegativeInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function headerValue(req, name) {
  const raw = req.headers[name]
  if (Array.isArray(raw)) return raw[0] ?? null
  return raw ?? null
}

function parseFields(url, key) {
  return url.searchParams
    .getAll(key)
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean)
}

function intParam(url, key, fallback) {
  const raw = url.searchParams.get(key)
  if (raw === null || raw === '') return fallback
  if (!/^\d{1,6}$/.test(raw)) return null
  return Number(raw)
}

function isTruthyFlag(raw) {
  if (raw === null) return false
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase())
}

/** 提取文本里的 URL 并给出 X 形状的 entities.urls 条目 */
function urlEntities(text) {
  const pattern = /\bhttps?:\/\/[^\s]+|\bwww\.[^\s]+/gi
  const out = []
  let match
  while ((match = pattern.exec(text)) !== null) {
    const trimmed = match[0].replace(/[.,;:!?)\]}'"]+$/, '')
    if (!trimmed) continue
    const start = match.index
    out.push({
      start,
      end: start + trimmed.length,
      url: trimmed,
      expanded_url: trimmed,
      display_url: trimmed.replace(/^https?:\/\//i, '').slice(0, 30),
    })
  }
  return out
}

/* ─────────────────────────────── 字段投影 ─────────────────────────────── */

function projectUser(user, requestedFields, alwaysAll) {
  const fields = new Set(USER_DEFAULT_FIELDS)
  if (alwaysAll) for (const key of Object.keys(user)) fields.add(key)
  for (const field of requestedFields) fields.add(field)
  const out = {}
  for (const field of fields) {
    if (INTERNAL_KEYS.has(field)) continue
    if (user[field] !== undefined) out[field] = user[field]
  }
  return out
}

function projectPost(post, requestedFields, alwaysAll) {
  const fields = new Set(TWEET_DEFAULT_FIELDS)
  if (alwaysAll) for (const key of Object.keys(post)) fields.add(key)
  for (const field of requestedFields) fields.add(field)
  const out = {}
  for (const field of fields) {
    if (INTERNAL_KEYS.has(field)) continue
    if (post[field] !== undefined) out[field] = post[field]
  }
  // 契约：正文含 URL 时无条件返回 entities.urls（Host 用它判定 URL 附加费是否成立）
  if (!out.entities) {
    const urls = urlEntities(post.text ?? '')
    if (urls.length > 0) out.entities = { urls }
  }
  return out
}

/* ─────────────────────────────── 分页 ─────────────────────────────── */

function paginate(items, maxResults, token, prefix) {
  let offset = 0
  if (token) {
    if (!token.startsWith(prefix)) return null
    const raw = token.slice(prefix.length)
    if (!/^\d{1,6}$/.test(raw)) return null
    offset = Number(raw)
    if (offset > items.length) return null
  }
  const page = items.slice(offset, offset + maxResults)
  const nextOffset = offset + page.length
  return {
    items: page,
    next_token: nextOffset < items.length ? `${prefix}${nextOffset}` : undefined,
  }
}

function sortRecency(items) {
  return [...items].sort((a, b) => {
    const delta = Date.parse(b.created_at) - Date.parse(a.created_at)
    if (delta !== 0) return delta
    return a.id < b.id ? 1 : -1
  })
}

/* ─────────────────────────────── app 工厂 ─────────────────────────────── */

function normalizeScenario(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { scenario: fallback, warning: fallback ? undefined : 'empty scenario' }
  }
  const value = String(raw).trim().toLowerCase()
  if (SCENARIOS.includes(value)) return { scenario: value }
  return {
    scenario: fallback,
    warning: `unknown scenario "${raw}", falling back to ${fallback ?? 'none'}`,
  }
}

export function createMockApp(options = {}) {
  const fixtures = options.fixtures ?? loadFixtures()
  const env = process.env

  const initial = normalizeScenario(options.scenario ?? env.XST_MOCK_SCENARIO ?? 'ok', 'ok')
  const warnings = []
  if (initial.warning) warnings.push(initial.warning)

  const state = {
    scenario: initial.scenario,
    slowMs: toNonNegativeInt(options.slowMs ?? env.XST_MOCK_SLOW_MS, DEFAULT_SLOW_MS),
    rotateRefresh: options.rotateRefresh ?? env.XST_MOCK_ROTATE_REFRESH === '1',
    alwaysAllFields: options.alwaysAllFields ?? env.XST_MOCK_ALWAYS_ALL_FIELDS === '1',
    startedAt: Date.now(),
    requests: 0,
    dataRequests: 0,
    created: 0,
    createdPosts: new Map(),
    rateLimitedFired: false,
    serverErrorsLeft: 2,
    used: new Map(),
    rateReset: Math.floor(Date.now() / 1000) + 900,
    warnings,
  }

  function snapshot() {
    return {
      ok: true,
      server: 'x-studio-mock-x',
      fixtures_version: FIXTURES_VERSION,
      scenario: state.scenario,
      slow_ms: state.slowMs,
      rotate_refresh: state.rotateRefresh,
      pid: process.pid,
      uptime_ms: Date.now() - state.startedAt,
      counts: {
        requests: state.requests,
        data_requests: state.dataRequests,
        created_posts: state.created,
        server_errors_left: state.serverErrorsLeft,
        rate_limited_fired: state.rateLimitedFired,
      },
      rate_usage: Object.fromEntries(state.used),
      rate_reset: state.rateReset,
      fixtures: fixtures.meta,
      endpoints: ENDPOINT_LIST,
      warnings: state.warnings,
    }
  }

  function setScenario(name) {
    const normalized = normalizeScenario(name, null)
    if (!normalized.scenario) {
      return { ok: false, error: `unknown scenario: ${String(name)}`, allowed: [...SCENARIOS] }
    }
    state.scenario = normalized.scenario
    return { ok: true, scenario: state.scenario }
  }

  function reset(nextScenario) {
    state.dataRequests = 0
    state.created = 0
    state.createdPosts.clear()
    state.rateLimitedFired = false
    state.serverErrorsLeft = 2
    state.used.clear()
    state.rateReset = Math.floor(Date.now() / 1000) + 900
    if (nextScenario !== undefined && nextScenario !== null && nextScenario !== '') setScenario(nextScenario)
    return snapshot()
  }

  function pickScenario(req, url) {
    const headerRaw = headerValue(req, 'x-mock-scenario')
    const queryRaw = url.searchParams.get('scenario')
    const raw = headerRaw ?? queryRaw ?? state.scenario
    const normalized = normalizeScenario(raw, 'ok')
    return normalized.scenario ?? 'ok'
  }

  /* ─────────────────────────── 响应写出 ─────────────────────────── */

  function json(res, status, body, scenario, headers = {}) {
    const payload = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      'cache-control': 'no-store',
      'x-mock-scenario': scenario,
      ...headers,
    })
    res.end(payload)
  }

  function problem(res, status, key, scenario, headers = {}, extra = {}) {
    const base = fixtures.problems[key] ?? fixtures.problems.internalError
    json(res, status, { ...base, ...extra }, scenario, headers)
  }

  function oauthProblem(res, status, error, description, scenario) {
    json(res, status, { error, error_description: description }, scenario)
  }

  function badRequest(ctx, detail, field) {
    problem(ctx.res, 400, 'invalidRequest', ctx.scenario, ctx.rateHeaders ?? {}, {
      detail,
      errors: [
        {
          message: detail,
          parameters: field ? { [field]: [detail] } : {},
        },
      ],
    })
  }

  function methodNotAllowed(ctx, allowed) {
    problem(ctx.res, 405, 'methodNotAllowed', ctx.scenario, { allow: allowed.join(', ') })
  }

  function rateHeaders(limit, used) {
    return {
      'x-rate-limit-limit': String(limit),
      'x-rate-limit-remaining': String(Math.max(0, limit - used)),
      'x-rate-limit-reset': String(state.rateReset),
    }
  }

  function rateLimitedHeaders(baseHeaders) {
    const reset = Math.floor(Date.now() / 1000) + 30
    return { ...baseHeaders, 'x-rate-limit-reset': String(reset), 'retry-after': '30' }
  }

  function isAuthorized(req) {
    const raw = headerValue(req, 'authorization')
    if (!raw) return false
    const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
    if (!match) return false
    return match[1] === ACCESS_TOKEN || match[1] === ACCESS_TOKEN_ROTATED
  }

  /* ─────────────────────────── 路由 ─────────────────────────── */

  function matchDataRoute(path) {
    if (path === '/2/users/me') return { kind: 'users/me', method: 'GET', limit: RATE_LIMITS['users/me'] }

    const byName = /^\/2\/users\/by\/username\/([^/]+)$/.exec(path)
    if (byName) {
      return {
        kind: 'users/by/username',
        method: 'GET',
        username: safeDecode(byName[1]),
        limit: RATE_LIMITS['users/by/username'],
      }
    }

    const timeline = /^\/2\/users\/([^/]+)\/timelines\/reverse_chronological$/.exec(path)
    if (timeline) {
      return {
        kind: 'users/timeline',
        method: 'GET',
        userId: safeDecode(timeline[1]),
        limit: RATE_LIMITS['users/timeline'],
      }
    }

    const userTweets = /^\/2\/users\/([^/]+)\/tweets$/.exec(path)
    if (userTweets) {
      return {
        kind: 'users/tweets',
        method: 'GET',
        userId: safeDecode(userTweets[1]),
        limit: RATE_LIMITS['users/tweets'],
      }
    }

    if (path === '/2/tweets/search/recent') {
      return { kind: 'tweets/search', method: 'GET', limit: RATE_LIMITS['tweets/search'] }
    }
    if (path === '/2/tweets') {
      return { kind: 'tweets/create', method: 'POST', limit: RATE_LIMITS['tweets/create'] }
    }

    const tweetById = /^\/2\/tweets\/([^/]+)$/.exec(path)
    if (tweetById) {
      return {
        kind: 'tweets/get',
        method: 'GET',
        tweetId: safeDecode(tweetById[1]),
        limit: RATE_LIMITS['tweets/get'],
      }
    }
    if (path === '/2/media/upload') {
      return { kind: 'media/upload', method: 'POST', limit: RATE_LIMITS['media/upload'] }
    }
    return null
  }

  /** 鉴权 → 计数 → 剧本闸门；返回 false 表示已写出响应 */
  function gate(ctx, route) {
    const { req, res, scenario } = ctx
    if (!isAuthorized(req)) {
      res.setHeader('www-authenticate', 'Bearer realm="mock-x", error="invalid_token"')
      problem(res, 401, 'unauthorized', scenario)
      return false
    }

    const used = (state.used.get(route.kind) ?? 0) + 1
    state.used.set(route.kind, used)
    state.dataRequests += 1
    const headers = rateHeaders(route.limit, used)

    const forcedRaw = headerValue(req, 'x-mock-force-status')
    if (forcedRaw) {
      const code = Number(forcedRaw)
      const problemKey = FORCED_STATUS.get(code)
      if (problemKey) {
        problem(res, code, problemKey, scenario, code === 429 ? rateLimitedHeaders(headers) : headers)
        return false
      }
    }

    if (scenario === 'unauthorized') {
      problem(res, 401, 'unauthorized', scenario, headers)
      return false
    }
    if (scenario === 'balance-blocked') {
      problem(res, 402, 'balanceBlocked', scenario, headers)
      return false
    }
    if (scenario === 'rate-limited' && !state.rateLimitedFired) {
      state.rateLimitedFired = true
      problem(res, 429, 'rateLimited', scenario, rateLimitedHeaders(headers))
      return false
    }
    if (scenario === 'rate-limited-always') {
      problem(res, 429, 'rateLimited', scenario, rateLimitedHeaders(headers))
      return false
    }
    if (scenario === 'server-error' && state.serverErrorsLeft > 0) {
      state.serverErrorsLeft -= 1
      problem(res, 500, 'internalError', scenario, headers)
      return false
    }

    ctx.rateHeaders = headers
    return true
  }

  /* ─────────────────────────── 处理器 ─────────────────────────── */

  function sendTweetList(ctx, page, authorHint) {
    const { res, url, scenario, rateHeaders: headers } = ctx
    const tweetFields = parseFields(url, 'tweet.fields')
    const userFields = parseFields(url, 'user.fields')
    const expansions = new Set(parseFields(url, 'expansions'))

    const data = page.items.map((post) => projectPost(post, tweetFields, state.alwaysAllFields))
    const body = {}
    if (data.length > 0) body.data = data
    body.meta = { result_count: data.length }
    if (data.length > 0) {
      body.meta.newest_id = data[0].id
      body.meta.oldest_id = data[data.length - 1].id
    }
    if (page.next_token) body.meta.next_token = page.next_token
    if (expansions.has('author_id')) {
      body.includes = { users: expandAuthors(page.items, userFields) }
    }
    if (authorHint && expansions.has('author_id') && !body.includes) {
      body.includes = { users: [projectUser(authorHint, userFields, state.alwaysAllFields)] }
    }
    json(res, 200, body, scenario, headers)
  }

  function expandAuthors(posts, userFields) {
    const seen = new Set()
    const out = []
    for (const post of posts) {
      const id = post.author_id
      if (!id || seen.has(id)) continue
      seen.add(id)
      const user = fixtures.usersById.get(id)
      if (user) out.push(projectUser(user, userFields, state.alwaysAllFields))
    }
    return out
  }

  function applyExclude(posts, url) {
    const exclude = new Set(
      (url.searchParams.get('exclude') ?? '')
        .split(',')
        .map((value) => value.trim().toLowerCase())
        .filter(Boolean),
    )
    if (isTruthyFlag(url.searchParams.get('exclude_replies'))) exclude.add('replies')
    if (isTruthyFlag(url.searchParams.get('exclude_reposts'))) {
      exclude.add('retweets')
      exclude.add('reposts')
    }
    if (exclude.size === 0) return posts
    return posts.filter((post) => {
      const kinds = (post.referenced_tweets ?? []).map((ref) => ref.type)
      if (exclude.has('replies') && kinds.includes('replied_to')) return false
      if ((exclude.has('retweets') || exclude.has('reposts')) && kinds.includes('retweeted')) return false
      if (exclude.has('quote') && kinds.includes('quoted')) return false
      return true
    })
  }

  function handleUsersMe(ctx) {
    const { res, url, scenario, rateHeaders: headers } = ctx
    const fields = parseFields(url, 'user.fields')
    json(res, 200, { data: projectUser(fixtures.account, fields, state.alwaysAllFields) }, scenario, headers)
  }

  function handleUserByUsername(ctx, route) {
    const { res, url, scenario, rateHeaders: headers } = ctx
    const user = fixtures.usersByName.get(route.username.toLowerCase())
    if (!user) {
      const detail = `Could not find user with username: ${route.username}`
      problem(res, 404, 'notFound', scenario, headers, {
        detail,
        errors: [
          {
            value: route.username,
            detail,
            title: 'Not Found Error',
            resource_type: 'user',
            parameter: 'username',
            resource_id: route.username,
          },
        ],
      })
      return
    }
    const fields = parseFields(url, 'user.fields')
    json(res, 200, { data: projectUser(user, fields, state.alwaysAllFields) }, scenario, headers)
  }

  function handleUserTweets(ctx, route) {
    const { res, url, scenario, rateHeaders: headers } = ctx
    const user = fixtures.usersById.get(route.userId)
    if (!user) {
      problem(res, 404, 'notFound', scenario, headers, {
        detail: `Could not find user with id: ${route.userId}`,
        errors: [
          {
            value: route.userId,
            detail: `Could not find user with id: ${route.userId}`,
            title: 'Not Found Error',
            resource_type: 'user',
            parameter: 'id',
            resource_id: route.userId,
          },
        ],
      })
      return
    }

    const maxResults = intParam(url, 'max_results', 5)
    if (maxResults === null || maxResults < 5 || maxResults > 100) {
      badRequest(ctx, 'max_results must be between 5 and 100', 'max_results')
      return
    }
    const token = url.searchParams.get('next_token')
    let items = fixtures.posts.filter((post) => post.author_id === user.id)
    items = sortRecency(applyExclude(items, url))
    const page = paginate(items, maxResults, token, 'ut-')
    if (page === null) {
      badRequest(ctx, 'next_token is invalid', 'next_token')
      return
    }
    sendTweetList(ctx, page, user)
  }

  function handleTimeline(ctx, route) {
    const { url, res, scenario, rateHeaders: headers } = ctx
    if (route.userId !== fixtures.account.id && route.userId !== 'me') {
      problem(res, 404, 'notFound', scenario, headers, {
        detail: `Owned timeline is only available for the authenticated user (${fixtures.account.id})`,
      })
      return
    }
    const maxResults = intParam(url, 'max_results', 20)
    if (maxResults === null || maxResults < 1 || maxResults > 100) {
      badRequest(ctx, 'max_results must be between 1 and 100', 'max_results')
      return
    }
    const token = url.searchParams.get('next_token')
    const items = applyExclude(fixtures.timeline, url)
    const page = paginate(items, maxResults, token, 'tl-')
    if (page === null) {
      badRequest(ctx, 'next_token is invalid', 'next_token')
      return
    }
    sendTweetList(ctx, page, fixtures.account)
  }

  function syntheticPosts(count) {
    const total = Math.min(Math.max(count, 1), 100)
    const base = Date.UTC(2026, 11, 11, 20, 0, 0)
    const out = []
    for (let i = 1; i <= total; i += 1) {
      const id = `${POST_ID_PREFIX}${String(200 + i).padStart(3, '0')}`
      out.push({
        id,
        text: `Synthetic mock post ${i} about dsh plugin`,
        created_at: new Date(base - i * 60000).toISOString(),
        author_id: '1001',
        edit_history_tweet_ids: [id],
        keywords: ['dsh', 'plugin'],
      })
    }
    return out
  }

  function searchPosts(query) {
    const raw = query.trim()
    const special = fixtures.searchCases[raw.toLowerCase()]
    if (special) {
      switch (special.mode) {
        case 'empty':
          return { posts: [] }
        case 'error':
          return { error: true }
        case 'all':
          return { posts: [...fixtures.posts] }
        case 'links':
          return { posts: fixtures.posts.filter((post) => urlEntities(post.text ?? '').length > 0) }
        case 'author': {
          const user = fixtures.usersByName.get(String(special.username ?? '').toLowerCase())
          return { posts: user ? fixtures.posts.filter((post) => post.author_id === user.id) : [] }
        }
        case 'many':
          return { posts: syntheticPosts(Number(special.count) || 25) }
        default:
          return { posts: [] }
      }
    }

    const tokens = raw
      .toLowerCase()
      .replace(/["'()]/g, ' ')
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token && !token.includes(':') && !token.startsWith('-'))

    if (tokens.length === 0) return { posts: [...fixtures.posts] }

    const posts = fixtures.posts.filter((post) => {
      const haystack = `${post.text} ${(post.keywords ?? []).join(' ')}`.toLowerCase()
      return tokens.every((token) => haystack.includes(token))
    })
    return { posts }
  }

  function handleSearch(ctx) {
    const { url, scenario } = ctx
    const query = url.searchParams.get('query')
    if (query === null || query.trim() === '') {
      badRequest(ctx, 'query is required', 'query')
      return
    }
    if (query.length > 512) {
      badRequest(ctx, 'query must be 512 characters or fewer', 'query')
      return
    }
    const maxResults = intParam(url, 'max_results', 10)
    if (maxResults === null || maxResults < 10 || maxResults > 100) {
      badRequest(ctx, 'max_results must be between 10 and 100', 'max_results')
      return
    }
    const sortOrder = (url.searchParams.get('sort_order') ?? 'recency').toLowerCase()
    if (!['recency', 'relevancy'].includes(sortOrder)) {
      badRequest(ctx, 'sort_order must be recency or relevancy', 'sort_order')
      return
    }
    const token = url.searchParams.get('next_token')

    let items
    if (scenario === 'dedupe') {
      // 剧本：不论文本查询什么都返回同一批（用于验证 Host 的 24h 去重计价）
      items = sortRecency([...fixtures.posts])
    } else {
      const found = searchPosts(query)
      if (found.error) {
        badRequest(ctx, `mock scenario: query "${query}" is rigged to fail`, 'query')
        return
      }
      items = found.posts
    }
    if (sortOrder === 'recency') items = sortRecency(items)

    const page = paginate(items, maxResults, token, 'st-')
    if (page === null) {
      badRequest(ctx, 'next_token is invalid', 'next_token')
      return
    }
    sendTweetList(ctx, page)
  }

  async function handleCreatePost(ctx) {
    const { req, res, scenario, rateHeaders: headers } = ctx
    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') problem(res, 413, 'payloadTooLarge', scenario)
      else problem(res, 400, 'invalidRequest', scenario, {}, { detail: 'request body could not be read' })
      return
    }
    if (body.__invalidJson) {
      badRequest(ctx, 'request body must be a JSON object', 'body')
      return
    }

    const text = body.text
    if (typeof text !== 'string' || text.trim() === '') {
      badRequest(ctx, 'text is required', 'text')
      return
    }
    if (text.length > 25000) {
      badRequest(ctx, 'text must be 25000 characters or fewer', 'text')
      return
    }

    const replyTo = body.reply?.in_reply_to_tweet_id ?? body.reply_to
    const quoteOf = body.quote_tweet_id ?? body.quote_of
    const sequence = (state.created += 1)
    const id = `${POST_ID_PREFIX}${String(sequence).padStart(3, '0')}`
    const createdAt = new Date(CREATED_AT_BASE + (sequence - 1) * 1000).toISOString()
    const urls = urlEntities(text)

    const record = {
      id,
      text,
      created_at: createdAt,
      author_id: fixtures.account.id,
      edit_history_tweet_ids: [id],
      ...(urls.length > 0 ? { entities: { urls } } : {}),
      ...(replyTo ? { referenced_tweets: [{ type: 'replied_to', id: String(replyTo) }] } : {}),
      ...(quoteOf ? { referenced_tweets: [{ type: 'quoted', id: String(quoteOf) }] } : {}),
      public_metrics: {
        retweet_count: 0,
        reply_count: 0,
        like_count: 0,
        quote_count: 0,
        bookmark_count: 0,
        impression_count: 0,
      },
    }
    state.createdPosts.set(id, record)

    const data = { id, text, edit_history_tweet_ids: [id] }
    if (urls.length > 0) data.entities = { urls }
    if (record.referenced_tweets) data.referenced_tweets = record.referenced_tweets
    const tweetFields = parseFields(ctx.url, 'tweet.fields')
    if (tweetFields.includes('created_at') || state.alwaysAllFields) data.created_at = createdAt

    json(res, 201, { data }, scenario, headers)
  }

  function handleGetTweet(ctx, route) {
    const { res, url, scenario, rateHeaders: headers } = ctx
    const record = state.createdPosts.get(route.tweetId) ?? fixtures.byId.get(route.tweetId)
    if (!record) {
      const detail = `Could not find tweet with id: ${route.tweetId}`
      problem(res, 404, 'notFound', scenario, headers, {
        detail,
        errors: [
          {
            value: route.tweetId,
            detail,
            title: 'Not Found Error',
            resource_type: 'tweet',
            parameter: 'id',
            resource_id: route.tweetId,
          },
        ],
      })
      return
    }

    const tweetFields = parseFields(url, 'tweet.fields')
    const expansions = new Set(parseFields(url, 'expansions'))
    const body = { data: projectPost(record, tweetFields, state.alwaysAllFields) }
    if (expansions.has('author_id')) {
      const author = fixtures.usersById.get(record.author_id)
      if (author) {
        body.includes = {
          users: [projectUser(author, parseFields(url, 'user.fields'), state.alwaysAllFields)],
        }
      }
    }
    json(res, 200, body, scenario, headers)
  }

  async function handleMediaUpload(ctx) {
    const { req, res, scenario, rateHeaders: headers } = ctx
    await readBody(req, MAX_MEDIA_BODY_BYTES).catch(() => undefined)
    // 契约 §8：固定返回 { data: { id:'mock-media', media_key:'7_1' } }
    json(res, 200, { data: { id: 'mock-media', media_key: '7_1' } }, scenario, headers)
  }

  /* ─────────────────────────── OAuth ─────────────────────────── */

  async function handleToken(ctx) {
    const { req, res, url, scenario } = ctx
    let buf
    try {
      buf = await readBody(req)
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') problem(res, 413, 'payloadTooLarge', scenario)
      else oauthProblem(res, 400, 'invalid_request', 'request body could not be read', scenario)
      return
    }

    let params
    try {
      params = parseParams(buf, req.headers['content-type'], url)
    } catch {
      oauthProblem(res, 400, 'invalid_request', 'request body must be JSON or form encoded', scenario)
      return
    }

    const grantType = params.get('grant_type')
    if (!grantType) {
      oauthProblem(res, 400, 'invalid_request', 'grant_type is required', scenario)
      return
    }
    if (params.has('client_secret')) {
      oauthProblem(
        res,
        400,
        'invalid_client',
        'client_secret_post is not supported; use client_secret_basic or a public client',
        scenario,
      )
      return
    }

    if (grantType === 'authorization_code') {
      if (!params.get('code_verifier')) {
        oauthProblem(res, 400, 'invalid_request', 'code_verifier is required (PKCE S256)', scenario)
        return
      }
      if (params.get('code') !== AUTHORIZATION_CODE) {
        oauthProblem(res, 400, 'invalid_grant', 'authorization code is invalid or already used', scenario)
        return
      }
      tokenSuccess(ctx, false)
      return
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token')
      if (!refreshToken) {
        oauthProblem(res, 400, 'invalid_request', 'refresh_token is required', scenario)
        return
      }
      if (refreshToken === 'revoked' || refreshToken === 'mock-revoked') {
        oauthProblem(res, 400, 'invalid_grant', 'refresh token has been revoked', scenario)
        return
      }
      if (refreshToken !== REFRESH_TOKEN && refreshToken !== REFRESH_TOKEN_ROTATED) {
        oauthProblem(res, 400, 'invalid_grant', 'refresh token is unknown', scenario)
        return
      }
      tokenSuccess(ctx, true)
      return
    }

    oauthProblem(res, 400, 'unsupported_grant_type', `unsupported grant_type: ${grantType}`, scenario)
  }

  function tokenSuccess(ctx, isRefresh) {
    const { res, scenario } = ctx
    const rotate = isRefresh && state.rotateRefresh
    json(
      res,
      200,
      {
        token_type: 'bearer',
        expires_in: 7200,
        access_token: ACCESS_TOKEN,
        scope: SCOPE,
        refresh_token: rotate ? REFRESH_TOKEN_ROTATED : REFRESH_TOKEN,
      },
      scenario,
    )
  }

  function handleAuthorize(ctx) {
    const { url, res, scenario } = ctx
    const redirectUri = url.searchParams.get('redirect_uri')
    const stateParam = url.searchParams.get('state')
    const challenge = url.searchParams.get('code_challenge')
    const method = (url.searchParams.get('code_challenge_method') ?? 'S256').toUpperCase()
    const responseType = url.searchParams.get('response_type')

    if (responseType && responseType !== 'code') {
      oauthProblem(res, 400, 'unsupported_response_type', 'only response_type=code is supported', scenario)
      return
    }
    if (!redirectUri) {
      oauthProblem(res, 400, 'invalid_request', 'redirect_uri is required', scenario)
      return
    }
    let callback
    try {
      callback = new URL(redirectUri)
    } catch {
      oauthProblem(res, 400, 'invalid_request', 'redirect_uri must be an absolute URL', scenario)
      return
    }
    if (callback.hostname !== '127.0.0.1') {
      oauthProblem(res, 400, 'invalid_request', 'redirect_uri must use 127.0.0.1 (localhost is not allowed)', scenario)
      return
    }
    if (!stateParam) {
      oauthProblem(res, 400, 'invalid_request', 'state is required', scenario)
      return
    }
    if (method !== 'S256') {
      oauthProblem(res, 400, 'invalid_request', 'only code_challenge_method=S256 is supported', scenario)
      return
    }
    if (!challenge) {
      oauthProblem(res, 400, 'invalid_request', 'code_challenge is required', scenario)
      return
    }

    const denied = url.searchParams.get('deny') === '1'
    const separator = callback.search ? '&' : '?'
    const suffix = denied
      ? `error=access_denied&error_description=${encodeURIComponent('The user denied the authorization request')}&state=${encodeURIComponent(stateParam)}`
      : `code=${AUTHORIZATION_CODE}&state=${encodeURIComponent(stateParam)}`

    res.writeHead(302, {
      location: `${redirectUri}${separator}${suffix}`,
      'cache-control': 'no-store',
      'x-mock-scenario': scenario,
    })
    res.end()
  }

  /* ─────────────────────────── 管理端点 ─────────────────────────── */

  async function handleAdmin(ctx) {
    const { req, res, path, method, scenario } = ctx
    if ((path === '/__health' || path === '/__mock/state') && method === 'GET') {
      json(res, 200, snapshot(), scenario)
      return
    }
    if (path === '/__mock/reset' && method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}))
      const result = reset(body?.scenario)
      json(res, 200, { ...result, reset: true }, state.scenario)
      return
    }
    if (path === '/__mock/scenario' && method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}))
      const result = setScenario(body?.scenario)
      json(res, result.ok ? 200 : 400, result, state.scenario)
      return
    }
    problem(res, 404, 'unsupported', scenario, { 'x-mock-unsupported': '1' })
  }

  /* ─────────────────────────── 总入口 ─────────────────────────── */

  async function handle(req, res) {
    const requestId = `mock-${(state.requests += 1)}`
    res.setHeader('x-request-id', requestId)

    let url
    try {
      url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${DEFAULT_HOST}:${DEFAULT_PORT}`}`)
    } catch {
      json(res, 400, { ...fixtures.problems.invalidRequest, detail: 'malformed request URL' }, state.scenario)
      return
    }
    const path = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()
    const scenario = pickScenario(req, url)
    const ctx = { req, res, url, path, method, scenario, requestId }

    // 慢响应剧本：除管理端点外的所有响应（含 token/authorize）延迟
    if (!path.startsWith('/__') && scenario === 'slow') await delay(state.slowMs)

    if (path.startsWith('/__')) {
      await handleAdmin(ctx)
      return
    }
    if (path === '/i/oauth2/authorize') {
      if (method !== 'GET') return methodNotAllowed(ctx, ['GET'])
      handleAuthorize(ctx)
      return
    }
    if (path === '/2/oauth2/token') {
      if (method !== 'POST') return methodNotAllowed(ctx, ['POST'])
      await handleToken(ctx)
      return
    }

    const route = matchDataRoute(path)
    if (!route) {
      problem(res, 404, 'unsupported', scenario, { 'x-mock-unsupported': '1' })
      return
    }
    if (method !== route.method) {
      methodNotAllowed(ctx, [route.method])
      return
    }
    if (!gate(ctx, route)) return

    switch (route.kind) {
      case 'users/me':
        handleUsersMe(ctx)
        return
      case 'users/by/username':
        handleUserByUsername(ctx, route)
        return
      case 'users/tweets':
        handleUserTweets(ctx, route)
        return
      case 'users/timeline':
        handleTimeline(ctx, route)
        return
      case 'tweets/search':
        handleSearch(ctx)
        return
      case 'tweets/create':
        await handleCreatePost(ctx)
        return
      case 'tweets/get':
        handleGetTweet(ctx, route)
        return
      case 'media/upload':
        await handleMediaUpload(ctx)
        return
      default:
        problem(res, 404, 'unsupported', scenario, { 'x-mock-unsupported': '1' })
    }
  }

  function safeHandle(req, res) {
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          /* ignore */
        }
        return
      }
      try {
        json(
          res,
          500,
          { ...fixtures.problems.internalError, detail: `mock handler crashed: ${err?.message ?? err}` },
          state.scenario,
        )
      } catch {
        /* ignore */
      }
    })
  }

  return {
    handle: safeHandle,
    state,
    fixtures,
    reset,
    setScenario,
    snapshot,
    get scenario() {
      return state.scenario
    },
  }
}

/* ─────────────────────────────── body 读取 ─────────────────────────────── */

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks = []
    let size = 0
    const fail = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(Object.assign(new Error('payload too large'), { code: 'PAYLOAD_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => fail(err))
    req.on('aborted', () => fail(Object.assign(new Error('request aborted'), { code: 'ABORTED' })))
  })
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const buf = await readBody(req, limit)
  const text = buf.toString('utf8').trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { __invalidJson: true }
    return value
  } catch {
    return { __invalidJson: true }
  }
}

function parseParams(buf, contentType, url) {
  const params = new URLSearchParams(url.searchParams)
  const text = buf.toString('utf8').trim()
  if (!text) return params
  const type = String(contentType ?? '').toLowerCase()
  if (type.includes('application/json')) {
    const value = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, raw] of Object.entries(value)) {
        if (raw === undefined || raw === null) continue
        params.set(key, typeof raw === 'string' ? raw : String(raw))
      }
    }
    return params
  }
  const form = new URLSearchParams(text)
  for (const [key, value] of form) params.set(key, value)
  return params
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/* ─────────────────────────────── 启动 ─────────────────────────────── */

export async function startMockServer(options = {}) {
  const app = createMockApp(options)
  const server = createServer((req, res) => app.handle(req, res))
  server.keepAliveTimeout = 1000
  const host = options.host ?? process.env.XST_MOCK_HOST ?? DEFAULT_HOST
  const requestedPort = options.port ?? Number(process.env.XST_MOCK_PORT ?? DEFAULT_PORT)
  const port = Number.isFinite(requestedPort) ? requestedPort : DEFAULT_PORT

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const url = `http://${host}:${actualPort}`

  return {
    url,
    host,
    port: actualPort,
    server,
    app,
    state: app.state,
    fixtures: app.fixtures,
    reset: app.reset,
    setScenario: app.setScenario,
    snapshot: app.snapshot,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
      }),
  }
}

/* ─────────────────────────────── CLI ─────────────────────────────── */

function parseArgs(argv) {
  const out = {
    port: Number(process.env.XST_MOCK_PORT ?? DEFAULT_PORT),
    host: process.env.XST_MOCK_HOST ?? DEFAULT_HOST,
    scenario: process.env.XST_MOCK_SCENARIO ?? 'ok',
    slowMs: process.env.XST_MOCK_SLOW_MS,
    rotateRefresh: process.env.XST_MOCK_ROTATE_REFRESH === '1',
    quiet: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`missing value for ${arg}`)
      i += 1
      return value
    }
    switch (arg) {
      case '--port':
      case '-p':
        out.port = Number(next())
        if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) {
          throw new Error('--port must be an integer between 0 and 65535')
        }
        break
      case '--host':
        out.host = next()
        break
      case '--scenario':
      case '-s':
        out.scenario = next()
        break
      case '--slow-ms':
        out.slowMs = Number(next())
        break
      case '--rotate-refresh':
        out.rotateRefresh = true
        break
      case '--quiet':
      case '-q':
        out.quiet = true
        break
      case '--help':
      case '-h':
        out.help = true
        break
      default:
        throw new Error(`unknown argument: ${arg}`)
    }
  }
  return out
}

const HELP = `x-studio mock X API v2 server

Usage:
  node test/mock-x-server.mjs [options]

Options:
  -p, --port <port>        listen port (default ${DEFAULT_PORT}, env XST_MOCK_PORT, 0 = ephemeral)
      --host <host>        bind host (default ${DEFAULT_HOST}, env XST_MOCK_HOST)
  -s, --scenario <name>    ${SCENARIOS.join(' | ')} (env XST_MOCK_SCENARIO)
      --slow-ms <ms>       delay for the slow scenario (default ${DEFAULT_SLOW_MS}, env XST_MOCK_SLOW_MS)
      --rotate-refresh     rotate refresh_token on refresh grants (env XST_MOCK_ROTATE_REFRESH=1)
  -q, --quiet              only print MOCK_X_READY
  -h, --help               show this help

Endpoints: ${ENDPOINT_LIST.join(', ')}
`

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`[mock-x] ${err.message}`)
    process.exit(2)
  }
  if (args.help) {
    console.log(HELP)
    return
  }

  const instance = await startMockServer({
    port: args.port,
    host: args.host,
    scenario: args.scenario,
    slowMs: args.slowMs,
    rotateRefresh: args.rotateRefresh,
  })

  console.log(`MOCK_X_READY ${instance.url}`)
  if (!args.quiet) {
    console.log(`[mock-x] X API v2 mock listening on ${instance.url}`)
    console.log(
      `[mock-x] scenario=${instance.state.scenario} slow_ms=${instance.state.slowMs} rotate_refresh=${instance.state.rotateRefresh} fixtures=${FIXTURES_VERSION}`,
    )
    console.log(`[mock-x] point the plugin at it with: DSH_X_STUDIO_MOCK=1 (mock_base_url=${instance.url})`)
    if (instance.state.warnings.length > 0) {
      for (const warning of instance.state.warnings) console.warn(`[mock-x] warning: ${warning}`)
    }
  }

  const shutdown = async (signal) => {
    if (!args.quiet) console.log(`[mock-x] ${signal} received, shutting down`)
    try {
      await instance.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
}

const invokedDirectly =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[mock-x] fatal: ${err?.stack ?? err}`)
    process.exit(1)
  })
}
