/**
 * The panel's one source of truth: Remote reads, the activity feed, filter and
 * pagination, and the authorization watch that follows `connect()`.
 *
 * The panel and the settings card are separate seats of the same slot system, so
 * the state lives here rather than in either component: both read this
 * observable, and both drive it through {@link PanelActions}. Snapshots are
 * immutable and replaced wholesale, which is what the `hooks` compartment
 * (`props.usePanel(selector)`) needs.
 * @module dsh-x-studio/client/controller
 */

import {
  DEFAULT_PRICES,
  epochOf,
  xstErrorOf,
  type ConnectionState,
  type EventRecord,
  type FeedFilterKind,
  type FeedListResult,
  type UsageSnapshot,
  type XStudioRemote,
  type XstErrorShape,
} from './contract.ts'

/** What the user asked the controller to do while an action is still crossing the wire. */
export type PanelBusy = 'connect' | 'disconnect' | 'refresh' | 'pull' | 'more'

/** Whether this client found the Host service behind the Remote namespace. */
export type HostState = 'unknown' | 'absent' | 'present'

/** Everything both surfaces render, in one immutable value. */
export interface PanelSnapshot {
  /** `absent` until the Host mounts the `xStudio` namespace. */
  host: HostState
  /** Latest authorization state, or null before the first read lands. */
  connection: ConnectionState | null
  /** Why the last authorization read failed, when it did. */
  connectionError: XstErrorShape | null
  /** Active feed filter. */
  filter: FeedFilterKind
  /** Newest-first pages merged and de-duplicated. */
  items: EventRecord[]
  /** Cursor for the next older page; null when the Host has no more. */
  cursor: string | null
  /** Total records the Host stores, independent of the pages loaded here. */
  total: number
  /** Records the Host's 2000-entry log has already evicted. */
  dropped: number
  /** Why the last feed read failed; drives the retryable error card. */
  feedError: XstErrorShape | null
  /** Authorization page opened by `connect`, so a retry needs no second guess. */
  pendingAuth: { url: string; expiresAt: number } | null
  /** `pull` is armed and waiting for the confirming click that spends money. */
  armedPull: boolean
  /** Price of the armed pull, so the button can name it before anyone pays. */
  pullCostUsd: number
  /** How many rows that pull asks X for; named beside the price. */
  pullRows: number
  /** Sum of the recorded costs of the events the Host returned. */
  costTotal: number
  /** Month-to-date read accounting. */
  usage: UsageSnapshot | null
  /** First-load lifecycle. */
  phase: 'idle' | 'loading' | 'ready'
  /** A sticky condition the Host reported (rate limit, balance, monthly cap). */
  banner: XstErrorShape | null
  /** A one-shot failure from an action the user started. */
  actionError: XstErrorShape | null
  /** Action currently in flight, if any. */
  busy: PanelBusy | null
  /** Epoch ms of the last successful feed read. */
  updatedAt: number | null
}

/** The actions every surface may call; identities stay stable for the slot inject face. */
export interface PanelActions {
  /** Re-read authorization and the local feed. */
  refresh: () => void
  /** Arm the pull: the first click only announces what the next one costs. */
  pull: () => void
  /** Spend the money the armed pull announced. */
  confirmPull: () => void
  /** Disarm without spending. */
  cancelPull: () => void
  /** Append the next older page. */
  loadMore: () => void
  /** Re-read the feed under another filter. */
  setFilter: (kind: FeedFilterKind) => void
  /** Start the OAuth dance and open the authorization page. */
  connect: () => void
  /** Drop the stored grant. */
  disconnect: () => void
  /** Open one post on x.com. */
  openOnX: (id: string) => void
  /** Open one profile on x.com. */
  openProfile: (username: string) => void
  /** Clear the sticky banner. */
  dismissBanner: () => void
  /** Clear the one-shot action failure. */
  dismissActionError: () => void
}

/** Observable surface the slot `hooks` compartment binds to `props.usePanel`. */
export interface PanelController {
  getSnapshot: () => PanelSnapshot
  subscribe: (listener: () => void) => () => void
  readonly actions: PanelActions
  /** Bind or unbind the Host side of the Remote namespace. */
  attach: (remote: XStudioRemote) => void
  detach: () => void
  /** Read once when the first surface mounts. */
  start: () => void
  /** Cancel in-flight work and stop the authorization watch. */
  dispose: () => void
}

