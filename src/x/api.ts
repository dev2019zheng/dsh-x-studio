/**
 * Typed wrappers for the X API v2 endpoints this plugin uses.
 *
 * The service composes these; the tools never touch HTTP directly. Every
 * wrapper returns normalized {@link TweetSummary}/{@link AccountSummary} values
 * so the panel and the tests see one shape regardless of which endpoint ran.
 * @module dsh-x-studio/x/api
 */

import { XstError } from '../shared/errors.ts'
import type { AccountSummary, CreatedTweet, TweetSummary } from '../shared/types.ts'
import type { XHttp, XResponse } from './http.ts'

/** Fields requested for every tweet read; X omits them otherwise. */
export const TWEET_FIELDS = 'created_at,public_metrics,entities,author_id'

/** Fields requested for accounts and authors; the avatar needs `profile_image_url`. */
export const USER_FIELDS = 'username,name,profile_image_url,protected'

/** Raw tweet payload subset. */
interface RawTweet {
  id?: string
  text?: string
  created_at?: string
  author_id?: string
  edit_history_tweet_ids?: string[]
  entities?: { urls?: Array<{ url?: string }> }
  public_metrics?: Record<string, number>
}

/** Raw user payload subset. */
interface RawUser {
  id?: string
  username?: string
  name?: string
  profile_image_url?: string
  protected?: boolean
}

/** Raw list payload from any of the read endpoints. */
export interface RawList {
  data?: RawTweet[]
  includes?: { users?: RawUser[] }
  meta?: { result_count?: number; newest_id?: string; oldest_id?: string; next_token?: string }
}

/** Normalized list result. */
export interface TweetPage {
  tweets: TweetSummary[]
  nextToken?: string
  newestId?: string
  oldestId?: string
  /** Raw ids in response order; used for billing and dedupe. */
  ids: string[]
}

/** Request shape for a user-timeline read. */
export interface UserTweetsQuery {
  userId: string
  maxResults: number
  excludeReplies: boolean
  excludeReposts: boolean
  paginationToken?: string
  me?: boolean
}

/** Request shape for a search. */
export interface SearchQuery {
  query: string
  maxResults: number
  sortOrder: 'recency' | 'relevancy'
  nextToken?: string
}

/** Request shape for a post. */
export interface PostInput {
  text: string
  replyTo?: string
  quoteOf?: string
}

/**
 * Permission URL for a tweet, using the public web shape.
 * @param id - tweet id.
 * @param username - author handle, when known.
 * @returns the URL the panel links to.
 */
export function tweetUrl(id: string, username?: string): string {
  return username === undefined || username === '' ? `https://x.com/i/status/${id}` : `https://x.com/${username}/status/${id}`
}

/**
 * Map one raw tweet plus its author table into the contract shape.
 * @param tweet - raw tweet.
 * @param authors - `includes.users` by id.
 * @returns the normalized tweet.
 */
function mapTweet(tweet: RawTweet, authors: Map<string, RawUser>): TweetSummary {
  const id = tweet.id ?? ''
  const author = tweet.author_id === undefined ? undefined : authors.get(tweet.author_id)
  const summary: TweetSummary = { id, text: tweet.text ?? '', url: tweetUrl(id, author?.username) }
  if (tweet.created_at !== undefined) summary.created_at = tweet.created_at
  if (tweet.author_id !== undefined) {
    summary.author = { id: tweet.author_id, ...(author?.username === undefined ? {} : { username: author.username }) }
  }
  return summary
}

/**
 * Map one raw user into the account shape.
 * @param user - raw user.
 * @returns the normalized account.
 */
export function mapUser(user: RawUser): AccountSummary {
  const account: AccountSummary = {
    id: user.id ?? '',
    username: user.username ?? '',
    name: user.name ?? '',
  }
  if (user.profile_image_url !== undefined) account.avatar_url = user.profile_image_url
  if (user.protected !== undefined) account.protected = user.protected
  return account
}

