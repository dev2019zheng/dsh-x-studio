/**
 * The Host half of X Studio.
 *
 * One Cordis service owns everything the two surfaces (tools and the panel)
 * share: the credential store, the priced X calls, the activity log, the
 * monthly read accounting and the `xStudio` Remote namespace. Tools go through
 * the business methods on this class, and so do the seven Remote endpoints, so
 * a cost gate or an approval gate can never be skipped by choosing the other
 * entry point.
 * @module dsh-x-studio/service
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, type ChildProcess } from 'node:child_process'
import { Service, type Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  ConfigSchema,
  OAUTH_SCOPES,
  PLUGIN_NAME,
  authorizeEndpoint,
  resolveConfig,
  type Config as PluginConfig,
  type ResolvedConfig,
} from './config.ts'
import { XstError, asXstError } from './shared/errors.ts'
import type {
  AccountSummary,
  ConnectionState,
  CostEstimate,
  CreatedTweet,
  FeedPage,
  FeedQuery,
  PricingTier,
  TweetSummary,
  UsageSnapshot,
} from './shared/types.ts'
import { AuthStore, type AuthRecord, type TokenSet } from './store/auth.ts'
import { EventStore } from './store/events.ts'
import { UsageStore } from './store/usage.ts'
import { XApi, type TweetPage } from './x/api.ts'
import {
  dedupedReadEstimate,
  mergeEstimates,
  postEstimate,
  settlePostEstimate,
  utcDayKey,
  userEstimate,
  withinMonthlyCap,
} from './x/cost.ts'
import { XHttp } from './x/http.ts'
import {
  buildAuthorizeUrl,
  createPkce,
  createState,
  DEFAULT_AUTH_TIMEOUT_MS,
  exchangeCode,
  grantedScopes,
  refreshAccessToken,
  stateMatches,
  waitForCallback,
  type CallbackResult,
  type TokenResponse,
  type TokenTransport,
} from './x/oauth.ts'
import { registerTools } from './tools.ts'

/** Cordis service key; also the wire namespace the panel calls. */
export const SERVICE_KEY = 'xStudio'

/** `user-agent` sent to X and to the Mock server. */
export const USER_AGENT = 'dsh-x-studio/0.1.0'

/** How long one `users/me` answer is reused before a request is spent again. */
export const ACCOUNT_TTL_MS = 10 * 60_000

/** Longest post X accepts. */
export const POST_MAX_CHARS = 4000

/** Default page size for a pull. */
export const PULL_DEFAULT = 20

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** X Studio business API and Remote namespace owner. */
    xStudio: XStudio
  }
}

/** One authorization attempt that may still be waiting for the browser. */
interface PendingAuth {
  state: string
  verifier: string
  authorizeUrl: string
  redirectUri: string
  expiresAt: Date
  settled: boolean
  close: () => Promise<void>
}

/** What a caller needs from a tool run to ask for approval. */
export interface ApprovalContext {
  /** Agent that opened the turn; absent for PTC and Remote callers. */
  agent: unknown
  callId: string
  signal: AbortSignal
}

/**
 * How one write was authorized.
 *
 * There is no `skipped`: a write is either answered by the approval surface
 * (`allowed-once`), confirmed by the human in the panel (`panel-confirmed`), or
 * permitted because the operator turned the gate off (`disabled`).
 */
export type PostApproval = 'allowed-once' | 'panel-confirmed' | 'disabled'

/** Result of the shared post path. */
export interface PostOutcome {
  tweet: CreatedTweet
  cost_estimate: CostEstimate
  approval: PostApproval
}

/** Result of one priced read. */
export interface ReadOutcome {
  tweets: TweetSummary[]
  next_token?: string
  cost_estimate: CostEstimate
  /** Users resolved on the way (only a handle lookup adds one). */
  user?: AccountSummary
  pricing_tier: PricingTier
}

/** Everything `xst_status` reports. */
export interface StatusReport {
  ok: true
  state: ConnectionState
  usage: UsageSnapshot
  events: { count: number; dropped: number; path: string }
  pricing: ResolvedConfig['pricing']
  warnings: string[]
}

/** Result of `xst_connect`. */
export type ConnectOutcome =
  | { status: 'pending'; authorize_url: string; redirect_uri: string; expires_at: string; notice: string }
  | Extract<ConnectionState, { status: 'connected' }>

/** Host service behind `ctx.xStudio`. */
export class XStudio extends TypertRemoteService {
  /**
   * Required tool registry; approval and access control compose when present.
   *
   * Array form is the only shape Cordis reads as a service list: the object form
   * maps service names to *intercept config*, so `{ required, optional }` would
   * wait for two services called `required` and `optional` and stay PENDING
   * forever (`cordis/src/registry.ts` `Inject<M>`, `Inject.resolve`). The two
   * optional services are therefore read lazily through `ctx.get()`.
   */
  static inject = ['tools']

  /** Profile-facing configuration schema. */
  static Config = ConfigSchema

  private readonly config: ResolvedConfig
  private readonly auth: AuthStore
  private readonly events: EventStore
  private readonly usage: UsageStore
  private readonly http: XHttp
  private readonly api: XApi
  private pending: PendingAuth | undefined
  private accountCache: { account: AccountSummary; at: number } | undefined
  private refreshRun: Promise<AuthRecord | undefined> | undefined
  private refreshRejected = false
  private disconnectReason: 'never' | 'user' = 'never'
  private mockChild: ChildProcess | undefined