const PAGE_SIZE = 20
/** Cap on retained rows: the panel is a read surface, not an archive. */
const MAX_ROWS = 400
/** How long the authorization watch keeps polling after `connect()`. */
const AUTH_WATCH_MS = 5 * 60 * 1000
const AUTH_POLL_MS = 1500
/**
 * How long one Remote call may stay silent before the panel gives up. The Host
 * answers these reads from local state, so anything near this bound means the
 * other half is gone — and an unanswered call must become a retryable card,
 * never an endless skeleton.
 */
const REMOTE_TIMEOUT_MS = 9_000
/** Ungoverned grace before the *absence* of a Host is itself reported. */
const HOST_PROBE_MS = 4_000
/** How long an armed pull waits for the confirming click. */
const PULL_CONFIRM_MS = 8_000

const EMPTY: PanelSnapshot = {
  host: 'unknown',
  connection: null,
  connectionError: null,
  filter: 'all',
  items: [],
  cursor: null,
  total: 0,
  dropped: 0,
  feedError: null,
  pendingAuth: null,
  armedPull: false,
  pullCostUsd: PAGE_SIZE * DEFAULT_PRICES.owned_post_read_usd,
  pullRows: PAGE_SIZE,
  costTotal: 0,
  usage: null,
  phase: 'idle',
  banner: null,
  actionError: null,
  busy: null,
  updatedAt: null,
}

/** Codes that describe a standing condition rather than one failed call. */
const STICKY_CODES = new Set(['XST_RATE_LIMITED', 'XST_BALANCE_BLOCKED', 'XST_MONTHLY_CAP_REACHED'])

/** De-duplicate by event id, keeping the first (newest-first) occurrence. */
function mergeRows(head: readonly EventRecord[], tail: readonly EventRecord[]): EventRecord[] {
  const seen = new Set<string>()
  const merged: EventRecord[] = []
  for (const item of [...head, ...tail]) {
    if (seen.has(item.id)) continue
    seen.add(item.id)
    merged.push(item)
    if (merged.length >= MAX_ROWS) break
  }
  return merged
}

/** The shape this client reports when the Host stays silent past the bound. */
function silentHost(): XstErrorShape {
  return {
    code: 'XST_NETWORK',
    message: 'The DSH Host did not answer within 9s, so the panel stopped waiting.',
    retryable: true,
  }
}

/**
 * Race one Remote call against the response bound.
 * @param call - the pending Remote promise.
 * @returns the same value, or rejection with a retryable `XST_NETWORK` shape.
 */