/**
 * Normalize a list payload.
 * @param body - raw list payload.
 * @returns the page.
 */
/**
 * Normalize a single-object or list payload into a list.
 * @param value - one tweet, a list of tweets, or nothing.
 * @returns the list form.
 */
function asArray(value: RawTweet | RawTweet[] | undefined): RawTweet[] | undefined {
  if (value === undefined) return undefined
  return Array.isArray(value) ? value : [value]
}

function mapPage(body: RawList | undefined): TweetPage {
  const authors = new Map<string, RawUser>()
  for (const user of body?.includes?.users ?? []) {
    if (user.id !== undefined) authors.set(user.id, user)
  }
  const tweets = (body?.data ?? []).map(tweet => mapTweet(tweet, authors))
  const page: TweetPage = { tweets, ids: tweets.map(tweet => tweet.id) }
  const nextToken = body?.meta?.next_token
  if (nextToken !== undefined) page.nextToken = nextToken
  if (body?.meta?.newest_id !== undefined) page.newestId = body.meta.newest_id
  if (body?.meta?.oldest_id !== undefined) page.oldestId = body.meta.oldest_id
  return page
}

/** X API v2 endpoints used by this plugin. */
export class XApi {
  constructor(readonly http: XHttp) {}

  /**
   * `GET /2/users/me` — the authenticated account.
   * @param userFields - extra `user.fields`.
   * @returns the account and whether it came from cache (always false here).
   */
  async me(userFields?: readonly string[]): Promise<AccountSummary> {
    const fields = userFields === undefined || userFields.length === 0 ? USER_FIELDS : userFields.join(',')
    const response = await this.http.json<{ data?: RawUser }>('GET', '/2/users/me', {
      query: { 'user.fields': fields },
    })
    return mapUser(response.data?.data ?? {})
  }

  /**
   * `GET /2/users/by/username/:username`.
   * @param username - handle without `@`.
   * @returns the account.
   */
  async userByUsername(username: string): Promise<AccountSummary> {
    const handle = username.replace(/^@/, '')
    const response = await this.http.json<{ data?: RawUser }>('GET', `/2/users/by/username/${encodeURIComponent(handle)}`, {
      query: { 'user.fields': USER_FIELDS },
    })
    return mapUser(response.data?.data ?? {})
  }

  /**
   * `GET /2/users/:id/timelines/reverse_chronological` — the owned timeline.
   * @param query - user, page size and exclusions.
   * @returns the page.
   */
  async homeTimeline(query: UserTweetsQuery): Promise<TweetPage> {
    const exclude: string[] = []
    if (query.excludeReplies) exclude.push('replies')
    if (query.excludeReposts) exclude.push('retweets')
    const response = await this.http.json<RawList>(
      'GET',
      `/2/users/${encodeURIComponent(query.userId)}/timelines/reverse_chronological`,
      {
        query: {
          'tweet.fields': TWEET_FIELDS,
          'user.fields': USER_FIELDS,
          expansions: 'author_id',
          max_results: query.maxResults,
          ...(exclude.length === 0 ? {} : { exclude: exclude.join(',') }),
          ...(query.paginationToken === undefined ? {} : { pagination_token: query.paginationToken }),
        },
      },
    )
    return mapPage(response.data)
  }

  /**
   * `GET /2/users/:id/tweets` — a user's posts.
   * @param query - user, page size and exclusions.
   * @returns the page.
   */
  async userTweets(query: UserTweetsQuery): Promise<TweetPage> {
    const exclude: string[] = []
    if (query.excludeReplies) exclude.push('replies')
    if (query.excludeReposts) exclude.push('retweets')
    const response = await this.http.json<RawList>('GET', `/2/users/${encodeURIComponent(query.userId)}/tweets`, {
      query: {
        'tweet.fields': TWEET_FIELDS,
        'user.fields': USER_FIELDS,
        expansions: 'author_id',
        max_results: query.maxResults,
        ...(exclude.length === 0 ? {} : { exclude: exclude.join(',') }),
        ...(query.paginationToken === undefined ? {} : { pagination_token: query.paginationToken }),
      },
    })
    return mapPage(response.data)
  }

