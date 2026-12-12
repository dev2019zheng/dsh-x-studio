import type { RemoteResult, TypertRemoteContribution } from '@deepseek-ai/dsh-typert-protocol'
import { z } from 'zod/mini'
import type { XStudioRemote } from './contract.ts'

const flag = z.optional(z.boolean())
const number = z.optional(z.number())
const text = z.optional(z.string())
const inputs = {
  state: null,
  connect: z.strictObject({ timeout_s: number }),
  disconnect: z.strictObject({ keep_events: flag, reset_usage: flag }),
  account: z.strictObject({ refresh: flag }),
  feedList: z.strictObject({ kind: z.optional(z.enum(['all', 'post', 'search', 'read', 'error'])), limit: number, before: text, q: text }),
  feedRefresh: z.strictObject({ pull: flag, max_results: number }),
  postCreate: z.strictObject({ text: z.string(), reply_to: text, quote_of: text, confirmed: flag, confirm_cost: flag }),
} satisfies Record<keyof XStudioRemote, unknown>

// rc.5 discovers @Remote methods on the Host, but the browser needs its own
// contribution. The Host's SRC resolver reads the parameter name from JS.
export const contribution: TypertRemoteContribution = {
  package: 'dsh-x-studio',
  descriptors: Object.entries(inputs).map(([method, schema]) => ({
    id: 'dsh-x-studio#xStudio/' + method,
    service: 'xStudio', namespace: 'xStudio', method,
    invocation: { kind: 'direct' },
    parameters: schema === null ? [] : [{
      name: 'request', wire: 'request', source: 'json',
      codec: { mode: 'strict', typeSymbol: method + 'Request', create: () => schema },
    }],
    result: { mode: 'src-json' },
  })),
}

type Gateway = {
  [K in keyof XStudioRemote]: (...args: Parameters<XStudioRemote[K]>) =>
    Promise<RemoteResult<Awaited<ReturnType<XStudioRemote[K]>>>>
}

async function value<T>(pending: Promise<RemoteResult<T>>): Promise<T> {
  const result = await pending
  if (!result.ok) throw result.error
  return result.value
}

// Always pass one argument for request methods, even when the caller omits it.
export function bindStudio(api: Gateway): XStudioRemote {
  return {
    state: () => value(api.state()),
    connect: request => value(api.connect(request)),
    disconnect: request => value(api.disconnect(request)),
    account: request => value(api.account(request)),
    feedList: request => value(api.feedList(request)),
    feedRefresh: request => value(api.feedRefresh(request)),
    postCreate: request => value(api.postCreate(request)),
  }
}
