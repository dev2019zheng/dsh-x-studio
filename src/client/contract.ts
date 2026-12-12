/**
 * The client half of the `xStudio` Remote contract: request/result shapes, the
 * error vocabulary the Host throws, and the formatting both surfaces share.
 *
 * These types mirror docs/api-contract.md §3 and reuse the Host's own shared
 * types where they exist, so a Host-side rename breaks the client typecheck
 * instead of the panel at runtime. Only types cross that boundary: the client
 * bundle never imports Host code.
 * @module dsh-x-studio/client/contract
 */

import type {
  AccountSummary,
  ConnectionState,
  CostEstimate,
  EventKind,
  EventRecord,
  FeedPage,
  Pricing,
  PricingUnit,
  TokenSummary,
  TweetSummary,
  UsageSnapshot,
} from '../shared/types.ts'
import type { XstErrorCode, XstErrorShape } from '../shared/errors.ts'

export type {
  AccountSummary,
  ConnectionState,
  CostEstimate,
  EventKind,
  EventRecord,
  FeedPage,
  Pricing,
  PricingUnit,
  TokenSummary,
  TweetSummary,
  UsageSnapshot,
}
export type { XstErrorCode, XstErrorShape }

/** Prices the Host ships with (docs/api-contract.md §5); the card displays them read-only. */
export interface DefaultPrices {
  owned_post_read_usd: number
  post_read_usd: number
  user_read_usd: number
  post_create_usd: number
  post_create_with_url_usd: number
  post_delete_usd: number
  media_metadata_usd: number
  monthly_post_read_cap: number
}

/** Contract defaults; an operator override lives in the plugin config, not here. */
export const DEFAULT_PRICES: DefaultPrices = {
  owned_post_read_usd: 0.001,
  post_read_usd: 0.005,
  user_read_usd: 0.01,
  post_create_usd: 0.015,
  post_create_with_url_usd: 0.2,
  post_delete_usd: 0.01,
  media_metadata_usd: 0.005,
  monthly_post_read_cap: 3_000_000,
}

/** The URL surcharge multiplier the X price list implies. */
export const URL_SURCHARGE_MULTIPLIER = 13.33

/** Panel filter: every event kind the feed stores, or all of them. */
export type FeedFilterKind = EventKind | 'all'

/** `feedList` request (docs/api-contract.md §3). */
export interface FeedListRequest {
  kind?: FeedFilterKind
  limit?: number
  before?: string
  q?: string
}

/** One page of the activity feed plus the month's read accounting. */
export type FeedListResult = FeedPage & { usage?: UsageSnapshot }

/** `feedRefresh` request; `pull` is what spends money. */
export interface FeedRefreshRequest {
  pull?: boolean
  max_results?: number
}

/** `feedRefresh` result: the local page, plus what a pull cost when one ran. */
export type FeedRefreshResult = FeedPage & {
  usage?: UsageSnapshot
  pulled?: { count: number; cost_estimate: CostEstimate }
}

/** `connect` request; the Host blocks until the loopback callback settles or the timeout runs out. */
export interface ConnectRequest {
  timeout_s?: number
}

/** Token facts a connected state carries; never the token itself. */
export type ConnectedToken = Extract<ConnectionState, { status: 'connected' }>['token']

/** `connect` result: the authorization the browser must open, or a settled connection. */
export type ConnectResult =
  | { status: 'pending'; authorize_url: string; redirect_uri: string; expires_at: string }
  | Extract<ConnectionState, { status: 'connected' }>

/** `disconnect` request. */
export interface DisconnectRequest {
  keep_events?: boolean
}

/** `account` request. */
export interface AccountRequest {
  refresh?: boolean
}

/** `postCreate` request: the panel does not post, tools do; kept for a complete surface. */
export interface PostCreateRequest {
  text: string
  reply_to?: string
  quote_of?: string
  confirm_cost?: boolean
  /** The human confirmed inside the panel, so the Host skips its approval card. */
  confirmed?: boolean
}

/** `postCreate` result. */
export interface PostCreateResult {
  tweet: { id: string; url: string; text: string }
  cost_estimate: CostEstimate
  /**
   * How the Host admitted the write: `allowed-once` when the approval gate let a
   * single call through, `panel-confirmed` when a human confirmed inside the
   * panel (`confirmed: true`), `disabled` when the gate is switched off.
   */
  approval: 'allowed-once' | 'panel-confirmed' | 'disabled'
}

/**
 * The seven generated methods of the `xStudio` namespace, as the gateway
 * installs them on `ctx.remote['xStudio']`.
 */
