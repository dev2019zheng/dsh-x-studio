/**
 * The aggregate timeline panel: one read-only view of everything this plugin did
 * on X — posts, searches, reads and failures — newest first.
 *
 * The panel owns no data: it renders {@link PanelSnapshot} from the controller
 * the settings card shares, so a connect performed there shows up here without a
 * reload. Layout is a header, filter strip, scroller and footer, and every row is
 * one event.
 * @module dsh-x-studio/client/Panel
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  IconLoadingOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconWarningTriangleOutlineRegular,
  SegmentedControl,
  Tag,
  relativeTime,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { AccountSummary, EventKind, EventRecord, FeedFilterKind, XstErrorShape } from './contract.ts'
import type { XStudioKey } from './locales.ts'
import { LOCAL_LOG_LIMIT, LOCALE_NAMESPACE, count, epochOf, tweetUrl, usd } from './contract.ts'
import type { PanelActions, PanelController, PanelSnapshot } from './controller.ts'

/** Dictionary of this namespace, as the bound translate function speaks it. */
type T = (key: XStudioKey, params?: Record<string, unknown>) => string

/** The error fields a stored {@link EventRecord} carries; narrower than a live Remote rejection. */
type StoredError = Pick<XstErrorShape, 'code' | 'message' | 'retry_after_ms'>

/** What the panel injects into its own slot. */
export interface PanelFace {
  hooks: { panel: PanelController }
  actions: PanelActions
}

/** Props the renderer hands the panel. */
export type PanelProps = PropsRuntime<'main'> & InjectFace<PanelFace> & PropsLocale<typeof LOCALE_NAMESPACE>

/** Tag palette per event kind: failure red, a post blue, a search neutral, a read quiet. */
const CARD_TONE: Readonly<Record<EventKind, TagTone>> = {
  post: 'info',
  search: 'neutral',
  read: 'quiet',
  error: 'danger',
}

/** Segments in the filter strip, in display order. */
const FILTERS: readonly FeedFilterKind[] = ['all', 'post', 'search', 'read', 'error']

/** Dictionary key for each `relativeTime` unit. */
const TIME_KEY = {
  now: 'time.now',
  minutes: 'time.minutes',
  hours: 'time.hours',
  days: 'time.days',
  months: 'time.months',
  years: 'time.years',
} as const

/** One ticking clock for every relative time on screen. */
function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now())
    }, intervalMs)
    return () => {
      clearInterval(timer)
    }
  }, [intervalMs])
  return now
}

/**
 * Format one timestamp through the shell's relative-time formatter and this
 * plugin's dictionary.
 * @param at - epoch ms, or null to render nothing.
 * @param now - the panel's shared clock.
 * @param t - bound translate function.
 * @returns a short, localized age such as `3 分钟前`.
 */
function when(at: number | null, now: number, t: T): string {
  if (at === null) return ''
  const part = relativeTime(at, now)
  return t(TIME_KEY[part.unit], { n: part.n })
}

/** Countdown for a rate-limited failure, in whole seconds. */
function retrySeconds(error: StoredError, now: number, createdAt: number | null): number | null {
  if (error.retry_after_ms === undefined) return null
  const anchor = createdAt ?? now
  const left = Math.ceil((anchor + error.retry_after_ms - now) / 1000)
  return left > 0 ? left : null
}

/** One standing or one-shot condition, above the list. */
function Notice({
  shape,
  now,
  createdAt,
  onDismiss,
  t,
  sticky,
}: {
  shape: XstErrorShape
  now: number
  createdAt: number | null
  onDismiss: () => void
  t: T
  sticky: boolean
}) {
  const retry = retrySeconds(shape, now, createdAt)
  return (
    <div className={sticky ? 'xst-banner' : 'xst-banner xst-banner-error'} role="status">
      <IconWarningTriangleOutlineRegular size={14} />
      <span className="xst-banner-text">
        <span className="xst-err-code">{shape.code}</span> {shape.message}
        {retry === null ? null : <span className="xst-more"> {t('panel.retryAfter', { s: retry })}</span>}
      </span>
      <Button
        size="sm"
        variant="ghost"
        icon={<IconCloseOutlineRegular size={14} />}
        aria-label={t('panel.error.dismiss')}
        onClick={onDismiss}
      />
    </div>
  )
}

