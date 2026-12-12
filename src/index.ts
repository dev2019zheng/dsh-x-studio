/**
 * `dsh-x-studio` plugin entry.
 *
 * The Host half is one Cordis service: it owns the X token, the priced calls,
 * the activity log and the `xStudio` Remote namespace that the panel talks to,
 * and it registers the nine `xst_*` tools. The Client half ships separately as
 * `lib/client.js` (see the `dsh.client` block in package.json) and reaches the
 * Host only through that namespace.
 *
 * Load it from a profile layer:
 *
 * ```yaml
 * - insert:
 *     - id: x-studio
 *       name: dsh-x-studio
 * ```
 * @module dsh-x-studio
 */

export { default } from './service.ts'
export { Config, SERVICE_KEY, USER_AGENT, XStudio } from './service.ts'
export type { ApprovalContext, ConnectOutcome, PostOutcome, ReadOutcome, StatusReport } from './service.ts'
export type {
  AccountSummary,
  ConnectionState,
  CostEstimate,
  CostLine,
  CreatedTweet,
  EventKind,
  EventRecord,
  EventStatus,
  FeedPage,
  FeedQuery,
  Pricing,
  PricingTier,
  PricingUnit,
  TokenSummary,
  TweetSummary,
  UsageSnapshot,
} from './shared/types.ts'
export { XstError, asXstError, isXstError, xstError } from './shared/errors.ts'
export type { XstErrorCode, XstErrorShape } from './shared/errors.ts'