  /**
   * @param ctx - owning Host context.
   * @param config - raw profile config, validated here.
   */
  constructor(ctx: Context, config: PluginConfig = {}) {
    super(ctx, SERVICE_KEY, { namespace: SERVICE_KEY })
    this.config = resolveConfig(XStudio.Config(config))
    const dir = this.config.store_dir
    this.auth = new AuthStore(dir)
    this.events = new EventStore(dir)
    this.usage = new UsageStore(dir)
    this.http = new XHttp({
      baseUrl: this.config.base_url,
      userAgent: USER_AGENT,
      getToken: () => this.accessToken(),
      logger: {
        debug: (message, ...args) => this.ctx.logger.debug(message, ...args),
        warn: (message, ...args) => this.ctx.logger.warn(message, ...args),
      },
    })
    this.api = new XApi(this.http)
  }

  /**
   * Register the nine tools and start the optional Mock X server.
   */
  protected async [Service.init](): Promise<void> {
    for (const dispose of registerTools(this.ctx, this, this.config)) this.ctx.effect(() => dispose)
    if (this.config.mock && this.config.mock_autostart) this.startMock()
  }

  // ---------------------------------------------------------------- public API

  /**
   * Connection state, prices, usage and the log's counters.
   * @returns the report; costs nothing and writes no event.
   */
  async status(): Promise<StatusReport> {
    const warnings: string[] = []
    if (this.config.mock) warnings.push('Mock mode is on: every call goes to the local Mock X server, not to X.')
    if (this.config.mock_from_env) warnings.push('Mock mode came from DSH_X_STUDIO_MOCK, not from the profile config.')
    if (this.config.client_id === '') {
      warnings.push('client_id is empty: set the X app client id before connecting a real account.')
    }
    const state = await this.state()
    if (state.status === 'expired') {
      warnings.push('The stored token can no longer be used: reconnect to mint a new grant.')
    }
    const usage = await this.usage.publicSnapshot(this.config.pricing.monthly_post_read_cap)
    if (usage.post_reads >= usage.cap) {
      warnings.push('The monthly Post-read cap is spent; reads stay blocked until the month changes.')
    }
    return {
      ok: true,
      state,
      usage,
      events: await this.events.stats(),
      pricing: this.config.pricing,
      warnings,
    }
  }

  /**
   * Start an authorization, or report the one already waiting.
   * @param timeoutS - how long the loopback listener stays open, 30–300 seconds.
   * @returns the URL to open, or the settled connection when one already exists.
   * @throws {XstError} `XST_CONFIG_MISSING` without a client id.
   */
  async connect(timeoutS = DEFAULT_AUTH_TIMEOUT_MS / 1000): Promise<ConnectOutcome> {
    if (this.config.client_id === '') {
      throw new XstError('XST_CONFIG_MISSING', 'client_id is empty: set the X app client id in the plugin config.', {
        field: 'client_id',
      })
    }
    const current = await this.currentRecord()
    if (current !== undefined && !this.refreshRejected) {
      const state = await this.state()
      if (state.status === 'connected') return state
    }
    const resumed = this.pending
    if (resumed !== undefined && !resumed.settled && resumed.expiresAt.getTime() > Date.now()) {
      return {
        status: 'pending',
        authorize_url: resumed.authorizeUrl,
        redirect_uri: resumed.redirectUri,
        expires_at: resumed.expiresAt.toISOString(),
        notice: 'Authorization is still waiting for the browser; open the URL below to finish it.',
      }
    }
    const timeoutMs = Math.min(Math.max(timeoutS, 30), 300) * 1000
    const pkce = createPkce()
    const state = createState()
    const server = await waitForCallback({ port: this.config.callback_port, expectedState: state, timeoutMs })
    const authorizeUrl = buildAuthorizeUrl({
      endpoint: authorizeEndpoint(this.config),
      clientId: this.config.client_id,
      redirectUri: server.redirectUri,
      state,
      challenge: pkce.challenge,
      scopes: OAUTH_SCOPES,
    })
    const pending: PendingAuth = {
      state,
      verifier: pkce.verifier,
      authorizeUrl,
      redirectUri: server.redirectUri,
      expiresAt: server.expiresAt,
      settled: false,
      close: server.close,
    }
    this.pending = pending
    void this.settleAuthorization(pending, server.wait)
    return {
      status: 'pending',
      authorize_url: authorizeUrl,
      redirect_uri: server.redirectUri,
      expires_at: server.expiresAt.toISOString(),
      notice: `Open the URL to grant access; this listener answers on ${server.redirectUri} for ${String(Math.round(timeoutMs / 1000))} seconds.`,
    }
  }

  /**
   * Forget the grant. The Mock switch, the prices and the config survive.
   *
   * Spend already incurred is a fact and stays on the books by default: only
   * `resetUsage` clears the month's counters, and only when the caller asks.
   * @param keepEvents - leave the activity log in place.
   * @param resetUsage - zero the month's Post/User read counters and spend.
   * @returns the new state and whether history and usage survived.
   */
  async disconnect(
    keepEvents = true,
    resetUsage = false,
  ): Promise<{ state: ConnectionState; events_kept: boolean; usage_kept: boolean }> {
    this.pending?.settled === true ? undefined : await this.pending?.close()
    this.pending = undefined
    this.accountCache = undefined
    this.refreshRejected = false
    this.disconnectReason = 'user'
    await this.auth.clear()
    if (resetUsage) await this.usage.reset()
    if (!keepEvents) await this.events.clear()
    await this.events.append({
      kind: 'read',
      status: 'ok',
      query: 'disconnect',
      summary: keepEvents ? 'Disconnected the account; history kept.' : 'Disconnected the account; history cleared.',
      costEstimate: { usd: 0, breakdown: [] },
      mock: this.config.mock,
    })
    return { state: await this.state(), events_kept: keepEvents, usage_kept: !resetUsage }
  }