async function bounded<T>(call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(silentHost()), REMOTE_TIMEOUT_MS)
  })
  try {
    return await Promise.race([call, guard])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Build the panel controller.
 * @returns the observable, its actions, and the Host binding lifecycle.
 */
export function createPanelController(): PanelController {
  let snapshot: PanelSnapshot = EMPTY
  const listeners = new Set<() => void>()
  let remote: XStudioRemote | undefined
  let disposed = false
  let started = false
  let watchTimer: ReturnType<typeof setTimeout> | undefined
  let armTimer: ReturnType<typeof setTimeout> | undefined
  let loadToken = 0
  let connectToken = 0
  const probeTimers: ReturnType<typeof setTimeout>[] = []

  const emit = (patch: Partial<PanelSnapshot>): void => {
    if (disposed) return
    snapshot = { ...snapshot, ...patch }
    for (const listener of [...listeners]) listener()
  }

  /** Disarm the pull without spending; safe to call when nothing is armed. */
  const armQuietly = (): void => {
    if (disposed) return
    if (!snapshot.armedPull) return
    emit({ armedPull: false })
  }

  const fail = (error: unknown): XstErrorShape => {
    const shape = xstErrorOf(error)
    emit(STICKY_CODES.has(shape.code) ? { banner: shape, actionError: null } : { actionError: shape })
    return shape
  }

  const readFeed = async (mode: 'replace' | 'append'): Promise<void> => {
    if (remote === undefined) return
    const token = ++loadToken
    const before = mode === 'append' ? snapshot.cursor : null
    if (mode === 'append' && before === null) return
    emit(mode === 'append' ? { busy: 'more' } : { phase: snapshot.phase === 'ready' ? 'ready' : 'loading', busy: 'refresh' })
    try {
      const page: FeedListResult = await bounded(remote.feedList({
        kind: snapshot.filter,
        limit: PAGE_SIZE,
        ...(before === null ? {} : { before }),
      }))
      if (token !== loadToken || disposed) return
      const rows = mode === 'append' ? mergeRows(snapshot.items, page.items) : mergeRows(page.items, [])
      emit({
        items: rows,
        cursor: page.next_cursor,
        total: page.total,
        dropped: page.dropped,
        costTotal: page.cost_total_usd,
        ...(page.usage === undefined ? {} : { usage: page.usage }),
        phase: 'ready',
        busy: null,
        actionError: null,
        feedError: null,
        updatedAt: Date.now(),
      })
    } catch (error) {
      if (token !== loadToken || disposed) return
      const shape = xstErrorOf(error)
      emit(
        STICKY_CODES.has(shape.code)
          ? { phase: 'ready', busy: null, banner: shape, feedError: shape }
          : { phase: 'ready', busy: null, feedError: shape },
      )
    }
  }

  const readState = async (): Promise<ConnectionState | null> => {
    if (remote === undefined) return null
    try {
      const state = await bounded(remote.state())
      if (disposed) return null
      emit({ connection: state, connectionError: null, host: 'present' })
      return state
    } catch (error) {
      if (disposed) return null
      emit({ connectionError: xstErrorOf(error) })
      return null
    }
  }

  const stopWatch = (): void => {
    if (watchTimer !== undefined) {
      clearTimeout(watchTimer)
      watchTimer = undefined
    }
  }

  const watchAuth = (token: number, until: number): void => {
    stopWatch()
    if (disposed || remote === undefined || token !== connectToken) return
    if (Date.now() > until) {
      emit({ busy: null, actionError: { code: 'XST_AUTH_TIMEOUT', message: 'The authorization window closed.', retryable: true } })
      return
    }
    watchTimer = setTimeout(() => {
      void (async () => {
        const state = await readState()
        if (disposed || token !== connectToken) return
        // Follow the grant, never re-open the page: one browser tab per `connect`
        // click, and a blocked tab stays a link the user can press again.
        if (state?.status === 'connected') {
          emit({ busy: null, pendingAuth: null })
          void readFeed('replace')
          return
        }
        if (state?.status === 'disconnected' || state?.status === 'expired') {
          stopWatch()
          emit({ busy: null, pendingAuth: null })
          return
        }
        watchAuth(token, until)
      })()
    }, AUTH_POLL_MS)
  }

  const actions: PanelActions = {
    refresh: () => {
      if (remote === undefined) {
        emit({ host: 'absent' })
        return
      }
      emit({ feedError: null, actionError: null })
      // Both reads are independent Host calls; running them in series would
      // double the wait before the panel can say what went wrong.
      void readState()
      void readFeed('replace')
    },
    // Spending money needs two clicks: the first states the price, the second pays it.
    pull: () => {
      if (remote === undefined || snapshot.armedPull) return
      emit({ armedPull: true })
      if (armTimer !== undefined) clearTimeout(armTimer)
      armTimer = setTimeout(() => {
        armTimer = undefined
        armQuietly()
      }, PULL_CONFIRM_MS)
    },
    confirmPull: () => {
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
      emit({ armedPull: false })
      if (remote === undefined) return
      void (async () => {
        emit({ busy: 'pull', actionError: null })
        try {
          const result = await bounded(remote.feedRefresh({ pull: true, max_results: PAGE_SIZE }))
          if (disposed) return
          const rows = mergeRows(result.items, snapshot.items)
          emit({
            items: rows,
            cursor: result.next_cursor,
            total: result.total,
            dropped: result.dropped,
            costTotal: result.cost_total_usd,
            ...(result.usage === undefined ? {} : { usage: result.usage }),
            phase: 'ready',
            busy: null,
            feedError: null,
            updatedAt: Date.now(),
          })
          await readState()
        } catch (error) {
          if (disposed) return
          const shape = fail(error)
          emit({ busy: null, phase: 'ready', feedError: shape })
        }
      })()
    },
    cancelPull: () => {
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
      armQuietly()
    },
    loadMore: () => {
      void readFeed('append')
    },
    setFilter: (kind) => {
      if (snapshot.filter === kind) return
      emit({ filter: kind, items: [], cursor: null, total: 0, phase: 'loading' })
      void readFeed('replace')
    },
    connect: () => {
      if (remote === undefined) {
        emit({ host: 'absent' })
        return
      }
      const token = ++connectToken
      emit({ busy: 'connect', actionError: null, banner: null })
      watchAuth(token, Date.now() + AUTH_WATCH_MS)
      void (async () => {
        try {
          const result = await bounded(remote.connect({ timeout_s: AUTH_WATCH_MS / 1000 }))
          if (disposed || token !== connectToken) return
          if (result.status === 'pending') {
            // Exactly one automatic open per click; the panel keeps the URL so a
            // blocked popup costs the user one deliberate press, not a burst of tabs.
            emit({
              busy: null,
              connectionError: null,
              host: 'present',
              pendingAuth: { url: result.authorize_url, expiresAt: epochOf(result.expires_at) ?? Date.now() + AUTH_WATCH_MS },
            })
            openExternal(result.authorize_url)
            // Read the pending state back from the Host so the panel can show the
            // same `mock` flag every other surface reads.
            void readState()
            return
          }
          stopWatch()
          emit({ busy: null, connection: result, connectionError: null, host: 'present' })
          void readFeed('replace')
        } catch (error) {
          if (disposed || token !== connectToken) return
          stopWatch()
          fail(error)
          emit({ busy: null })
          void readState()
        }
      })()
    },
    disconnect: () => {
      if (remote === undefined) return
      const token = ++connectToken
      stopWatch()
      emit({ busy: 'disconnect', actionError: null })
      void (async () => {
        try {
          const state = await remote.disconnect({ keep_events: true })
          if (disposed || token !== connectToken) return
          emit({ busy: null, connection: state, connectionError: null })
        } catch (error) {
          if (disposed || token !== connectToken) return
          fail(error)
          emit({ busy: null })
        }
      })()
    },
    openOnX: (id) => {
      openExternal(`https://x.com/i/web/status/${id}`)
    },
    openProfile: (username) => {
      openExternal(`https://x.com/${username.replace(/^@/, '')}`)
    },
    dismissBanner: () => {
      emit({ banner: null })
    },
    dismissActionError: () => {
      emit({ actionError: null })
    },
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    actions,
    attach: (next) => {
      remote = next
      emit({ host: 'present' })
      if (snapshot.connection === null) void readState()
      if (started) void readFeed('replace')
    },
    detach: () => {
      remote = undefined
      stopWatch()
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
      loadToken += 1
      connectToken += 1
      emit({ host: 'absent', connection: null, connectionError: null, busy: null })
    },
    start: () => {
      if (started) return
      started = true
      if (remote !== undefined) {
        void readState()
        void readFeed('replace')
        return
      }
      // No Host binding yet: say so once, rather than leaving the skeleton up as
      // though a read were still in flight.
      const probe = setTimeout(() => {
        if (disposed || remote !== undefined || snapshot.connection !== null) return
        emit({ host: 'absent' })
      }, HOST_PROBE_MS)
      probeTimers.push(probe)
    },
    dispose: () => {
      disposed = true
      stopWatch()
      for (const probe of probeTimers.splice(0)) clearTimeout(probe)
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
      loadToken += 1
      connectToken += 1
      listeners.clear()
    },
  }
}

/** Open one URL in a new tab without handing it this window's opener. */
function openExternal(url: string): void {
  // Read through `globalThis` so this module also compiles and runs in a host
  // program (tests) that has no DOM lib and no `window`.
  const host = (globalThis as { window?: { open: (url: string, target: string, features: string) => unknown } }).window
  if (host === undefined) return
  host.open(url, '_blank', 'noopener,noreferrer')
}
