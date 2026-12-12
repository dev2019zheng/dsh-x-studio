/**
 * Pricing: the single place where a billable action becomes a USD number.
 *
 * Call sites (tools, Remote methods) only report how many resources came back
 * and which price list applied; every rounding, surcharge and dedupe decision
 * lives here so it can be unit-tested without a network or a token
 * (docs/api-contract.md §5).
 * @module dsh-x-studio/x/cost
 */

import { DEFAULT_PRICING } from '../config.ts'
import type { CostEstimate, CostLine, Pricing, PricingTier, PricingUnit } from '../shared/types.ts'

/** A URL makes a post cost 13.3x; the contract regex is fixed. */
export const URL_PATTERN = /\bhttps?:\/\/|\bwww\./i

/** Base post-create price is the multiplier denominator. */
export function urlMultiplier(pricing: Pricing = DEFAULT_PRICING): number {
  return round2(pricing.post_create_with_url_usd / pricing.post_create_usd)
}

/**
 * Detect a URL in post text.
 * @param text - post body.
 * @returns whether X would attach a link card (and charge the surcharge).
 */
export function containsUrl(text: string): boolean {
  return URL_PATTERN.test(text)
}

/**
 * Round money for display and storage: 3 decimals.
 * @param value - amount in USD.
 * @returns the rounded amount.
 */
export function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/**
 * Round a ratio: 2 decimals.
 * @param value - multiplier.
 * @returns the rounded multiplier.
 */
export function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Price per returned resource for one read tier.
 * @param tier - `owned` uses the owned-read price, `standard` the public one.
 * @param pricing - configured prices.
 * @returns the unit price.
 */
export function readUnitPrice(tier: PricingTier, pricing: Pricing = DEFAULT_PRICING): number {
  return tier === 'owned' ? pricing.owned_post_read_usd : pricing.post_read_usd
}

/**
 * Build one cost line.
 * @param unit - billable unit.
 * @param count - resource count.
 * @param pricing - configured prices.
 * @returns the priced line.
 */
export function costLine(unit: PricingUnit, count: number, pricing: Pricing = DEFAULT_PRICING): CostLine {
  const unitUsd = unit === 'owned_post_read'
    ? pricing.owned_post_read_usd
    : unit === 'post_read'
      ? pricing.post_read_usd
      : unit === 'user_read'
        ? pricing.user_read_usd
        : unit === 'post_create'
          ? pricing.post_create_usd
          : unit === 'post_create_with_url'
            ? pricing.post_create_with_url_usd
            : unit === 'post_delete'
              ? pricing.post_delete_usd
              : pricing.media_metadata_usd
  return { unit, count, unit_usd: unitUsd }
}

/**
 * Fold lines into one estimate.
 * @param lines - priced lines.
 * @param extras - non-price facts (`estimated_before`, `deduped`, `corrected`, ...).
 * @returns the estimate with a 3-decimal total.
 */
export function estimateFrom(lines: readonly CostLine[], extras: Omit<CostEstimate, 'usd' | 'breakdown'> = {}): CostEstimate {
  const estimate: CostEstimate = {
    usd: round3(lines.reduce((sum, line) => sum + line.count * line.unit_usd, 0)),
    breakdown: lines.filter(line => line.count > 0),
  }
  if (extras.estimated_before !== undefined) estimate.estimated_before = round3(extras.estimated_before)
  if (extras.corrected !== undefined) estimate.corrected = extras.corrected
  if (extras.deduped !== undefined && extras.deduped.length > 0) estimate.deduped = extras.deduped
  if (extras.reason !== undefined) estimate.reason = extras.reason
  if (extras.multiplier !== undefined) estimate.multiplier = extras.multiplier
  return estimate
}

/** An estimate that cost nothing. */
export const FREE: CostEstimate = Object.freeze({ usd: 0, breakdown: [] }) as CostEstimate

/**
 * Price a read.
 * @param tier - price list.
 * @param count - returned resource count.
 * @param pricing - configured prices.
 * @param options - `estimatedBefore` is the pre-request upper bound (max_results).
 * @returns the estimate.
 */
export function readEstimate(
  tier: PricingTier,
  count: number,
  pricing: Pricing = DEFAULT_PRICING,
  options: { estimatedBefore?: number } = {},
): CostEstimate {
  const unit: PricingUnit = tier === 'owned' ? 'owned_post_read' : 'post_read'
  const extras: Omit<CostEstimate, 'usd' | 'breakdown'> = {}
  if (options.estimatedBefore !== undefined) extras.estimated_before = options.estimatedBefore
  return estimateFrom([costLine(unit, count, pricing)], extras)
}

/**
 * Price an account lookup.
 * @param count - number of user resources.
 * @param pricing - configured prices.
 * @returns the estimate.
 */
export function userEstimate(count: number, pricing: Pricing = DEFAULT_PRICING): CostEstimate {
  return estimateFrom([costLine('user_read', count, pricing)])
}

/**
 * Price a post before sending it.
 *
 * The surcharge is decided by the text alone: X charges $0.200 for a post that
 * attaches a link, $0.015 otherwise.
 * @param text - post body.
 * @param pricing - configured prices.
 * @returns the estimate, with `reason`/`multiplier` explaining the jump.
 */
