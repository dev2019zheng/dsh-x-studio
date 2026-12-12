/**
 * OAuth2 authorization-code flow with PKCE (S256) and a loopback callback.
 *
 * Facts this file encodes, all measured against X's 2026 metadata: only S256 is
 * offered, only `none` and `client_secret_basic` client authentication are
 * accepted, the redirect must be `127.0.0.1` (not `localhost`), and one
 * (app, user) pair holds a single live grant.
 * @module dsh-x-studio/x/oauth
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { XstError } from '../shared/errors.ts'

/** Pair produced for one authorization attempt. */
export interface PkcePair {
  verifier: string
  challenge: string
}

/** Default listener lifetime for a pending authorization. */
export const DEFAULT_AUTH_TIMEOUT_MS = 120_000

/** Callback path registered on the X app. */
export const CALLBACK_PATH = '/callback'

/**
 * base64url encoding without padding, as RFC 7636 requires.
 * @param buffer - bytes to encode.
 * @returns the base64url string.
 */
export function base64url(buffer: Buffer): string {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Create a PKCE verifier/challenge pair (43-char verifier, 43-char challenge).
 * @param random - injectable byte source.
 * @returns the pair.
 */
export function createPkce(random: (size: number) => Buffer = randomBytes): PkcePair {
  const verifier = base64url(random(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

/**
 * Create an opaque `state` value.
 * @param random - injectable byte source.
 * @returns 32 random bytes as base64url (43 chars).
 */
export function createState(random: (size: number) => Buffer = randomBytes): string {
  return base64url(random(32))
}

/**
 * Compare two `state` values without leaking timing.
 * @param expected - the value this plugin generated.
 * @param received - the value the callback carried.
 * @returns whether they match exactly.
 */
export function stateMatches(expected: string, received: string | null | undefined): boolean {
  if (received === null || received === undefined) return false
  const left = Buffer.from(expected)
  const right = Buffer.from(received)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** Input for {@link buildAuthorizeUrl}. */
export interface AuthorizeUrlOptions {
  endpoint: string
  clientId: string
  redirectUri: string
  state: string
  challenge: string
  scopes: readonly string[]
}

/**
 * Build the browser URL the user opens to grant access.
 * @param options - endpoint, client, state and challenge.
 * @returns the absolute authorize URL.
 */
export function buildAuthorizeUrl(options: AuthorizeUrlOptions): string {
  const url = new URL(options.endpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', options.clientId)
  url.searchParams.set('redirect_uri', options.redirectUri)
  url.searchParams.set('scope', options.scopes.join(' '))
  url.searchParams.set('state', options.state)
  url.searchParams.set('code_challenge', options.challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  return url.toString()
}

/** Outcome of one loopback callback. */
export interface CallbackResult {
  code?: string
  state?: string
  error?: string
  error_description?: string
  /** True when the listener closed before any callback arrived. */
  timeout: boolean
}

/** A running listener waiting for the browser redirect. */
export interface CallbackServer {
  redirectUri: string
  expiresAt: Date
  /** Resolves once the browser comes back (or the listener times out). */
  wait: Promise<CallbackResult>
  /** Stop listening and settle `wait`. */
  close: () => Promise<void>
}

/**
 * Start the loopback listener for one authorization attempt.
 *
 * Binds `127.0.0.1` only, answers `/callback`, and ignores every other path so a
 * stray request cannot finish the flow. The callback is settled only when its
 * `state` matches this attempt: a request with a missing or different state is
 * answered `400` and the listener stays open for the real redirect. The listener
 * closes itself after one settlement or on timeout.
 * @param options - port, path expectations and lifetime.
 * @returns the running listener.
 * @throws {XstError} `XST_NETWORK` when the port cannot be bound.
 */
export async function waitForCallback(options: {
  port: number
  /** The `state` this attempt minted; a callback with another state is ignored. */
  expectedState: string
  timeoutMs?: number
  now?: () => number
}): Promise<CallbackServer> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS
  const now = options.now ?? Date.now
  const redirect = `http://127.0.0.1:${options.port}${CALLBACK_PATH}`
  const expiresAt = new Date(now() + timeoutMs)

  let settle: (result: CallbackResult) => void = () => {}
  const wait = new Promise<CallbackResult>((resolve) => {
    settle = resolve
  })

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', redirect)
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('not found\n')
      return
    }
    const received = url.searchParams.get('state')
    if (!stateMatches(options.expectedState, received)) {
      // Do not settle: the real redirect may still be on its way, and a forged
      // or stale one must not be able to finish (or break) this attempt.
      response.writeHead(400, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      })
      response.end(
        `<!doctype html><meta charset="utf-8"><title>X Studio</title>`
        + '<p>This authorization response does not belong to the request that is waiting. Nothing was changed.</p>',
      )
      return
    }
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    if (code === null && error === null) {
      // A bare `/callback` hit (or a half-written one) carries nothing to settle.
      response.writeHead(400, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'close',
      })
      response.end(
        `<!doctype html><meta charset="utf-8"><title>X Studio</title>`
        + '<p>Nothing to do: this response carried neither an authorization code nor an error.</p>',
      )
      return
    }
    const result: CallbackResult = {
      timeout: false,
      state: received!,
      ...(code === null ? {} : { code }),
      ...(error === null ? {} : { error }),
      ...(url.searchParams.get('error_description') === null
        ? {}
        : { error_description: url.searchParams.get('error_description')! }),
    }
    const ok = result.error === undefined
    response.writeHead(ok ? 200 : 400, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'close',
    })
    response.end(
      `<!doctype html><meta charset="utf-8"><title>X Studio</title>`
      + `<p>${ok ? 'Authorization received. You can close this tab and return to DeepSeek Harness.' : 'Authorization was not granted.'}</p>`,
    )
    settle(result)
    setTimeout(() => void close(), 10).unref?.()
  })

  const close = async (): Promise<void> => {
    if (!server.listening) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
  } catch (error) {
    const cause = error instanceof Error ? (error as { code?: string }).code ?? error.message : String(error)
    throw new XstError(
      'XST_NETWORK',
      `Cannot listen on 127.0.0.1:${options.port} for the OAuth callback (${cause})`,
      { endpoint: `GET ${CALLBACK_PATH}`, detail: { hint: 'Another process may hold the callback port; change callback_port.' } },
    )
  }

  const timer = setTimeout(() => {
    settle({ timeout: true })
    void close()
  }, timeoutMs)
  timer.unref?.()

  return {
    redirectUri: redirect,
    expiresAt,
    wait: wait.finally(() => clearTimeout(timer)),
    close,
  }
}