  /**
   * The authenticated account, cached for ten minutes.
   * @param refresh - spend a request even when the cache is warm.
   * @param userFields - extra `user.fields` for the call.
   * @returns the account and what the call cost, or `undefined` when disconnected.
   */
  async me(
    refresh = false,
    userFields?: readonly string[],
  ): Promise<{ account: AccountSummary | undefined; cost_estimate: CostEstimate; cached: boolean }> {
    if ((await this.currentRecord()) === undefined) {
      return { account: undefined, cost_estimate: { usd: 0, breakdown: [] }, cached: false }
    }
    const cached = this.accountCache
    if (!refresh && cached !== undefined && Date.now() - cached.at < ACCOUNT_TTL_MS) {
      return { account: cached.account, cost_estimate: { usd: 0, breakdown: [] }, cached: true }
    }
    const before = await this.usage.snapshot()
    // A user read is outside the Post-read cap: it is billed per call instead.
    this.assertReadBudget(before.post_reads, 0)
    const account = await this.api.me(userFields)
    const estimate = userEstimate(1, this.config.pricing)
    await this.usage.record({ postReads: 0, userReads: 1, usd: estimate.usd, ids: [] })
    await this.auth.saveAccount(account)
    this.accountCache = { account, at: Date.now() }
    await this.events.append({
      kind: 'read',
      status: 'ok',
      query: 'users/me',
      userIds: [account.id],
      summary: `Read the account @${account.username}.`,
      costEstimate: estimate,
      mock: this.config.mock,
    })
    return { account, cost_estimate: estimate, cached: false }
  }

  /**
   * Recent search.
   * @param input - text, page size, ordering and cursor.
   * @returns the page and its price.
   */
  async search(input: {
    query: string
    maxResults: number
    sortOrder: 'recency' | 'relevancy'
    nextToken?: string
  }): Promise<ReadOutcome> {
    await this.requireConnected()
    const text = input.query.trim()
    if (text === '') throw new XstError('XST_INVALID_INPUT', 'query must not be empty', { field: 'query' })
    if (this.config.log_query) this.ctx.logger.info('x-studio search: %s', text)
    const before = await this.usage.snapshot()
    this.assertReadBudget(before.post_reads, input.maxResults)
    const page = await this.api.searchRecent({
      query: text,
      maxResults: input.maxResults,
      sortOrder: input.sortOrder,
      ...(input.nextToken === undefined ? {} : { nextToken: input.nextToken }),
    })
    const estimate = await this.chargeReads('standard', page, { estimatedBefore: input.maxResults })
    await this.events.append({
      kind: 'search',
      status: 'ok',
      query: text,
      tweetIds: page.ids.slice(0, 100),
      summary: `Searched X for "${truncate(text, 120)}" and read ${String(page.tweets.length)} posts.`,
      costEstimate: estimate,
      mock: this.config.mock,
    })
    return {
      tweets: page.tweets,
      ...(page.nextToken === undefined ? {} : { next_token: page.nextToken }),
      cost_estimate: estimate,
      pricing_tier: 'standard',
    }
  }

  /**
   * Posts written by one user, or by the account itself.
   * @param input - target, page size and exclusions.
   * @returns the page, the resolved user and the price.
   */
  async userTweets(input: {
    username?: string
    userId?: string
    me?: boolean
    maxResults: number
    excludeReplies: boolean
    excludeReposts: boolean
    paginationToken?: string
  }): Promise<ReadOutcome> {
    await this.requireConnected()
    const handles = [input.username?.trim(), input.userId?.trim()].filter(
      (value): value is string => value !== undefined && value !== '',
    )
    let target: AccountSummary
    let tier: PricingTier
    let label: string
    let lookup: CostEstimate | undefined
    if (input.me === true) {
      const account = await this.ensureAccount()
      target = account
      tier = 'owned'
      label = 'users/me/tweets'
    } else if (handles.length === 0) {
      throw new XstError('XST_INVALID_INPUT', 'pass me: true, or a username, or a user_id', { field: 'me' })
    } else if (handles.length > 1) {
      throw new XstError('XST_INVALID_INPUT', 'pass either username or user_id, not both', { field: 'username' })
    } else {
      const handle = input.username?.trim()
      if (handle !== undefined && handle !== '') {
        const resolved = await this.lookupUser(handle)
        target = resolved.account
        lookup = resolved.cost
        label = `users/${target.username}/tweets`
      } else {
        target = { id: input.userId!.trim(), username: '', name: '' }
        label = `users/${target.id}/tweets`
      }
      tier = 'standard'
    }
    const before = await this.usage.snapshot()
    this.assertReadBudget(before.post_reads, input.maxResults)
    const page = await this.api.userTweets({
      userId: target.id,
      maxResults: input.maxResults,
      excludeReplies: input.excludeReplies,
      excludeReposts: input.excludeReposts,
      ...(input.paginationToken === undefined ? {} : { paginationToken: input.paginationToken }),
      ...(tier === 'owned' ? { me: true } : {}),
    })
    const estimate = await this.chargeReads(tier, page, {
      estimatedBefore: input.maxResults,
      ...(lookup === undefined ? {} : { base: lookup }),
    })
    await this.events.append({
      kind: 'read',
      status: 'ok',
      query: label,
      userIds: [target.id],
      tweetIds: page.ids.slice(0, 100),
      summary: `Read ${String(page.tweets.length)} posts from ${label}.`,
      costEstimate: estimate,
      mock: this.config.mock,
    })
    return {
      tweets: page.tweets,
      ...(page.nextToken === undefined ? {} : { next_token: page.nextToken }),
      cost_estimate: estimate,
      ...(target.username === '' && tier !== 'owned' ? {} : { user: target }),
      pricing_tier: tier,
    }
  }