  /**
   * `GET /2/tweets/search/recent`.
   * @param query - text, page size and ordering.
   * @returns the page.
   */
  async searchRecent(query: SearchQuery): Promise<TweetPage> {
    if (query.query.length > 512) {
      throw new XstError('XST_INVALID_INPUT', 'query must be 512 characters or fewer', { field: 'query' })
    }
    const response = await this.http.json<RawList>('GET', '/2/tweets/search/recent', {
      query: {
        query: query.query,
        'tweet.fields': TWEET_FIELDS,
        'user.fields': USER_FIELDS,
        expansions: 'author_id',
        max_results: query.maxResults,
        sort_order: query.sortOrder,
        ...(query.nextToken === undefined ? {} : { next_token: query.nextToken }),
      },
    })
    return mapPage(response.data)
  }

  /**
   * `GET /2/tweets/:id`.
   * @param id - tweet id.
   * @returns the tweet.
   */
  async tweet(id: string): Promise<TweetSummary> {
    const response = await this.http.json<{ data?: RawTweet | RawTweet[]; includes?: RawList['includes'] }>(
      'GET',
      `/2/tweets/${encodeURIComponent(id)}`,
      { query: { 'tweet.fields': TWEET_FIELDS, 'user.fields': USER_FIELDS, expansions: 'author_id' } },
    )
    const body = response.data
    // `GET /2/tweets/:id` answers with one object, list endpoints with an array.
    const page = mapPage({ data: asArray(body?.data), includes: body?.includes })
    const tweet = page.tweets[0]
    if (tweet === undefined) {
      throw new XstError('XST_NOT_FOUND', `tweet ${id} was not returned`, { resource: 'tweet' })
    }
    return tweet
  }

  /**
   * `POST /2/tweets`.
   *
   * Returns the response too, because the settle step re-prices the post from
   * `entities.urls` instead of guessing from the text.
   * @param input - text and optional reply/quote targets.
   * @returns the created tweet and the raw response.
   */
  async createPost(input: PostInput): Promise<{ tweet: CreatedTweet; response: XResponse<{ data?: RawTweet }> }> {
    const body: Record<string, unknown> = { text: input.text }
    if (input.replyTo !== undefined) body.reply = { in_reply_to_tweet_id: input.replyTo }
    if (input.quoteOf !== undefined) body.quote = { quote_tweet_id: input.quoteOf }
    const response = await this.http.json<{ data?: RawTweet }>('POST', '/2/tweets', {
      body,
      // Ask for the same shape a read returns: without it the settle step cannot
      // see `entities.urls` and a link surcharge would never be refunded.
      query: { 'tweet.fields': TWEET_FIELDS },
    })
    const created = response.data?.data
    if (created?.id === undefined) {
      throw new XstError('XST_X_API_ERROR', 'X created the post but returned no id', { endpoint: 'POST /2/tweets' })
    }
    return {
      tweet: { id: created.id, text: created.text ?? input.text, url: tweetUrl(created.id) },
      response,
    }
  }

  /**
   * `DELETE /2/tweets/:id`; exposed for operator recovery, not as a tool.
   * @param id - tweet id.
   * @returns nothing.
   */
  async deletePost(id: string): Promise<void> {
    await this.http.json<{ data?: { deleted?: boolean } }>('DELETE', `/2/tweets/${encodeURIComponent(id)}`)
  }

  /**
   * Count link entities on a created tweet.
   * @param response - the create response.
   * @returns the number of `entities.urls` entries.
   */
  static urlCount(response: XResponse<{ data?: RawTweet }>): number {
    return response.data?.data?.entities?.urls?.length ?? 0
  }
}
