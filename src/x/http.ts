/**
 * The one HTTP layer between this plugin and X.
 *
 * Responsibilities, and nothing else: authentication header, timeouts, the
 * contract's retry policy, rate-limit accounting, and normalization of every
 * upstream failure into {@link XstError}. Redaction happens here because this
 * is where `fetch` failures quote the whole request.
 * @module dsh-x-studio/x/http
 */

import { XstError, asXstError, redact } from '../shared/errors.ts'
import type { JsonValue } from '../shared/errors.ts'
import {
  MAX_READ_RETRIES,
  isRetryableStatus,
  parseRateLimitHeaders,
  retryWait,
  shouldWait,
} from './ratelimit.ts'
import type { RateLimitSnapshot } from './ratelimit.ts'

/** Default total request budget. */
export const REQUEST_TIMEOUT_MS = 30_000

/** Retry policy per call site: reads may retry, writes never do. */
export type RetryPolicy = 'idempotent' | 'never'

/** Minimal logger surface this module uses. */
export interface HttpLogger {
  debug?(message: string, ...args: unknown[]): void
  warn?(message: string, ...args: unknown[]): void
}

/** Construction options for {@link XHttp}. */
export interface XHttpOptions {
  baseUrl: string
  userAgent: string
  /** Supplies the bearer token; `null` means not connected. */
  getToken: () => Promise<string | null>
  fetchImpl?: typeof fetch
  logger?: HttpLogger
  timeoutMs?: number
  maxReadRetries?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
}

/** One successful call. */
export interface XResponse<T> {
  data: T
  status: number
  headers: Headers
  requestId?: string
  rateLimit?: RateLimitSnapshot
}

/** Per-call options. */
export interface XRequestOptions {
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  auth?: boolean
  retry?: RetryPolicy
  signal?: AbortSignal
  timeoutMs?: number
}

/** Upstream problem body shapes observed from X and from the Mock server. */
interface ProblemBody {
  title?: unknown
  detail?: unknown
  type?: unknown
  error?: unknown
  error_description?: unknown
  errors?: unknown
}

/**
 * Build the endpoint label used in error shapes (`GET /2/tweets/search/recent`).
 * @param method - HTTP method.
 * @param path - path without query.
 * @returns the label.
 */