  /**
   * The account's own home timeline, billed at the owned-post price.
   * @param input - page size, exclusions and cursor.
   * @returns the page and its price.
   */
  async timeline(input: {
    maxResults: number
    excludeReplies: boolean
    excludeReposts: boolean
    paginationToken?: string
  }): Promise<ReadOutcome> {
    await this.requireConnected()
    const account = await this.ensureAccount()
    const before = await this.usage.snapshot()
    this.assertReadBudget(before.post_reads, input.maxResults)
    const page = await this.api.homeTimeline({
      userId: account.id,
      maxResults: input.maxResults,
      excludeReplies: input.excludeReplies,
      excludeReposts: input.excludeReposts,
      ...(input.paginationToken === undefined ? {} : { paginationToken: input.paginationToken }),
      me: true,
    })
    const estimate = await this.chargeReads('owned', page, { estimatedBefore: input.maxResults })
    await this.events.append({
      kind: 'read',
      status: 'ok',
      query: 'timeline/own',
      userIds: [account.id],
      tweetIds: page.ids.slice(0, 100),
      summary: `Pulled ${String(page.tweets.length)} posts from the home timeline.`,
      costEstimate: estimate,
      mock: this.config.mock,
    })
    return {
      tweets: page.tweets,
      ...(page.nextToken === undefined ? {} : { next_token: page.nextToken }),
      cost_estimate: estimate,
      user: account,
      pricing_tier: 'owned',
    }
  }

  /**
   * Write one post, through the cost gate and the approval gate.
   *
   * The order is the contract's: not connected, then the URL surcharge gate,
   * then approval, then the request. A blocked post still leaves an `error`
   * event so the panel shows why nothing was sent.
   *
   * The approval gate fails closed: with `post_approval` on, a write is sent
   * only after the approval surface answered `allowed-once` (tool path) or the
   * human confirmed in the panel (`confirmed: true`, Remote path). A missing
   * answering surface is a refusal, never a silent skip.
   * @param input - text, optional reply/quote target, the cost acknowledgement, and the panel confirmation.
   * @param exec - tool identity for approval; omitted by the panel path.
   * @returns the created post, what it cost, and how it was authorized.
   */
  async post(
    input: { text: string; replyTo?: string; quoteOf?: string; confirmCost?: boolean; confirmed?: boolean },
    exec?: ApprovalContext,
  ): Promise<PostOutcome> {
    const text = input.text.trim()
    if (text === '') throw new XstError('XST_INVALID_INPUT', 'text must not be empty', { field: 'text' })
    if (text.length > POST_MAX_CHARS) {
      throw new XstError('XST_INVALID_INPUT', `text must be ${String(POST_MAX_CHARS)} characters or fewer`, {
        field: 'text',
        length: text.length,
      })
    }
    if (input.replyTo !== undefined && input.quoteOf !== undefined) {
      throw new XstError('XST_INVALID_INPUT', 'reply_to and quote_of are mutually exclusive', { field: 'quote_of' })
    }
    await this.requireConnected()
    const estimate = postEstimate(text, this.config.pricing)
    if (this.config.cost_confirm && estimate.reason === 'url_surcharge' && input.confirmCost !== true) {
      await this.events.append({
        kind: 'error',
        status: 'failed',
        query: 'POST /2/tweets',
        summary: `Post blocked for cost confirmation: a link makes it ${formatUsd(estimate.usd)} instead of ${formatUsd(this.config.pricing.post_create_usd)}.`,
        costEstimate: { usd: 0, breakdown: [] },
        error: {
          code: 'XST_COST_CONFIRMATION_REQUIRED',
          message: 'This post contains a URL and costs the surcharge price; repeat with confirm_cost: true.',
        },
        mock: this.config.mock,
        meta: { estimate_usd: estimate.usd, multiplier: estimate.multiplier ?? null },
      })
      throw new XstError(
        'XST_COST_CONFIRMATION_REQUIRED',
        `Posting a link costs ${formatUsd(estimate.usd)} instead of ${formatUsd(this.config.pricing.post_create_usd)}; repeat with confirm_cost: true to send it.`,
        {
          estimate_usd: estimate.usd,
          reason: 'url_surcharge',
          multiplier: estimate.multiplier,
          retry_with: { confirm_cost: true },
        },
      )
    }
    const approval = await this.askApproval(text, estimate, exec, input.confirmed === true)
    const { tweet, response } = await this.api.createPost({
      text,
      ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
      ...(input.quoteOf === undefined ? {} : { quoteOf: input.quoteOf }),
    })
    const settled = settlePostEstimate(estimate, XApi.urlCount(response), this.config.pricing)
    await this.usage.record({ postReads: 0, usd: settled.usd, ids: [] })
    await this.events.append({
      kind: 'post',
      status: 'ok',
      query: 'POST /2/tweets',
      tweetIds: [tweet.id],
      summary: `Posted "${truncate(text, 80)}" (${formatUsd(settled.usd)}).`,
      costEstimate: settled,
      ...(response.requestId === undefined ? {} : { requestId: response.requestId }),
      mock: this.config.mock,
    })
    return { tweet, cost_estimate: settled, approval }
  }

