/**
 * The loopback callback must not settle before the state is checked.
 *
 * Review finding H4: `/callback` settled the promise on *any* hit that reached
 * the path, and the state comparison only happened later in the service. A hit
 * with the wrong state — a stale tab, a tunnelled request, a forged one — could
 * therefore end a live attempt. Now the listener answers `400` and keeps waiting
 * unless the state matches and the response actually carries a code or an error.
 * @module dsh-x-studio/test/callback
 */

import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { describe, it } from 'node:test'
import { CALLBACK_PATH, waitForCallback } from '../src/x/oauth.ts'

/** Ask the OS for a free loopback port and give it straight back. */
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()))
  const address = probe.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

/** Whether a promise has already settled. */
function settled(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 60)),
  ])
}

describe('loopback callback', () => {
  it('ignores a callback with a wrong state and keeps listening', async () => {
    const port = await freePort()
    const server = await waitForCallback({ port, expectedState: 'right-state', timeoutMs: 2_000 })
    try {
      const wrong = await fetch(`http://127.0.0.1:${String(port)}${CALLBACK_PATH}?state=other&code=abc`)
      assert.equal(wrong.status, 400)
      assert.equal(wrong.headers.get('cache-control'), 'no-store')
      assert.equal(await settled(server.wait), false, 'a wrong state must not settle the attempt')

      const right = await fetch(`http://127.0.0.1:${String(port)}${CALLBACK_PATH}?state=right-state&code=abc`)
      assert.equal(right.status, 200)
      const result = await server.wait
      assert.equal(result.code, 'abc')
      assert.equal(result.state, 'right-state')
    } finally {
      await server.close()
    }
  })

  it('does not settle on a callback that carries neither code nor error', async () => {
    const port = await freePort()
    const server = await waitForCallback({ port, expectedState: 'state-2', timeoutMs: 2_000 })
    try {
      const bare = await fetch(`http://127.0.0.1:${String(port)}${CALLBACK_PATH}?state=state-2`)
      assert.equal(bare.status, 400)
      assert.equal(await settled(server.wait), false)
    } finally {
      await server.close()
    }
  })

  it('settles with the error when X refuses the grant', async () => {
    const port = await freePort()
    const server = await waitForCallback({ port, expectedState: 'state-3', timeoutMs: 2_000 })
    try {
      const denied = await fetch(
        `http://127.0.0.1:${String(port)}${CALLBACK_PATH}?state=state-3&error=access_denied`,
      )
      assert.equal(denied.status, 400)
      const result = await server.wait
      assert.equal(result.error, 'access_denied')
    } finally {
      await server.close()
    }
  })

  it('answers 404 on any other path', async () => {
    const port = await freePort()
    const server = await waitForCallback({ port, expectedState: 'state-4', timeoutMs: 2_000 })
    try {
      const other = await fetch(`http://127.0.0.1:${String(port)}/not-the-callback?state=state-4&code=abc`)
      assert.equal(other.status, 404)
      assert.equal(await settled(server.wait), false)
    } finally {
      await server.close()
    }
  })
})