export function postEstimate(text: string, pricing: Pricing = DEFAULT_PRICING): CostEstimate {
  if (!containsUrl(text)) return estimateFrom([costLine('post_create', 1, pricing)])
  return estimateFrom([costLine('post_create_with_url', 1, pricing)], {
    reason: 'url_surcharge',
    multiplier: urlMultiplier(pricing),
  })
}

/**
 * Re-price a created post from the response.
 *
 * X reports the link cards it actually attached in `entities.urls`; when there
 * are none, the surcharge is refunded and the estimate is flagged `corrected`.
 * @param charged - the estimate the caller confirmed.
 * @param urlCount - `entities.urls.length` from the response.
 * @param pricing - configured prices.
 * @returns the settle estimate.
 */
export function settlePostEstimate(charged: CostEstimate, urlCount: number, pricing: Pricing = DEFAULT_PRICING): CostEstimate {
  const hadSurcharge = charged.breakdown.some(line => line.unit === 'post_create_with_url')
  if (!hadSurcharge || urlCount > 0) return charged
  return { ...estimateFrom([costLine('post_create', 1, pricing)]), corrected: true }
}

/**
 * Split read ids into billable and already-billed-this-day ids.
 * @param ids - ids returned by the API, in response order.
 * @param seen - id → UTC day key of the last billed read.
 * @param dayKey - today's UTC day key (`YYYY-MM-DD`).
 * @returns the ids to bill and the ids skipped as duplicates.
 */
export function applyDedupe(
  ids: readonly string[],
  seen: Readonly<Record<string, string>>,
  dayKey: string,
): { billable: string[]; deduped: string[] } {
  const billable: string[] = []
  const deduped: string[] = []
  for (const id of ids) {
    if (seen[id] === dayKey) deduped.push(id)
    else billable.push(id)
  }
  return { billable, deduped }
}

/**
 * Price a batch of read ids with the daily dedupe applied.
 * @param tier - price list.
 * @param ids - ids returned by the API.
 * @param seen - dedupe map.
 * @param dayKey - today's UTC day key.
 * @param pricing - configured prices.
 * @returns the settled estimate over the billable ids only.
 */
export function dedupedReadEstimate(
  tier: PricingTier,
  ids: readonly string[],
  seen: Readonly<Record<string, string>>,
  dayKey: string,
  pricing: Pricing = DEFAULT_PRICING,
): { estimate: CostEstimate; billableIds: string[] } {
  const { billable, deduped } = applyDedupe(ids, seen, dayKey)
  const unit: PricingUnit = tier === 'owned' ? 'owned_post_read' : 'post_read'
  return {
    estimate: estimateFrom([costLine(unit, billable.length, pricing)], { deduped }),
    billableIds: billable,
  }
}

/**
 * Add two estimates for one logical call (a handle lookup plus its page).
 * @param first - the first charge.
 * @param second - the second charge.
 * @returns one estimate whose lines and total cover both.
 */
export function mergeEstimates(first: CostEstimate, second: CostEstimate): CostEstimate {
  const lines = [...first.breakdown, ...second.breakdown].filter(line => line.count > 0)
  const extras: Omit<CostEstimate, 'usd' | 'breakdown'> = {}
  if (first.estimated_before !== undefined || second.estimated_before !== undefined) {
    extras.estimated_before = (first.estimated_before ?? 0) + (second.estimated_before ?? 0)
  }
  const deduped = [...(first.deduped ?? []), ...(second.deduped ?? [])]
  if (deduped.length > 0) extras.deduped = deduped
  if (first.reason !== undefined || second.reason !== undefined) extras.reason = first.reason ?? second.reason
  if (first.multiplier !== undefined || second.multiplier !== undefined) {
    extras.multiplier = first.multiplier ?? second.multiplier
  }
  if (first.corrected === true || second.corrected === true) extras.corrected = true
  return estimateFrom(lines, extras)
}

/**
 * Today's UTC day key.
 * @param now - instant to key.
 * @returns `YYYY-MM-DD` in UTC.
 */
export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10)
}

/**
 * The current UTC month key.
 * @param now - instant to key.
 * @returns `YYYY-MM` in UTC.
 */
export function utcMonthKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7)
}

/**
 * Decide whether a read may proceed against the monthly Post-read cap.
 * @param used - post reads already billed this month.
 * @param pricing - configured prices (holds the cap).
 * @param override - `override_monthly_cap`.
 * @param requested - resources the call would bill at most.
 * @returns whether the call may proceed.
 */
export function withinMonthlyCap(used: number, pricing: Pricing, override: boolean, requested: number): boolean {
  if (override) return true
  return used + requested <= pricing.monthly_post_read_cap
}

/**
 * Format a USD amount for humans: 3 decimals.
 * @param value - amount.
 * @returns the display string.
 */
export function formatUsd(value: number): string {
  return `$${round3(value).toFixed(3)}`
}

/**
 * Sum the recorded estimates in a page of events.
 * @param estimates - estimates to add.
 * @returns the 3-decimal total.
 */
export function sumUsd(estimates: readonly CostEstimate[]): number {
  return round3(estimates.reduce((sum, estimate) => sum + estimate.usd, 0))
}