/** The failed-call detail on an error row. */
function FailureDetail({
  error,
  now,
  createdAt,
  t,
}: {
  error: StoredError
  now: number
  createdAt: number | null
  t: T
}) {
  const retry = retrySeconds(error, now, createdAt)
  return (
    <div className="xst-err">
      <span className="xst-err-code">{error.code}</span>
      <span>{error.message}</span>
      {retry === null ? null : <span className="xst-more">{t('panel.retryAfter', { s: retry })}</span>}
    </div>
  )
}

/** One event row. */
function EventCard({
  item,
  now,
  t,
  actions,
  mock,
}: {
  item: EventRecord
  now: number
  t: T
  actions: PanelActions
  mock: boolean
}) {
  const shown = item.tweet_ids?.slice(0, 3) ?? []
  const hidden = Math.max(0, (item.tweet_ids?.length ?? 0) - shown.length)
  const cost = item.cost_estimate.usd > 0 ? usd(item.cost_estimate.usd) : null
  const surcharge = item.cost_estimate.reason === 'url_surcharge'
  const failed = item.status === 'failed' || !item.ok
  return (
    <li
      className={failed ? 'xst-card xst-card-failed' : 'xst-card'}
      role="article"
      aria-label={t(`panel.card.${item.kind}`)}
    >
      <div className="xst-card-head">
        <Tag tone={CARD_TONE[item.kind]}>
          {t(`panel.card.${item.kind}`)}
        </Tag>
        {item.status === 'pending' ? <IconLoadingOutlineRegular size={12} /> : null}
        <span className="xst-card-grow" />
        {mock ? <span className="xst-more">{t('panel.card.mock')}</span> : null}
        {cost === null ? null : (
          <span className="xst-more" title={surcharge ? t('panel.card.urlSurcharge', { multiplier: '13.3' }) : undefined}>
            {t('panel.card.cost', { usd: cost })}
          </span>
        )}
        <span className="xst-card-time">{when(epochOf(item.created_at), now, t)}</span>
      </div>
      {item.query === undefined ? null : <div className="xst-mono xst-muted">“{item.query}”</div>}
      <p className="xst-summary">{item.summary.length === 0 ? t('panel.card.noContent') : item.summary}</p>
      {shown.length === 0 ? null : (
        <div className="xst-ids">
          {shown.map((id) => (
            <button
              key={id}
              type="button"
              className="xst-id-link"
              onClick={() => actions.openOnX(id)}
              title={tweetUrl(id)}
            >
              {id}
            </button>
          ))}
          {hidden === 0 ? null : <span className="xst-more">{t('panel.card.moreIds', { n: hidden })}</span>}
        </div>
      )}
      {item.error === undefined ? null : (
        <FailureDetail error={item.error} now={now} createdAt={epochOf(item.created_at)} t={t} />
      )}
    </li>
  )
}

/** Empty, loading and not-connected states share this frame. */
function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="xst-empty">
      <IconSearchOutlineRegular size={22} />
      <span className="xst-empty-title">{title}</span>
      <p className="xst-empty-body">{body}</p>
      {action ?? null}
    </div>
  )
}

/** First-load placeholder rows. */
function Skeleton() {
  return (
    <div className="xst-skeleton" aria-busy="true">
      <div className="xst-skel-row" />
      <div className="xst-skel-row" />
      <div className="xst-skel-row" />
    </div>
  )
}

