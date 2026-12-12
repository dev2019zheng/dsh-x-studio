/**
 * The panel controller's two spending/opening rules, tested headlessly.
 *
 * - B1: `connect()` opened the browser tab, and the authorization watch polled
 *   the Host — but the poll re-opened the URL on every tick, so one click could
 *   fire a burst of tabs. The watch now only follows the grant.
 * - M14: one press of the pull button spent money on a timeline read. Pulling is
 *   now two-step: arm (states the price) then confirm.
 *
 * The controller imports no React, so it runs under `node --test` with a fake
 * Remote and a fake `window`.
 * @module dsh-x-studio/test/client
 */

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createPanelController } from '../src/client/controller.ts'
import type { XStudioRemote } from '../src/client/contract.ts'

/** URLs the controller asked the browser to open. */
let opened: string[] = []

/** Install a fake `window` for `openExternal`. */
function installWindow(): void {
  opened = []
  ;(globalThis as unknown as { window: { open: (url: string) => void } }).window = {
    open: (url: string) => {
      opened.push(url)
    },
  }
}

/** Remove the fake window again. */
function removeWindow(): void {
  delete (globalThis as unknown as { window?: unknown }).window
}

/** Resolve after the given delay, so the controller's timers can run. */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** One empty feed page, in the shape the panel expects. */
const EMPTY_PAGE = {
  items: [],
  next_cursor: null,
  total: 0,
  cost_total_usd: 0,
  dropped: 0,
  usage: { month: '', post_reads: 0, user_reads: 0, usd: 0, cap: 3_000_000, ids: 0 },
}

/** A fake Remote that records calls and answers the pending→connected arc. */
function fakeRemote(options: { pollsBeforeConnect: number }): {
  remote: XStudioRemote
  calls: { feedRefresh: number; connect: number; state: number }
} {
  const calls = { feedRefresh: 0, connect: 0, state: 0 }
  const pending = {
    status: 'pending' as const,
    authorize_url: 'https://x.com/i/oauth2/authorize?state=abc',
    redirect_uri: 'http://127.0.0.1:56131/callback',
    expires_at: new Date(Date.now() + 300_000).toISOString(),
    mock: true,
  }
  const connected = {
    status: 'connected' as const,
    mock: true,
    token: { expires_at: new Date(Date.now() + 7_200_000).toISOString(), scopes: ['tweet.read'], has_refresh_token: true },
  }
  const remote = {
    state: () => {
      calls.state += 1
      return Promise.resolve(calls.state > options.pollsBeforeConnect ? connected : pending)
    },
    connect: () => {
      calls.connect += 1
      return Promise.resolve(pending)
    },
    disconnect: () => Promise.resolve(connected),
    account: () => Promise.resolve(null),
    feedList: () => Promise.resolve(EMPTY_PAGE),
    feedRefresh: () => {
      calls.feedRefresh += 1
      return Promise.resolve({ ...EMPTY_PAGE, pulled: { count: 0, cost_estimate: { usd: 0, breakdown: [] } } })
    },
    postCreate: () => Promise.resolve({ tweet: { id: '1', url: '', text: '' }, cost_estimate: { usd: 0, breakdown: [] }, approval: 'panel-confirmed' as const }),
  } as unknown as XStudioRemote
  return { remote, calls }
}

describe('authorization watch (B1)', () => {
  beforeEach(installWindow)
  afterEach(removeWindow)

  it('opens exactly one tab per connect click and never re-opens while polling', async () => {
    const { remote, calls } = fakeRemote({ pollsBeforeConnect: 2 })
    const controller = createPanelController()
    controller.attach(remote)
    try {
      controller.actions.connect()
      await sleep(80)
      assert.equal(opened.length, 1, 'the click opens one tab')
      assert.equal(calls.connect, 1)

      // Two more polls land inside this window; neither may open anything.
      await sleep(3_400)
      assert.equal(opened.length, 1, 'polling must not open further tabs')
      assert.ok(calls.state >= 3, `the watch kept polling (saw ${String(calls.state)} reads)`)
      assert.equal(controller.getSnapshot().connection?.status, 'connected')
    } finally {
      controller.dispose()
    }
  })
})

describe('pull confirmation (M14)', () => {
  beforeEach(installWindow)
  afterEach(removeWindow)

  it('requires a second press before spending on a timeline read', async () => {
    const { remote, calls } = fakeRemote({ pollsBeforeConnect: 0 })
    const controller = createPanelController()
    controller.attach(remote)
    try {
      controller.actions.pull()
      assert.equal(controller.getSnapshot().armedPull, true, 'the first press only arms')
      controller.actions.pull()
      await sleep(30)
      assert.equal(calls.feedRefresh, 0, 'arming twice still spends nothing')

      controller.actions.confirmPull()
      await sleep(80)
      assert.equal(calls.feedRefresh, 1, 'the confirming press is the one that spends')
      assert.equal(controller.getSnapshot().armedPull, false, 'the arm is consumed')
    } finally {
      controller.dispose()
    }
  })
})