/** Token endpoint payload, exactly as X returns it. */
export interface TokenResponse {
  access_token: string
  refresh_token?: string
  token_type: string
  expires_in: number
  scope?: string
}

/** Minimal token-endpoint transport; {@link XHttp} provides it in production. */
export interface TokenTransport {
  form<T>(url: string, params: Record<string, string>, basic?: { clientId: string; clientSecret: string }): Promise<T>
}

/** Shared token-endpoint options. */
export interface TokenEndpointOptions {
  tokenUrl: string
  clientId: string
  clientSecret?: string
}

/**
 * Basic-auth credentials, only when a confidential client is configured.
 * @param options - client identity.
 * @returns credentials for `client_secret_basic`, or `undefined` for a public client.
 */
function basicCredentials(options: TokenEndpointOptions): { clientId: string; clientSecret: string } | undefined {
  const secret = options.clientSecret?.trim() ?? ''
  if (secret === '') return undefined
  return { clientId: options.clientId, clientSecret: secret }
}

/**
 * Exchange an authorization code for tokens.
 * @param transport - token endpoint transport.
 * @param options - endpoint and client identity.
 * @param input - code, verifier and redirect URI.
 * @returns the token payload.
 */
export async function exchangeCode(
  transport: TokenTransport,
  options: TokenEndpointOptions,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<TokenResponse> {
  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
    client_id: options.clientId,
  }
  return transport.form<TokenResponse>(options.tokenUrl, params, basicCredentials(options))
}

/**
 * Refresh an access token.
 * @param transport - token endpoint transport.
 * @param options - endpoint and client identity.
 * @param refreshToken - the stored refresh token.
 * @returns the token payload (X may omit a new refresh token).
 */
export async function refreshAccessToken(
  transport: TokenTransport,
  options: TokenEndpointOptions,
  refreshToken: string,
): Promise<TokenResponse> {
  const params: Record<string, string> = {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: options.clientId,
  }
  return transport.form<TokenResponse>(options.tokenUrl, params, basicCredentials(options))
}

/**
 * Scope list from a token response.
 * @param response - token payload.
 * @returns the granted scopes.
 */
export function grantedScopes(response: TokenResponse): string[] {
  return (response.scope ?? '').split(/\s+/).filter(Boolean)
}