/** Decide what sits inside the scroller. */
function Body({
  snapshot,
  now,
  t,
  actions,
}: {
  snapshot: PanelSnapshot
  now: number
  t: T
  actions: PanelActions
}) {
  const retry = (
    <Button size="sm" variant="outline" onClick={() => actions.refresh()}>
      {t('panel.error.retry')}
    </Button>
  )
  if (snapshot.host === 'absent') {
    return <EmptyState title={t('panel.empty.noHost')} body={t('panel.empty.noHostHint')} action={retry} />
  }
  const connection = snapshot.connection
  if (connection === null) {
    if (snapshot.connectionError !== null) {
      return <EmptyState title={t('panel.empty.hostError')} body={snapshot.connectionError.message} action={retry} />
    }
    return <Skeleton />
  }
  if (connection.status === 'disconnected') {
    const missing = connection.reason === 'missing_client_id'
    // A revoked grant is not something a re-read can fix, so the button has to
    // be the one that starts a new authorization.
    const action =
      connection.reason === 'revoked' ? (
        <Button size="sm" variant="solid" onClick={() => actions.connect()}>
          {t('panel.reconnect')}
        </Button>
      ) : (
        retry
      )
    return (
      <EmptyState
        title={missing ? t('panel.empty.missingClientId') : t('panel.empty.disconnected')}
        body={t('panel.empty.disconnectedHint')}
        action={action}
      />
    )
  }
  if (connection.status === 'expired') {
    // Two ways a grant dies — X refused the refresh token, or the app lost a
    // scope. Both are recoverable, but only by authorizing again: the panel says
    // so and offers that button instead of a "refresh" that cannot help.
    return (
      <EmptyState
        title={t('panel.empty.expired')}
        body={t('panel.empty.expiredHint', {
          reason: t(`panel.expired.${connection.reason}`),
        })}
        action={
          <Button size="sm" variant="solid" onClick={() => actions.connect()}>
            {t('panel.reconnect')}
          </Button>
        }
      />
    )
  }
  if (connection.status === 'pending') {
    const url = snapshot.pendingAuth?.url ?? connection.authorize_url
    return (
      <EmptyState
        title={t('panel.empty.pending')}
        body={t('panel.empty.pendingHint')}
        action={
          <a className="xst-linkbutton" href={url} target="_blank" rel="noopener noreferrer">
            {t('panel.empty.openAuth')}
          </a>
        }
      />
    )
  }
  if (snapshot.phase !== 'ready' && snapshot.items.length === 0) return <Skeleton />
  if (snapshot.items.length === 0 && snapshot.feedError !== null) {
    return (
      <EmptyState
        title={t('panel.error.title', { code: snapshot.feedError.code })}
        body={t('panel.error.stopped', { code: snapshot.feedError.code })}
        action={retry}
      />
    )
  }
  if (snapshot.items.length === 0) {
    if (snapshot.filter !== 'all') {
      return <EmptyState title={t('panel.empty.filtered')} body={t('panel.empty.filteredHint')} />
    }
    return (
      <EmptyState
        title={t('panel.empty.connected')}
        body={t('panel.empty.connectedHint')}
        action={
          <Button size="sm" variant="outline" onClick={() => actions.pull()}>
            {t('panel.pull')}
          </Button>
        }
      />
    )
  }
  return (
    <ol className="xst-list" role="list">
      {snapshot.items.map((item) => (
        <EventCard key={item.id} item={item} now={now} t={t} actions={actions} mock={connection.mock} />
      ))}
    </ol>
  )
}

/** The page-tail control: append the next older page of local events. */
function Tail({
  snapshot,
  actions,
  t,
}: {
  snapshot: PanelSnapshot
  actions: PanelActions
  t: T
}) {
  const usable =
    snapshot.host === 'present' && snapshot.connection?.status === 'connected' && snapshot.cursor !== null
  if (!usable) return null
  const loading = snapshot.busy === 'more'
  return (
    <div className="xst-row" style={{ justifyContent: 'center', marginTop: 8 }}>
      <Button
        size="sm"
        variant="ghost"
        icon={loading ? <IconLoadingOutlineRegular size={14} /> : undefined}
        disabled={snapshot.busy !== null}
        onClick={() => actions.loadMore()}
      >
        {loading ? t('panel.loadingMore') : t('panel.loadMore')}
      </Button>
    </div>
  )
}

/**
 * Render the aggregate timeline panel.
 * @param props - renderer props plus this slot's injected face and dictionary.
 * @returns the full-height panel.
 */