  /**
   * Read the activity log: the panel's history, filtered and paged.
   * @param query - kind, page size, cursor and text filter.
   * @returns one page plus the month's accounting.
   */
  async activity(query: FeedQuery = {}): Promise<FeedPage & { usage: UsageSnapshot }> {
    const page = await this.events.list(query)
    const usage = await this.usage.publicSnapshot(this.config.pricing.monthly_post_read_cap)
    return { ...page, usage }
  }

  // ------------------------------------------------------------------- Remote

  /**
   * `xStudio/state` — what the panel renders when it opens.
   * @returns the connection state; never a token.
   */
  @Remote('state')
  state(): Promise<ConnectionState> {
    return this.connectionState()
  }

  /**
   * `xStudio/connect` — start an authorization and return at once.
   * @param request - loopback listener lifetime in seconds.
   * @returns the URL to open, or the settled connection.
   */
  @Remote('connect')
  connectRemote(request?: { timeout_s?: number }): Promise<ConnectOutcome> {
    return this.connect(request?.timeout_s)
  }

  /**
   * `xStudio/disconnect` — drop the grant.
   * @param request - keep the activity log.
   * @returns the new state.
   */
  @Remote('disconnect')
  disconnectRemote(request?: { keep_events?: boolean; reset_usage?: boolean }): Promise<ConnectionState> {
    return this.disconnect(request?.keep_events !== false, request?.reset_usage === true).then(result => result.state)
  }

  /**
   * `xStudio/account` — the cached account summary.
   * @param request - spend a request even when the cache is warm.
   * @returns the account, or null when disconnected.
   */
  @Remote('account')
  async accountRemote(request?: { refresh?: boolean }): Promise<AccountSummary | null> {
    const result = await this.me(request?.refresh === true)
    return result.account ?? null
  }

  /**
   * `xStudio/feedList` — one page of the activity log.
   * @param request - filter, page size, cursor and text.
   * @returns the page plus usage.
   */
  @Remote('feedList')
  feedListRemote(request?: FeedQuery): Promise<FeedPage & { usage: UsageSnapshot }> {
    return this.activity(request ?? {})
  }

  /**
   * `xStudio/feedRefresh` — optionally pull the home timeline, then list.
   * @param request - `pull` spends money; `max_results` sizes the pull.
   * @returns the page, usage, and what the pull cost.
   */
  @Remote('feedRefresh')
  async feedRefreshRemote(
    request?: { pull?: boolean; max_results?: number },
  ): Promise<FeedPage & { usage: UsageSnapshot; pulled?: { count: number; cost_estimate: CostEstimate } }> {
    if (request?.pull !== true) return this.activity({})
    this.assertAccess()
    const maxResults = clamp(request.max_results ?? PULL_DEFAULT, 1, 100)
    const read = await this.timeline({
      maxResults,
      excludeReplies: false,
      excludeReposts: false,
    })
    const page = await this.activity({})
    return { ...page, pulled: { count: read.tweets.length, cost_estimate: read.cost_estimate } }
  }

  /**
   * `xStudio/postCreate` — write a post from the panel.
   *
   * There is no open agent turn here, so the approval gateway cannot be asked:
   * the panel asks the human itself and repeats the call with `confirmed: true`.
   * Without that flag the gate refuses (`XST_APPROVAL_REQUIRED`) — the Remote
   * path may not be a way around the approval switch.
   * @param request - text, optional reply/quote target, and the panel's human confirmation.
   * @returns the post and its price.
   */
  @Remote('postCreate')
  async postCreateRemote(request: {
    text: string
    reply_to?: string
    quote_of?: string
    confirm_cost?: boolean
    confirmed?: boolean
  }): Promise<PostOutcome> {
    this.assertAccess()
    return this.post({
      text: request.text,
      ...(request.reply_to === undefined ? {} : { replyTo: request.reply_to }),
      ...(request.quote_of === undefined ? {} : { quoteOf: request.quote_of }),
      ...(request.confirm_cost === undefined ? {} : { confirmCost: request.confirm_cost }),
      confirmed: request.confirmed === true,
    })
  }

  // ------------------------------------------------------------------ internal

  /**
   * The state the panel renders, refreshing a stale token on the way.
   * @returns the connection state.
   */
  private async connectionState(): Promise<ConnectionState> {
    const mock = this.config.mock
    const pending = this.pending
    if (pending !== undefined && !pending.settled && pending.expiresAt.getTime() > Date.now()) {
      return {
        status: 'pending',
        authorize_url: pending.authorizeUrl,
        redirect_uri: pending.redirectUri,
        expires_at: pending.expiresAt.toISOString(),
        mock,
      }
    }
    const record = await this.currentRecord()
    if (record === undefined) {
      return {
        status: 'disconnected',
        reason: this.config.client_id === '' ? 'missing_client_id' : this.disconnectReason,
        mock,
      }
    }
    const scopes = AuthStore.summary(record).scopes
    if (!scopes.includes('tweet.write')) {
      return {
        status: 'expired',
        reason: 'scope_missing',
        mock,
        ...(record.account === undefined ? {} : { account: record.account }),
      }
    }
    if (this.refreshRejected || AuthStore.isExpired(record)) {
      return {
        status: 'expired',
        reason: 'refresh_rejected',
        mock,
        ...(record.account === undefined ? {} : { account: record.account }),
      }
    }
    return {
      status: 'connected',
      mock,
      ...(record.account === undefined ? {} : { account: record.account }),
      token: AuthStore.summary(record),
    }
  }

