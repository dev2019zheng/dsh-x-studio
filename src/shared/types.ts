/**
 * Domain types shared by the Host service, the tools and the Remote contract.
 *
 * Every field is snake_case except the Remote method names, matching
 * docs/api-contract.md §1 and the X API itself.
 * @module dsh-x-studio/shared/types
 */

import type { JsonValue, XstErrorCode } from './errors.ts'

/** Billable units and their contract prices (docs/api-contract.md §5). */
export type PricingUnit =
  | 'owned_post_read'
  | 'post_read'
  | 'user_read'
  | 'post_create'
  | 'post_create_with_url'
  | 'post_delete'
  | 'media_metadata'

/** Configured unit prices; every default is the public X pay-per-use number. */
export interface Pricing {
  owned_post_read_usd: number
  post_read_usd: number
  user_read_usd: number
  post_create_usd: number
  post_create_with_url_usd: number
  post_delete_usd: number
  media_metadata_usd: number
  monthly_post_read_cap: number
}

/** One priced line. */
export interface CostLine {
  unit: PricingUnit
  count: number
  unit_usd: number
}

/** Cost of one call, before and after the response is known. */
export interface CostEstimate {
  usd: number
  breakdown: CostLine[]
  estimated_before?: number
  corrected?: boolean
  deduped?: string[]
  reason?: 'url_surcharge'
  multiplier?: number
}

/** Which price list a read used. */
export type PricingTier = 'owned' | 'standard'

/** Event kinds persisted in `events.json`. */
export type EventKind = 'post' | 'search' | 'read' | 'error'

/** Terminal status of one recorded operation. */
export type EventStatus = 'ok' | 'failed' | 'pending'

/** One persisted activity record (docs/api-contract.md §6). */
export interface EventRecord {
  id: string
  seq: number
  kind: EventKind
  created_at: string
  ok: boolean
  status: EventStatus
  query?: string
  tweet_ids?: string[]
  user_ids?: string[]
  summary: string
  cost_estimate: CostEstimate
  error?: { code: XstErrorCode; message: string; retry_after_ms?: number }
  request_id?: string
  mock?: boolean
  meta?: Record<string, JsonValue>
}

/** Feed filter accepted by both `xst_activity` and `xStudio/feedList`. */
export interface FeedQuery {
  kind?: EventKind | 'all'
  limit?: number
  before?: string
  q?: string
}

/** One page of the activity feed. */
export interface FeedPage {
  items: EventRecord[]
  next_cursor: string | null
  total: number
  /**
   * Sum of `cost_estimate.usd` over the returned page only, not the whole log;
   * the panel footer labels it as a page total.
   */
  cost_total_usd: number
  /** Events evicted by the retention cap so far; non-zero means history is partial. */
  dropped: number
}

/** Monthly read accounting. */
export interface UsageSnapshot {
  month: string
  post_reads: number
  /** User resources read this month (billed separately, outside the Post cap). */
  user_reads: number
  usd: number
  cap: number
}

/** Public account summary; never carries a token. */
export interface AccountSummary {
  id: string
  username: string
  name: string
  avatar_url?: string
  protected?: boolean
}

/** Token facts that are safe to send to a panel. */
export interface TokenSummary {
  expires_at: string
  scopes: string[]
  has_refresh_token: boolean
}

/** Connection state machine exposed to the panel (docs/api-contract.md §3.1). */
export type ConnectionState =
  | { status: 'disconnected'; reason: 'never' | 'user' | 'revoked' | 'missing_client_id'; mock: boolean }
  | { status: 'pending'; authorize_url: string; redirect_uri: string; expires_at: string; mock: boolean }
  | { status: 'connected'; mock: boolean; account?: AccountSummary; token: TokenSummary }
  | { status: 'expired'; mock: boolean; reason: 'refresh_rejected' | 'scope_missing'; account?: AccountSummary }

/** One post as returned by the read endpoints. */
export interface TweetSummary {
  id: string
  text: string
  created_at?: string
  author?: { id: string; username?: string }
  url: string
}

/** A post the caller created. */
export interface CreatedTweet {
  id: string
  url: string
  text: string
}