export function Panel({ usePanel, actions, t }: PanelProps) {
  const snapshot: PanelSnapshot = usePanel((value: PanelSnapshot) => value)
  const rateLimited = snapshot.banner?.code === 'XST_RATE_LIMITED'
  const now = useNow(rateLimited ? 1000 : 30_000)
  const filterOptions = useMemo(
    () => FILTERS.map((value) => ({ value, label: t(`panel.filter.${value}`) })),
    [t],
  )
  const connection = snapshot.connection
  const mock = connection?.mock === true
  const account: AccountSummary | undefined = connection?.status === 'connected' ? connection.account : undefined
  const connected = connection?.status === 'connected'
  const busyIcon = snapshot.busy === 'refresh' || snapshot.busy === 'pull'
  return (
    <section className="xst-panel" aria-label={t('panel.title')}>
      <header className="xst-head">
        <div className="xst-head-grow">
          <div className="xst-title">
            <span>{t('panel.title')}</span>
            <span className="xst-subtitle">{t('panel.subtitle')}</span>
          </div>
        </div>
        <div className="xst-chips">
          {mock ? <Tag tone="warning">{t('panel.mock')}</Tag> : null}
          {account === undefined ? null : (
            <button
              type="button"
              className="xst-account"
              title={t('panel.openProfile')}
              onClick={() => actions.openProfile(account.username)}
            >
              {account.avatar_url === undefined || account.avatar_url.length === 0 ? (
                <span className="xst-avatar xst-avatar-fallback">{account.username.slice(0, 1).toUpperCase()}</span>
              ) : (
                <img className="xst-avatar" src={account.avatar_url} alt="" referrerPolicy="no-referrer" />
              )}
              <span className="xst-account-name">@{account.username}</span>
            </button>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={busyIcon ? <IconLoadingOutlineRegular size={14} /> : <IconRefreshOutlineRegular size={14} />}
            aria-label={t('panel.refresh')}
            disabled={snapshot.busy !== null || snapshot.host !== 'present'}
            onClick={() => actions.refresh()}
          />
          {snapshot.armedPull ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={snapshot.busy !== null}
              onClick={() => actions.cancelPull()}
            >
              {t('panel.pullCancel')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={snapshot.armedPull ? 'solid' : 'outline'}
            disabled={connected !== true || snapshot.busy !== null}
            title={t('panel.pullHint')}
            onClick={() => (snapshot.armedPull ? actions.confirmPull() : actions.pull())}
          >
            {snapshot.busy === 'pull'
              ? t('panel.pulling')
              : snapshot.armedPull
                ? t('panel.pullConfirm', { usd: usd(snapshot.pullCostUsd) })
                : t('panel.pull')}
          </Button>
        </div>
      </header>

      {snapshot.armedPull ? (
        <p className="xst-armed" role="status">
          {t('panel.pullArmed', {
            n: count(snapshot.pullRows),
            usd: usd(snapshot.pullCostUsd),
          })}
        </p>
      ) : null}
      {snapshot.banner === null ? null : (
        <Notice
          shape={snapshot.banner}
          now={now}
          createdAt={null}
          t={t}
          sticky
          onDismiss={() => actions.dismissBanner()}
        />
      )}
      {snapshot.actionError === null ? null : (
        <Notice
          shape={snapshot.actionError}
          now={now}
          createdAt={null}
          t={t}
          sticky={false}
          onDismiss={() => actions.dismissActionError()}
        />
      )}

      <div className="xst-filters">
        <SegmentedControl
          id="xst-feed-filter"
          label={t('panel.filter.label')}
          value={snapshot.filter}
          options={filterOptions}
          disabled={snapshot.busy !== null}
          onChange={(next) => actions.setFilter(next as FeedFilterKind)}
        />
        <span className="xst-filters-grow" />
      </div>

      <div className="xst-scroll">
        <Body snapshot={snapshot} now={now} t={t} actions={actions} />
        <Tail snapshot={snapshot} actions={actions} t={t} />
      </div>

      <footer className="xst-foot">
        {snapshot.usage === null ? null : (
          <span>{t('panel.footer.usage', { used: count(snapshot.usage.post_reads), cap: count(snapshot.usage.cap) })}</span>
        )}
        <span>{t('panel.footer.cost', { usd: usd(snapshot.costTotal) })}</span>
        <span>{t('panel.footer.pages', { n: snapshot.items.length, total: snapshot.total })}</span>
        {snapshot.dropped > 0 ? (
          <span className="xst-foot-warn">
            {t('panel.footer.dropped', { n: count(snapshot.dropped), cap: count(LOCAL_LOG_LIMIT) })}
          </span>
        ) : null}
        <span className="xst-foot-grow" />
        {snapshot.updatedAt === null ? null : (
          <span>{t('panel.footer.updated', { when: when(snapshot.updatedAt, now, t) })}</span>
        )}
      </footer>
    </section>
  )
}