  /**
   * Current credential record, refreshing first when the access token is stale.
   * @returns the record, or `undefined` when nothing is stored.
   */
  private async currentRecord(): Promise<AuthRecord | undefined> {
    const record = await this.auth.load()
    if (record === undefined) return undefined
    if (!AuthStore.isExpired(record)) return record
    // X already rejected this grant (`invalid_grant`): every further refresh is
    // a doomed request. Stay expired until the user connects again.
    if (this.refreshRejected) return record
    const refreshed = await this.refresh()
    return refreshed ?? record
  }

  /**
   * Bearer token for one HTTP call; refreshes a stale one first.
   * @returns the token, or `null` when not connected.
   */
  private async accessToken(): Promise<string | null> {
    const record = await this.auth.load()
    if (record === undefined) return null
    if (!AuthStore.isExpired(record)) return record.access_token
    if (this.refreshRejected) return null
    const refreshed = await this.refresh()
    return refreshed?.access_token ?? null
  }

  /**
   * Refresh the grant once, however many callers are waiting.
   * @returns the saved record, or `undefined` when the refresh failed.
   */
  private refresh(): Promise<AuthRecord | undefined> {
    const running = this.refreshRun
    if (running !== undefined) return running
    const run = this.runRefresh()
    this.refreshRun = run
    void run.then(
      () => {
        if (this.refreshRun === run) this.refreshRun = undefined
      },
      () => {
        if (this.refreshRun === run) this.refreshRun = undefined
      },
    )
    return run
  }

  /**
   * The single refresh implementation behind {@link refresh}.
   * @returns the saved record, or `undefined` when there is nothing to refresh with.
   */
  private async runRefresh(): Promise<AuthRecord | undefined> {
    const record = await this.auth.load()
    if (record === undefined || record.refresh_token === undefined) return undefined
    try {
      const response = await refreshAccessToken(this.transport(), this.tokenOptions(), record.refresh_token)
      const saved = await this.auth.save(toTokenSet(response), { mock: record.mock })
      this.refreshRejected = false
      await this.events.append({
        kind: 'read',
        status: 'ok',
        query: 'oauth/refresh',
        summary: 'Refreshed the access token.',
        costEstimate: { usd: 0, breakdown: [] },
        mock: this.config.mock,
      })
      return saved
    } catch (error) {
      // Only a real revocation ends the connection: a 5xx, a timeout or a 429
      // must leave the grant in place and stay retryable, or a flaky minute on
      // X's side would tell the user to reconnect for no reason.
      const failure = asXstError(error, 'XST_X_API_ERROR')
      const revoked = failure.code === 'XST_TOKEN_REVOKED'
      if (revoked) this.refreshRejected = true
      this.ctx.logger.warn(
        'x-studio: token refresh failed (%s%s): %s',
        failure.code,
        revoked ? ', grant revoked' : ', grant kept',
        failure.message,
      )
      await this.events.append({
        kind: 'error',
        status: 'failed',
        query: 'oauth/refresh',
        summary: revoked
          ? 'X rejected the stored grant; reconnect the account.'
          : `A token refresh failed (${failure.code}); the stored grant was kept and will be retried.`,
        costEstimate: { usd: 0, breakdown: [] },
        error: { code: failure.code, message: failure.message },
        mock: this.config.mock,
      })
      return undefined
    }
  }

  /**
   * Finish one authorization attempt in the background.
   * @param pending - the attempt that owns the listener.
   * @param wait - the callback promise.
   */
  private async settleAuthorization(pending: PendingAuth, wait: Promise<CallbackResult>): Promise<void> {
    try {
      const result = await wait
      if (result.timeout) {
        throw new XstError('XST_AUTH_TIMEOUT', 'The browser did not return to the loopback listener in time.', {
          redirect_uri: pending.redirectUri,
        })
      }
      if (result.error !== undefined) {
        throw new XstError('XST_AUTH_DENIED', result.error_description ?? `Authorization was not granted (${result.error}).`, {
          error: result.error,
        })
      }
      if (!stateMatches(pending.state, result.state)) {
        throw new XstError('XST_AUTH_STATE_MISMATCH', 'The callback state does not match this authorization attempt.')
      }
      if (result.code === undefined) {
        throw new XstError('XST_AUTH_DENIED', 'The callback carried no authorization code.')
      }
      const response = await exchangeCode(this.transport(), this.tokenOptions(), {
        code: result.code,
        verifier: pending.verifier,
        redirectUri: pending.redirectUri,
      })
      const saved = await this.auth.save(toTokenSet(response), { mock: this.config.mock })
      this.refreshRejected = false
      this.disconnectReason = 'never'
      const scopes = grantedScopes(response)
      if (!scopes.includes('tweet.write')) {
        this.ctx.logger.warn('x-studio: the grant carries no tweet.write scope; posting stays blocked')
      }
      await this.events.append({
        kind: 'read',
        status: 'ok',
        query: 'oauth',
        summary: `Connected an account (${scopes.join(' ')}).`,
        costEstimate: { usd: 0, breakdown: [] },
        mock: saved.mock,
      })
      await this.refreshAccount()
    } catch (error) {
      const failure = asXstError(error, 'XST_AUTH_DENIED')
      this.ctx.logger.warn('x-studio: authorization failed: %s', failure.message)
      await this.events.append({
        kind: 'error',
        status: 'failed',
        query: 'oauth',
        summary: `Authorization failed: ${failure.message}`,
        costEstimate: { usd: 0, breakdown: [] },
        error: { code: failure.code, message: failure.message },
        mock: this.config.mock,
      })
    } finally {
      pending.settled = true
      if (this.pending === pending) this.pending = undefined
      await pending.close().catch(() => {})
    }
  }