export interface XStudioRemote {
  state(signal?: AbortSignal): Promise<ConnectionState>
  connect(request?: ConnectRequest, signal?: AbortSignal): Promise<ConnectResult>
  disconnect(request?: DisconnectRequest, signal?: AbortSignal): Promise<ConnectionState>
  account(request?: AccountRequest, signal?: AbortSignal): Promise<AccountSummary | null>
  feedList(request?: FeedListRequest, signal?: AbortSignal): Promise<FeedListResult>
  feedRefresh(request?: FeedRefreshRequest, signal?: AbortSignal): Promise<FeedRefreshResult>
  postCreate(request: PostCreateRequest, signal?: AbortSignal): Promise<PostCreateResult>
}

/** The user-facing state the settings form writes; only the keys this card edits. */
export interface XStudioConfig {
  client_id?: string
  callback_port?: number
  mock?: boolean
  post_approval?: boolean
  cost_confirm?: boolean
  /**
   * Name of the environment variable the Host reads a client secret from.
   * Read-only here: the value itself never leaves the Host, so this card can
   * only name the variable in a hint.
   */
  client_secret_env?: string
  /** Price overrides; a missing field falls back to {@link DEFAULT_PRICES}. */
  pricing?: Partial<Pricing>
}

/** Which configured field holds each billable unit's price. */
export const PRICE_FIELD: Readonly<Record<PricingUnit, keyof Pricing>> = {
  owned_post_read: 'owned_post_read_usd',
  post_read: 'post_read_usd',
  user_read: 'user_read_usd',
  post_create: 'post_create_usd',
  post_create_with_url: 'post_create_with_url_usd',
  post_delete: 'post_delete_usd',
  media_metadata: 'media_metadata_usd',
}

/** Wire name of the Host plugin entry, which is also its settings namespace. */
export const SETTINGS_NAMESPACE = 'x-studio'

/** Copy namespace of this client half. */
export const LOCALE_NAMESPACE = 'xStudio'

/** Main-panel key, sidebar entry id and settings section id stay equal by design. */
export const PANEL_ID = 'x-studio'


/**
 * How many events the Host keeps. The panel only names this bound in the footer
 * when the Host reports that records were already evicted.
 */
export const LOCAL_LOG_LIMIT = 2000

/** X web status URL for one post id. */
export function tweetUrl(id: string): string {
  return `https://x.com/i/web/status/${id}`
}

/** X profile URL for one handle. */
export function profileUrl(username: string): string {
  return `https://x.com/${username}`
}

/** Money as the contract renders it: three decimals, no locale grouping. */
export function usd(value: number): string {
  if (!Number.isFinite(value)) return '0.000'
  return value.toFixed(3)
}

/** Counts as compact integers ("1,284,001"); panel budgets stay plain numbers. */
export function count(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0'
}

/** A stored ISO timestamp as epoch ms, or null when the Host sent something else. */
export function epochOf(iso: string | undefined): number | null {
  if (iso === undefined) return null
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : null
}

function isErrorShape(value: unknown): value is XstErrorShape {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { code?: unknown; message?: unknown; retryable?: unknown }
  return typeof candidate.code === 'string'
    && typeof candidate.message === 'string'
    && typeof candidate.retryable === 'boolean'
}

/**
 * Read the contract shape out of anything the gateway rejected with.
 *
 * Generated Remote methods reject with an Error carrying `toJSON()` and a
 * `code`; a transport failure rejects with something else. Both become a
 * {@link XstErrorShape} so the panel never renders "[object Object]".
 * @param error - whatever the rejected promise produced.
 * @returns the shape, or a generic shape built from the thrown message.
 */
export function xstErrorOf(error: unknown): XstErrorShape {
  if (typeof error === 'object' && error !== null) {
    const shaped = error as { toJSON?: unknown; code?: unknown; message?: unknown }
    if (typeof shaped.toJSON === 'function') {
      try {
        const json: unknown = (shaped.toJSON as () => unknown)()
        if (isErrorShape(json)) return json
      } catch {
        // A toJSON that throws is still an error worth reporting; fall through.
      }
    }
    if (isErrorShape(shaped)) return shaped
    if (typeof shaped.code === 'string' && typeof shaped.message === 'string') {
      const retryable = (shaped as { retryable?: unknown }).retryable
      return { code: shaped.code as XstErrorCode, message: shaped.message, retryable: retryable === true }
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return { code: 'XST_NETWORK', message, retryable: true }
}
