/**
 * The nine model-facing tools.
 *
 * Every tool is a thin shell over one method of {@link XStudio}: the cost gate,
 * the approval gate, the usage ledger and the activity log all live in the
 * service so the panel and PTC callers get the same behaviour. Descriptions
 * state what the call costs, because the model — not the plugin — decides
 * whether a read is worth its price.
 * @module dsh-x-studio/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ResolvedConfig } from './config.ts'
import { asXstError } from './shared/errors.ts'
import type { JsonValue } from './shared/errors.ts'
import type { EventKind, TweetSummary } from './shared/types.ts'
import type { XStudio } from './service.ts'

/**
 * Clamp an optional integer argument into an inclusive range.
 *
 * The tool DSL has no `minimum`/`maximum`, so bounds are enforced here: the
 * schema carries them in prose, this function makes them true.
 * @param value - caller-provided number, possibly absent.
 * @param min - inclusive lower bound.
 * @param max - inclusive upper bound.
 * @param fallback - value used when nothing was provided.
 * @returns the clamped integer.
 */
function bounded(value: number | undefined, min: number, max: number, fallback: number): number {
  const chosen = value ?? fallback
  return Math.min(Math.max(Math.trunc(chosen), min), max)
}

/** Kinds the activity tool accepts. */
const EVENT_KINDS = ['all', 'post', 'search', 'read', 'error'] as const

/**
 * One text block for a tool result.
 * @param text - message for the model.
 * @returns the content blocks.
 */
function text(text: string): ContentBlock[] {
  return [{ type: 'text', text }]
}

/**
 * Narrow a tool result to the JSON value the registry requires.
 * @param value - the result object.
 * @returns the same object, typed for the registry.
 */
function payload(value: object): Record<string, JsonValue> {
  return value as unknown as Record<string, JsonValue>
}

/**
 * Render a tool value: the human-facing `text` field when the result carries
 * one, otherwise the whole value as JSON.
 * @param value - tool result.
 * @returns the content blocks.
 */
function renderValue(value: unknown): ContentBlock[] {
  const carried = (value as { text?: unknown }).text
  return typeof carried === 'string' ? text(carried) : text(JSON.stringify(value))
}

/**
 * Render a priced read as one paragraph plus one line per post.
 * @param label - what was read.
 * @param result - the read outcome.
 * @returns the content blocks.
 */
function renderRead(label: string, result: { tweets: TweetSummary[]; next_token?: string; cost_estimate: { usd: number } }): string {
  const lines = result.tweets.map(tweet => {
    const author = tweet.author === undefined ? '' : `@${tweet.author.username} `
    const stamp = tweet.created_at === undefined ? '' : `${tweet.created_at} `
    return `- ${stamp}${author}${tweet.id}: ${oneLine(tweet.text)}`
  })
  const footer = [
    `${label}: ${String(result.tweets.length)} post(s), $${result.cost_estimate.usd.toFixed(3)}.`,
    result.next_token === undefined ? 'No further page.' : `next_token: ${result.next_token}`,
  ]
  return [...footer, ...lines].join('\n')
}

/**
 * Collapse whitespace so one post occupies one line.
 * @param value - post text.
 * @returns the flattened text.
 */
function oneLine(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length <= 200 ? flat : `${flat.slice(0, 199)}…`
}

/** Price hint shared by the read tools. */
const READ_PRICE_HINT = 'Each call bills the posts it returns (standard $0.005/post, own timeline $0.001/post) and stops at the monthly cap.'

/** Price hint for posting. */
const POST_PRICE_HINT =
  'Posting costs $0.015, or $0.200 when the text contains a URL, which needs confirm_cost: true. Sending is irreversible.'

/**
 * Register every tool on the owning context.
 * @param ctx - context that owns the registrations.
 * @param studio - the service behind them.
 * @param config - resolved plugin config, for price hints and Mock warnings.
 * @returns one disposer per tool.
 */