  /**
   * Read the connected account once and cache it.
   * @returns the account.
   * @throws {XstError} `XST_NOT_CONNECTED` when there is no usable grant.
   */
  private async ensureAccount(): Promise<AccountSummary> {
    const cached = this.accountCache
    if (cached !== undefined && Date.now() - cached.at < ACCOUNT_TTL_MS) return cached.account
    const record = await this.requireConnected()
    if (record.account !== undefined) {
      this.accountCache = { account: record.account, at: Date.now() }
      return record.account
    }
    const account = await this.api.me()
    await this.auth.saveAccount(account)
    this.accountCache = { account, at: Date.now() }
    return account
  }

  /**
   * Best-effort account read after a successful connection.
   */
  private async refreshAccount(): Promise<void> {
    try {
      await this.me(true)
    } catch (error) {
      this.ctx.logger.warn('x-studio: cannot read the account right now: %s', asXstError(error).message)
    }
  }

  /**
   * Resolve a handle to an account, billed as one user read.
   * @param username - handle with or without `@`.
   * @returns the account and what resolving it cost.
   */
  private async lookupUser(username: string): Promise<{ account: AccountSummary; cost: CostEstimate }> {
    const before = await this.usage.snapshot()
    this.assertReadBudget(before.post_reads, 0)
    const account = await this.api.userByUsername(username)
    const cost = userEstimate(1, this.config.pricing)
    await this.usage.record({ postReads: 0, userReads: 1, usd: cost.usd, ids: [] })
    return { account, cost }
  }

  /**
   * Charge one page of reads, honouring the UTC-day dedupe rule.
   * @param tier - owned or standard post price.
   * @param page - the page just read.
   * @param options - how many resources the request asked for.
   * @returns the settled estimate.
   */
  private async chargeReads(
    tier: PricingTier,
    page: TweetPage,
    options: { estimatedBefore?: number; base?: CostEstimate } = {},
  ): Promise<CostEstimate> {
    const dayKey = utcDayKey()
    const seen = await this.usage.seen()
    const { estimate, billableIds } = dedupedReadEstimate(tier, page.ids, seen, dayKey, this.config.pricing)
    const counted = options.estimatedBefore === undefined
      ? estimate
      : { ...estimate, estimated_before: options.estimatedBefore, ...(estimate.usd === 0 ? { usd: 0 } : {}) }
    // The month's Post-read count must equal the posts actually billed, or the
    // cap and the bill drift apart once the 24-hour dedupe kicks in.
    await this.usage.record({ postReads: billableIds.length, usd: counted.usd, ids: page.ids, dayKey })
    return options.base === undefined ? counted : mergeEstimates(options.base, counted)
  }

  /**
   * Refuse a read that would cross the monthly Post-read cap.
   * @param used - post reads already spent this month.
   * @param requested - post reads this call may consume.
   * @throws {XstError} `XST_MONTHLY_CAP_REACHED` when the call would cross it.
   */
  private assertReadBudget(used: number, requested: number): void {
    const cap = this.config.pricing.monthly_post_read_cap
    if (withinMonthlyCap(used, this.config.pricing, this.config.override_monthly_cap, requested)) return
    throw new XstError(
      'XST_MONTHLY_CAP_REACHED',
      `This read would pass the monthly cap of ${String(cap)} Post reads (${String(used)} used); set override_monthly_cap to continue.`,
      { cap, used },
    )
  }

  /**
   * Require a usable grant.
   * @returns the current record.
   * @throws {XstError} `XST_NOT_CONNECTED` when nothing is stored.
   */
  private async requireConnected(): Promise<AuthRecord> {
    const record = await this.currentRecord()
    if (record === undefined) {
      throw new XstError('XST_NOT_CONNECTED', 'No X account is connected.', {
        hint: 'Run xst_connect, or open the X Studio panel and connect an account.',
      })
    }
    return record
  }

