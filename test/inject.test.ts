/**
 * The plugin must reach ACTIVE state in a plain Cordis context.
 *
 * This is the F1 regression guard: `static inject` had the object shape
 * `{ required, optional }`, which Cordis reads as *two service names* — the
 * package then waited for services called `required` and `optional` forever,
 * the Host entry stayed `pending`, and none of the nine tools existed. The fix
 * is the array shape, and this test fails loudly if the object shape returns.
 */

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
// The shipped bundle, not the source: this test is about what the Host loads.
// (`src/service.ts` uses legacy decorators, which Node's type stripping does not
// accept, so the source file is only ever exercised through the build.)
import { XStudio } from '../lib/index.js'

/** `FiberState.ACTIVE`, spelled out because FiberState is a const enum. */
const ACTIVE = 2

/** The nine tools the Host must register, in contract order. */
const TOOLS = [
  'xst_status',
  'xst_connect',
  'xst_disconnect',
  'xst_me',
  'xst_search',
  'xst_user_tweets',
  'xst_post',
  'xst_timeline',
  'xst_activity',
]

/** A tool registry that records names instead of validating schemas. */
function fakeTools(names: string[]): { register: (definition: { name: string }) => () => void } {
  return {
    register(definition: { name: string }) {
      names.push(definition.name)
      return () => {}
    },
  }
}

describe('plugin activation', () => {
  let dir = ''
  let ctx: Context
  let names: string[]
  let fiber: { state: number }

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'xst-inject-'))
    names = []
    ctx = new Context()
    ctx.provide('tools', fakeTools(names))
    fiber = ctx.plugin(XStudio, { mock: true, client_id: 'prise-client', store_dir: dir }) as unknown as {
      state: number
    }
    await (fiber as unknown as Promise<void>)
    await new Promise(resolve => setTimeout(resolve, 50))
  })

  after(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  it('declares inject as a service list, not as {required, optional}', () => {
    const declared = (XStudio as unknown as { inject?: unknown }).inject
    assert.ok(Array.isArray(declared), 'static inject must be an array of service names')
    assert.deepEqual(declared, ['tools'])
  })

  it('reaches ACTIVE without approval, remoteAccess or typert', () => {
    assert.equal(fiber.state, ACTIVE, `fiber should be ACTIVE, got state ${String(fiber.state)}`)
  })

  it('provides the xStudio service', () => {
    assert.notEqual(ctx.get('xStudio'), undefined, 'ctx.get("xStudio") must resolve once active')
  })

  it('registers the nine xst_* tools', () => {
    assert.deepEqual([...names].sort(), [...TOOLS].sort())
  })
})