export function endpointLabel(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`
}

/**
 * Total request deadline combining the caller's signal with the timeout.
 * @param timeoutMs - per-request budget.
 * @param signal - caller cancellation.
 * @returns a signal that aborts on either.
 */
function deadline(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * Extract a short, redacted description from an upstream problem body.
 * @param body - parsed response body, when it was JSON.
 * @returns the description, or `undefined`.
 */
function describeProblem(body: unknown): JsonValue | undefined {
  if (body === null || typeof body !== 'object') return undefined
  const problem = body as ProblemBody
  const parts: Record<string, JsonValue> = {}
  for (const key of ['title', 'detail', 'type', 'error', 'error_description'] as const) {
    const value = problem[key]
    if (typeof value === 'string' && value !== '') parts[key] = redact(value)
  }
  if (Array.isArray(problem.errors)) {
    const first = problem.errors[0] as { message?: unknown } | undefined
    if (first !== undefined && typeof first.message === 'string') parts.errors = [redact(first.message)]
  }
  return Object.keys(parts).length === 0 ? undefined : (parts as JsonValue)
}

/**
 * Map one non-2xx response onto the contract's error vocabulary.
 * @param status - response status.
 * @param body - parsed body.
 * @param endpoint - endpoint label.
 * @param headers - response headers.
 * @returns the contract error.
 */
export function mapHttpError(status: number, body: unknown, endpoint: string, headers: Headers): XstError {
  const requestId = headers.get('x-request-id') ?? undefined
  const detail = describeProblem(body)
  const base: Record<string, unknown> = { endpoint }
  if (requestId !== undefined) base.request_id = requestId
  if (detail !== undefined) base.detail = detail
  if (status === 401) return new XstError('XST_TOKEN_REVOKED', `X rejected the access token (${endpoint})`, base)
  if (status === 402) return new XstError('XST_BALANCE_BLOCKED', `X billing blocked the call (${endpoint})`, base)
  if (status === 403) {
    const text = JSON.stringify(detail ?? '')
    const capped = /usage-capped|client-not-enrolled/i.test(text)
    return new XstError(
      'XST_ACCESS_DENIED',
      `X denied access to ${endpoint}${capped ? ' (app not enrolled for this endpoint)' : ''}`,
      base,
    )
  }
  if (status === 404) return new XstError('XST_NOT_FOUND', `X reported no such resource for ${endpoint}`, base)
  if (status === 429) {
    const snapshot = parseRateLimitHeaders(headers)
    const retryAfter = retryAfterMs(status, headers)
    return new XstError('XST_RATE_LIMITED', `X rate limit reached on ${endpoint}`, {
      ...base,
      retryable: true,
      ...(retryAfter === undefined ? {} : { retry_after_ms: retryAfter }),
      ...(snapshot?.remaining === undefined ? {} : { remaining: snapshot.remaining }),
    })
  }
  if (status >= 500) {
    return new XstError('XST_X_API_ERROR', `X returned ${status} for ${endpoint}`, {
      ...base,
      status,
      retryable: true,
    })
  }
  return new XstError('XST_X_API_ERROR', `X returned ${status} for ${endpoint}`, { ...base, status, retryable: false })
}

/**
 * Read the retry hint from response headers.
 * @param _status - response status (kept for symmetry with the auth headers).
 * @param headers - response headers.
 * @returns milliseconds to wait, when the response declared one.
 */
export function retryAfterMs(_status: number, headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw !== null) {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  }
  const snapshot = parseRateLimitHeaders(headers)
  if (snapshot?.reset !== undefined && snapshot.remaining === 0) {
    return Math.max(0, snapshot.reset * 1000 - Date.now())
  }
  return undefined
}

/** Thin X API client bound to one configuration. */
export class XHttp {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly maxReadRetries: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly random: () => number
  private readonly logger: HttpLogger | undefined
  private readonly getToken: () => Promise<string | null>
  private readonly userAgent: string

  constructor(options: XHttpOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.userAgent = options.userAgent
    this.getToken = options.getToken
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.maxReadRetries = options.maxReadRetries ?? MAX_READ_RETRIES
    this.sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.logger = options.logger
  }

  /**
   * Absolute URL for one API path.
   * @param path - path beginning with `/`.
   * @param query - optional query values; `undefined` is omitted.
   * @returns the URL.
   */
  url(path: string, query?: Record<string, string | number | boolean | undefined>): URL {
    const url = new URL(`${this.baseUrl}${path}`)
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue
      url.searchParams.set(key, String(value))
    }
    return url
  }

  /**
   * Call a JSON endpoint with the contract's retry policy.
   * @param method - HTTP method.
   * @param path - API path.
   * @param options - query, body, auth and retry policy.
   * @returns the decoded body and response metadata.
   * @throws {XstError} on any normalized failure.
   */
  async json<T>(method: 'GET' | 'POST' | 'DELETE' | 'PUT', path: string, options: XRequestOptions = {}): Promise<XResponse<T>> {
    const endpoint = endpointLabel(method, path)
    const retry: RetryPolicy = options.retry ?? (method === 'GET' ? 'idempotent' : 'never')
    const attempts = retry === 'idempotent' ? this.maxReadRetries + 1 : 1
    const url = this.url(path, options.query)

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': this.userAgent,
      }
      if (options.auth !== false) {
        const token = await this.getToken()
        if (token === null || token === '') {
          throw new XstError('XST_NOT_CONNECTED', `No X token available for ${endpoint}`, {
            endpoint,
            hint: 'Run xst_connect or open the X Studio panel and connect an account.',
          })
        }
        headers.authorization = `Bearer ${token}`
      }
      if (options.body !== undefined) headers['content-type'] = 'application/json'

      let response: Response
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: deadline(options.timeoutMs ?? this.timeoutMs, options.signal),
        })
      } catch (error) {
        if (options.signal?.aborted === true) throw error
        const aborted = error instanceof Error && error.name === 'AbortError'
        const cause = aborted
          ? 'timeout'
          : (error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.name : 'unknown')
        if (attempt < attempts) {
          const wait = retryWait(undefined, attempt, this.random)
          if (shouldWait(wait)) {
            this.logger?.warn?.(`x-studio: ${endpoint} network failure (${cause}); retrying in ${wait}ms`)
            await this.sleep(wait)
            continue
          }
        }
        throw new XstError(
          'XST_NETWORK',
          aborted
            ? `${endpoint} timed out after ${String(options.timeoutMs ?? this.timeoutMs)}ms (${cause})`
            : `network failure on ${endpoint} (${cause})`,
          {
            cause,
            endpoint,
            retryable: true,
            ...(aborted ? { timeout_ms: options.timeoutMs ?? this.timeoutMs } : {}),
          },
        )
      }

      const requestId = response.headers.get('x-request-id') ?? undefined
      const rateLimit = parseRateLimitHeaders(response.headers)

      if (!response.ok) {
        const body = await readBody(response)
        const failure = mapHttpError(response.status, body, endpoint, response.headers)
        const retryable = isRetryableStatus(response.status)
        if (retryable && attempt < attempts) {
          const wait = retryWait(response.headers, attempt, this.random)
          if (shouldWait(wait)) {
            this.logger?.warn?.(`x-studio: ${endpoint} -> ${response.status}; retrying in ${wait}ms`)
            await this.sleep(wait)
            continue
          }
          // Too long to sit through: report when it clears rather than retrying
          // early into the same window (which would burn it twice).
          const details = failure.details as Record<string, unknown>
          details.retry_after_ms = wait
          details.retry_after_s = Math.round(wait / 1000)
          const reset = parseRateLimitHeaders(response.headers)?.reset
          if (reset !== undefined) details.reset_at = new Date(reset * 1000).toISOString()
        }
        if (requestId !== undefined) {
          (failure.details as Record<string, unknown>).request_id = requestId
        }
        throw failure
      }

      const data = (await readBody(response)) as T
      this.logger?.debug?.(`x-studio: ${endpoint} -> ${response.status}`)
      const result: XResponse<T> = { data, status: response.status, headers: response.headers }
      if (requestId !== undefined) result.requestId = requestId
      if (rateLimit !== undefined) result.rateLimit = rateLimit
      return result
    }
    throw new XstError('XST_NETWORK', `exhausted retries for ${endpoint}`)
  }

  /**
   * Post an `application/x-www-form-urlencoded` body (the OAuth token endpoint).
   *
   * Never retried: a token exchange is not idempotent. Basic authentication is
   * used only when a client secret is configured, matching X's
   * `token_endpoint_auth_methods_supported`.
   * @param url - absolute token endpoint URL.
   * @param params - form fields.
   * @param basic - optional `client_secret_basic` credentials.
   * @returns the decoded JSON body.
   * @throws {XstError} on any normalized failure.
   */
  async form<T>(
    url: string,
    params: Record<string, string>,
    basic?: { clientId: string; clientSecret: string },
  ): Promise<T> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': this.userAgent,
    }
    if (basic !== undefined) {
      headers.authorization = `Basic ${Buffer.from(`${basic.clientId}:${basic.clientSecret}`).toString('base64')}`
    }
    const body = new URLSearchParams(params).toString()
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        signal: deadline(this.timeoutMs),
      })
    } catch (error) {
      // The token endpoint URL never carries the code itself in a log line, but
      // the raw fetch message does: keep it to the failure class only.
      throw new XstError('XST_NETWORK', `token endpoint unreachable (${error instanceof Error ? error.name : 'unknown'})`)
    }
    const payload = await readBody(response)
    if (!response.ok) {
      const problem = describeProblem(payload)
      const code = pickGrantError(payload)
      throw new XstError(
        code,
        `OAuth token endpoint returned ${response.status}`,
        problem === undefined ? {} : { detail: problem },
      )
    }
    return payload as T
  }
}

/**
 * Classify a token-endpoint failure.
 * @param body - parsed body.
 * @returns `XST_TOKEN_REVOKED` for `invalid_grant`, else `XST_X_API_ERROR`.
 */
function pickGrantError(body: unknown): 'XST_TOKEN_REVOKED' | 'XST_X_API_ERROR' {
  if (body !== null && typeof body === 'object' && (body as { error?: unknown }).error === 'invalid_grant') {
    return 'XST_TOKEN_REVOKED'
  }
  return 'XST_X_API_ERROR'
}

/**
 * Read a response body as JSON without ever throwing on malformed content.
 * @param response - fetch response.
 * @returns parsed JSON, or the raw text, or `undefined` for an empty body.
 */
async function readBody(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch {
    return { detail: redact(text.slice(0, 400)) }
  }
}