  /**
   * Ask the human to approve one write, or refuse it.
   *
   * Three outcomes, in the order the answering surfaces exist: the approval
   * surface answered (`allowed-once`), the operator turned the gate off
   * (`disabled`), or the human confirmed in the panel (`panel-confirmed`, which
   * requires `confirmed: true` on the call). Everything else is refused: a
   * write must never be sent because nobody could be asked.
   * @param text - the post body, for the reason line.
   * @param estimate - the price the human is approving.
   * @param exec - tool identity; absent for the panel path.
   * @param confirmed - the panel recorded a human confirmation for this call.
   * @returns how the write was authorized.
   * @throws {XstError} `XST_APPROVAL_REJECTED` when the answer was not `allowed-once`.
   * @throws {XstError} `XST_APPROVAL_REQUIRED` when there was no surface to ask and no confirmation.
   */
  private async askApproval(
    text: string,
    estimate: CostEstimate,
    exec: ApprovalContext | undefined,
    confirmed: boolean,
  ): Promise<PostApproval> {
    if (!this.config.post_approval) return 'disabled'
    const approval = this.ctx.get('approval')
    const askable = exec !== undefined && exec.agent !== undefined && approval !== undefined
    if (!askable) {
      if (confirmed) return 'panel-confirmed'
      await this.events.append({
        kind: 'error',
        status: 'failed',
        query: 'POST /2/tweets',
        summary: 'Post not sent: no approval surface could answer and the panel did not confirm it.',
        costEstimate: { usd: 0, breakdown: [] },
        error: {
          code: 'XST_APPROVAL_REQUIRED',
          message: 'This write needs a human confirmation and none was recorded for it.',
        },
        mock: this.config.mock,
      })
      throw new XstError(
        'XST_APPROVAL_REQUIRED',
        'A human must approve this post before it is sent.',
        { reason: 'no_approval_surface', retry_with: { confirmed: true } },
      )
    }
    const reason = `Post to X: "${truncate(text, 120)}" (${formatUsd(estimate.usd)})`
    let outcome: string
    try {
      outcome = await approval.request({
        agent: exec.agent as never,
        toolName: 'xst_post',
        callId: exec.callId as never,
        reason,
        signal: exec.signal,
      })
    } catch (error) {
      const failure = asXstError(error, 'XST_APPROVAL_REJECTED')
      this.ctx.logger.warn('x-studio: approval request failed: %s', failure.message)
      outcome = 'unavailable'
    }
    if (outcome === 'allowed-once') return 'allowed-once'
    await this.events.append({
      kind: 'error',
      status: 'failed',
      query: 'POST /2/tweets',
      summary: `Post not sent: approval was ${outcome}.`,
      costEstimate: { usd: 0, breakdown: [] },
      error: { code: 'XST_APPROVAL_REJECTED', message: `Approval outcome: ${outcome}` },
      mock: this.config.mock,
    })
    throw new XstError('XST_APPROVAL_REJECTED', `The post was not approved (${outcome}).`, { outcome })
  }

  /**
   * Refuse a mutating Remote call unless access control says yes.
   *
   * Fail closed: a Host without the access service has no one who could check
   * the caller, so a write from a Remote surface is refused rather than trusted.
   * @throws {XstError} `XST_ACCESS_DENIED` when the service is absent or says no.
   */
  private assertAccess(): void {
    const access = this.ctx.get('remoteAccess')
    if (access === undefined) {
      throw new XstError('XST_ACCESS_DENIED', 'This Host does not expose remote access control, so remote writes are refused.', {
        resource: 'global',
        reason: 'no_access_service',
      })
    }
    if (access.allows({ kind: 'global' })) return
    throw new XstError('XST_ACCESS_DENIED', 'This connection may not change Host state.', { resource: 'global' })
  }

  /**
   * Token-endpoint form transport backed by the same HTTP client.
   * @returns the transport.
   */
  private transport(): TokenTransport {
    return {
      form: <T>(url: string, params: Record<string, string>, basic?: { clientId: string; clientSecret: string }) =>
        this.http.form<T>(url, params, basic),
    }
  }

  /**
   * Token endpoint coordinates.
   * @returns the URL and the client credentials.
   */
  private tokenOptions(): { tokenUrl: string; clientId: string; clientSecret?: string } {
    return {
      tokenUrl: `${this.config.base_url}/2/oauth2/token`,
      clientId: this.config.client_id,
      ...(this.config.client_secret === '' ? {} : { clientSecret: this.config.client_secret }),
    }
  }

  /**
   * Start the offline Mock X server next to the plugin when asked.
   */
  private startMock(): void {
    const here = dirname(fileURLToPath(import.meta.url))
    const script = join(here, 'mock', 'x-server.mjs')
    if (!existsSync(script)) {
      this.ctx.logger.warn('x-studio: mock_autostart is on but %s is missing; start the Mock server yourself', script)
      return
    }
    const url = new URL(this.config.mock_base_url)
    const child = spawn(process.execPath, [script, '--port', url.port === '' ? '56132' : url.port], {
      stdio: 'ignore',
    })
    child.unref()
    this.mockChild = child
    this.ctx.effect(() => () => {
      this.mockChild?.kill()
      this.mockChild = undefined
    })
    this.ctx.logger.info('x-studio: Mock X server started at %s', this.config.mock_base_url)
  }
}

/**
 * Convert one token response into the stored bundle.
 * @param response - token payload.
 * @returns the token set.
 */
function toTokenSet(response: TokenResponse): TokenSet {
  const tokens: TokenSet = {
    accessToken: response.access_token,
    tokenType: response.token_type,
    scope: response.scope ?? '',
    expiresAt: Date.now() + Math.max(0, response.expires_in) * 1000,
  }
  if (response.refresh_token !== undefined && response.refresh_token !== '') tokens.refreshToken = response.refresh_token
  return tokens
}

/**
 * Clamp an integer into a range.
 * @param value - candidate.
 * @param min - lower bound.
 * @param max - upper bound.
 * @returns the clamped integer.
 */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(Math.trunc(value), min), max)
}

/**
 * Shorten text for an event summary.
 * @param text - source text.
 * @param max - maximum length.
 * @returns the shortened text.
 */
function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/**
 * Three-decimal USD for human-facing strings.
 * @param value - amount.
 * @returns the display string.
 */
function formatUsd(value: number): string {
  return `$${value.toFixed(3)}`
}

/** Config schema re-export so the Loader can resolve the plugin's settings face. */
export const Config = ConfigSchema

/** Plugin name, for callers that log it. */
export const name = PLUGIN_NAME

export default XStudio