export function registerTools(ctx: Context, studio: XStudio, config: ResolvedConfig): Array<() => void> {
  const mockNote = config.mock ? ' Mock mode is on: the call goes to the local Mock X server and costs nothing real.' : ''

  const status = defineTool({
    name: 'xst_status',
    description:
      `Report the X Studio connection, the token's expiry, this month's spend and how many events are stored. ` +
      `Call it before other X tools when the connection state is unknown; it costs nothing and writes no event.${mockNote}`,
    parameters: {},
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute() {
      const report = await studio.status()
      const state = report.state
      const who = state.status === 'connected' && state.account !== undefined ? `@${state.account.username}` : state.status
      const lines = [
        `state: ${who}${state.mock ? ' (mock)' : ''}`,
        `month: ${report.usage.month}, post reads ${String(report.usage.post_reads)}/${String(report.usage.cap)}, $${report.usage.usd.toFixed(3)}`,
        `events: ${String(report.events.count)} (+${String(report.events.dropped)} dropped) at ${report.events.path}`,
        ...report.warnings.map(warning => `warning: ${warning}`),
      ]
      return payload({ ...report, summary: lines.join('\n') })
    },
  })

  const connect = defineTool({
    name: 'xst_connect',
    description:
      'Start the OAuth 2.0 PKCE authorization for the X account and return a URL for the human to open. ' +
      'The answer can only be "pending": the browser has to finish the grant, so call xst_status afterwards. ' +
      `One authorization per account: granting on a second device revokes the first. Costs nothing.${mockNote}`,
    parameters: {
      timeout_s: {
        type: 'integer',
        title: 'Listener lifetime',
        description: 'How long the loopback listener waits for the browser, in seconds (30–300).',
        default: 120,
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const outcome = await studio.connect(args.timeout_s ?? 120)
      if (outcome.status === 'pending') {
        return payload({
          status: outcome.status,
          notice: outcome.notice,
          authorize_url: outcome.authorize_url,
          redirect_uri: outcome.redirect_uri,
          expires_at: outcome.expires_at,
        })
      }
      return payload({ status: outcome.status, account: outcome.status === 'connected' ? outcome.account ?? null : null })
    },
  })

  const disconnect = defineTool({
    name: 'xst_disconnect',
    description:
      'Forget the stored X grant and (by default) keep both the activity history and the month\'s accounting. ' +
      `Use it when the token is broken, or to hand the machine back clean. Costs nothing.${mockNote}`,
    parameters: {
      keep_events: {
        type: 'boolean',
        title: 'Keep history',
        description: 'Leave the activity log in place (default true).',
        default: true,
      },
      reset_usage: {
        type: 'boolean',
        title: 'Reset spend counters',
        description: 'Also zero this month\'s Post/User read counters and spend (default false: the money already spent stays on the books).',
        default: false,
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const result = await studio.disconnect(args.keep_events ?? true, args.reset_usage === true)
      return payload({
        ok: true,
        state: result.state.status,
        events_kept: result.events_kept,
        usage_kept: result.usage_kept,
      })
    },
  })

  const me = defineTool({
    name: 'xst_me',
    description:
      `Read the authenticated account (handle, name, id, follower count when present). ` +
      `The answer is cached for ten minutes; pass refresh: true to spend a user read ($0.010).${mockNote}`,
    parameters: {
      refresh: {
        type: 'boolean',
        title: 'Refresh',
        description: 'Spend a request even when the cached account is fresh.',
        default: false,
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const result = await studio.me(args.refresh ?? false)
      if (result.account === undefined) {
        return payload({ connected: false, notice: 'No X account is connected. Run xst_connect first.' })
      }
      return payload({
        connected: true,
        cached: result.cached,
        account: result.account,
        handle: `@${result.account.username}`,
        cost_usd: result.cost_estimate.usd,
      })
    },
  })

  const search = defineTool({
    name: 'xst_search',
    description:
      `Search recent posts on X (the last seven days). ${READ_PRICE_HINT} ` +
      `Quote a phrase, use -word to exclude, from:user or lang:zh to narrow. ` +
      `Reads are deduplicated per UTC day, so a repeated search same-day costs less.${mockNote}`,
    parameters: {
      query: {
        type: 'string',
        title: 'Search query',
        description: 'X search operators; 512 characters at most, and never empty.',
        required: true,
      },
      max_results: {
        type: 'integer',
        title: 'Posts per page',
        description: 'How many posts to bill and return (10–100; X rejects smaller pages).',
        default: 10,
      },
      sort_order: {
        type: 'string',
        title: 'Order',
        description: 'recency for the newest first, relevancy for best match.',
        enum: ['recency', 'relevancy'],
        default: 'recency',
      },
      next_token: {
        type: 'string',
        title: 'Next page',
        description: 'The next_token a previous call returned.',
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const result = await studio.search({
        query: args.query,
        maxResults: bounded(args.max_results, 10, 100, 10),
        sortOrder: args.sort_order ?? 'recency',
        ...(args.next_token === undefined ? {} : { nextToken: args.next_token }),
      })
      return payload({ ...result, text: renderRead('search', result) })
    },
  })

  const userTweets = defineTool({
    name: 'xst_user_tweets',
    description:
      `Read the posts a user wrote. ${READ_PRICE_HINT} ` +
      `Pass me: true for the connected account (owned price, $0.001), or a username / user_id for someone else ` +
      `(a handle lookup adds one user read, $0.010). Excluding replies and reposts saves reads.${mockNote}`,
    parameters: {
      username: {
        type: 'string',
        title: 'Handle',
        description: 'Target handle, with or without the leading @.',
      },
      user_id: {
        type: 'string',
        title: 'User id',
        description: 'Numeric id, when the handle is not known.',
      },
      me: {
        type: 'boolean',
        title: 'My posts',
        description: 'Read the connected account\'s own posts at the cheaper owned price.',
        default: false,
      },
      max_results: {
        type: 'integer',
        title: 'Posts per page',
        description: 'How many posts to bill and return (5–100).',
        default: 20,
      },
      exclude_replies: {
        type: 'boolean',
        title: 'Skip replies',
        description: 'Leave replies out of the page.',
        default: true,
      },
      exclude_reposts: {
        type: 'boolean',
        title: 'Skip reposts',
        description: 'Leave reposts out of the page.',
        default: true,
      },
      pagination_token: {
        type: 'string',
        title: 'Next page',
        description: 'The next_token a previous call returned.',
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const result = await studio.userTweets({
        ...(args.username === undefined ? {} : { username: args.username }),
        ...(args.user_id === undefined ? {} : { userId: args.user_id }),
        me: args.me ?? false,
        maxResults: bounded(args.max_results, 5, 100, 20),
        excludeReplies: args.exclude_replies ?? true,
        excludeReposts: args.exclude_reposts ?? true,
        ...(args.pagination_token === undefined ? {} : { paginationToken: args.pagination_token }),
      })
      return payload({ ...result, text: renderRead(`user posts (${result.pricing_tier})`, result) })
    },
  })

  const post = defineTool({
    name: 'xst_post',
    description:
      `Publish one post to X. ${POST_PRICE_HINT} ` +
      `The profile may require human approval before the request is sent, so the call can wait. ` +
      `Never post the same text twice: a retry creates a second post and bills again.${mockNote}`,
    parameters: {
      text: {
        type: 'string',
        title: 'Post text',
        description: 'The post body, 4000 characters or fewer, and never empty.',
        required: true,
      },
      reply_to: {
        type: 'string',
        title: 'Reply to',
        description: 'Tweet id this post answers.',
      },
      quote_of: {
        type: 'string',
        title: 'Quote',
        description: 'Tweet id this post quotes; mutually exclusive with reply_to.',
      },
      confirm_cost: {
        type: 'boolean',
        title: 'Confirm surcharge',
        description: 'Required when the text contains a URL, which costs $0.200 instead of $0.015.',
        default: false,
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args, exec) {
      const outcome = await studio.post(
        {
          text: args.text,
          ...(args.reply_to === undefined ? {} : { replyTo: args.reply_to }),
          ...(args.quote_of === undefined ? {} : { quoteOf: args.quote_of }),
          confirmCost: args.confirm_cost ?? false,
        },
        { agent: exec.agent, callId: String(exec.callId), signal: exec.signal },
      )
      return payload({
        ok: true,
        tweet: outcome.tweet,
        url: outcome.tweet.url,
        approval: outcome.approval,
        cost_usd: outcome.cost_estimate.usd,
        text: `Posted ${outcome.tweet.url} ($${outcome.cost_estimate.usd.toFixed(3)}, approval: ${outcome.approval}).`,
      })
    },
  })

  const timeline = defineTool({
    name: 'xst_timeline',
    description:
      `Read the connected account's home timeline — the backwards-chronological feed X serves for it. ` +
      `This is the owned endpoint, so a post read costs $0.001 rather than $0.005. ${READ_PRICE_HINT}${mockNote}`,
    parameters: {
      max_results: {
        type: 'integer',
        title: 'Posts per page',
        description: 'How many posts to bill and return (1–100).',
        default: 20,
      },
      exclude_replies: {
        type: 'boolean',
        title: 'Skip replies',
        description: 'Leave replies out of the page.',
        default: false,
      },
      exclude_reposts: {
        type: 'boolean',
        title: 'Skip reposts',
        description: 'Leave reposts out of the page.',
        default: false,
      },
      pagination_token: {
        type: 'string',
        title: 'Next page',
        description: 'The next_token a previous call returned.',
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const result = await studio.timeline({
        maxResults: bounded(args.max_results, 1, 100, 20),
        excludeReplies: args.exclude_replies ?? false,
        excludeReposts: args.exclude_reposts ?? false,
        ...(args.pagination_token === undefined ? {} : { paginationToken: args.pagination_token }),
      })
      return payload({ ...result, text: renderRead('home timeline', result) })
    },
  })

  const activity = defineTool({
    name: 'xst_activity',
    description:
      'Read X Studio\'s own activity log: what was posted, searched and read, with each call\'s cost and any error. ' +
      `Use it to answer "what did you do on X" or to inspect a failure; it costs nothing and calls no X endpoint.${mockNote}`,
    parameters: {
      kind: {
        type: 'string',
        title: 'Kind',
        description: 'Filter by event kind.',
        enum: EVENT_KINDS,
        default: 'all',
      },
      q: {
        type: 'string',
        title: 'Text filter',
        description: 'Match summary, query or error text.',
      },
      limit: {
        type: 'integer',
        title: 'Page size',
        description: 'Events per page (1–100).',
        default: 20,
      },
      before: {
        type: 'string',
        title: 'Cursor',
        description: 'The next_cursor a previous call returned.',
      },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: true },
      render: (_args, value) => renderValue(value),
    },
    async execute(args) {
      const page = await studio.activity({
        kind: (args.kind ?? 'all') as EventKind | 'all',
        ...(args.q === undefined ? {} : { q: args.q }),
        limit: bounded(args.limit, 1, 100, 20),
        ...(args.before === undefined ? {} : { before: args.before }),
      })
      const lines = page.items.map(
        item => `- ${item.created_at} ${item.kind} ${item.status} $${item.cost_estimate.usd.toFixed(3)} ${item.summary}`,
      )
      return payload({
        ...page,
        text: [`history: ${String(page.total)} event(s), $${page.cost_total_usd.toFixed(3)} in this page.`, ...lines].join('\n'),
      })
    },
  })

  return [status, connect, disconnect, me, search, userTweets, post, timeline, activity].map(definition =>
    ctx.tools.register(definition),
  )
}

/**
 * One `xst_post` failure as the model should read it.
 * @param error - thrown value.
 * @returns the message text.
 */
export function describeFailure(error: unknown): string {
  const failure = asXstError(error)
  return `${failure.code}: ${failure.message}`
}
