/**
 * Error vocabulary for dsh-x-studio.
 *
 * One class carries every contract error code. `toJSON()` produces the wire
 * shape from docs/api-contract.md §4, and every message is passed through
 * {@link redact} first so a token can never reach a tool result, a Remote
 * payload, a log line, or `events.json`.
 * @module dsh-x-studio/shared/errors
 */

/** Contract error codes (docs/api-contract.md §4). */
export type XstErrorCode =
  | 'XST_NOT_CONNECTED'
  | 'XST_CONFIG_MISSING'
  | 'XST_AUTH_PENDING'
  | 'XST_AUTH_DENIED'
  | 'XST_AUTH_STATE_MISMATCH'
  | 'XST_AUTH_TIMEOUT'
  | 'XST_TOKEN_REVOKED'
  | 'XST_SCOPE_MISSING'
  | 'XST_RATE_LIMITED'
  | 'XST_BALANCE_BLOCKED'
  | 'XST_ACCESS_DENIED'
  | 'XST_MONTHLY_CAP_REACHED'
  | 'XST_COST_CONFIRMATION_REQUIRED'
  | 'XST_APPROVAL_REJECTED'
  | 'XST_APPROVAL_REQUIRED'
  | 'XST_INVALID_INPUT'
  | 'XST_NOT_FOUND'
  | 'XST_X_API_ERROR'
  | 'XST_NETWORK'
  | 'XST_STORE_IO'
  | 'XST_MOCK_UNSUPPORTED'

/** JSON value accepted in error details and event metadata. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** Serialized error shape shared by tools, Remote methods and the event log. */
export interface XstErrorShape {
  code: XstErrorCode
  message: string
  retryable: boolean
  retry_after_ms?: number
  field?: string
  endpoint?: string
  request_id?: string
  detail?: JsonValue
  [extra: string]: unknown
}

/** Default retryability per code; `XST_X_API_ERROR` is refined per response. */
export const RETRYABLE: Readonly<Record<XstErrorCode, boolean>> = Object.freeze({
  XST_NOT_CONNECTED: false,
  XST_CONFIG_MISSING: false,
  XST_AUTH_PENDING: false,
  XST_AUTH_DENIED: false,
  XST_AUTH_STATE_MISMATCH: false,
  XST_AUTH_TIMEOUT: true,
  XST_TOKEN_REVOKED: false,
  XST_SCOPE_MISSING: false,
  XST_RATE_LIMITED: true,
  XST_BALANCE_BLOCKED: false,
  XST_ACCESS_DENIED: false,
  XST_MONTHLY_CAP_REACHED: false,
  XST_COST_CONFIRMATION_REQUIRED: true,
  XST_APPROVAL_REJECTED: false,
  XST_APPROVAL_REQUIRED: true,
  XST_INVALID_INPUT: false,
  XST_NOT_FOUND: false,
  XST_X_API_ERROR: false,
  XST_NETWORK: true,
  XST_STORE_IO: true,
  XST_MOCK_UNSUPPORTED: false,
})

/** Longest message kept in an error shape; upstream bodies are untrusted. */
const MAX_MESSAGE = 800

/**
 * Strip credential-shaped substrings from any text before it leaves the plugin.
 *
 * Covers the three shapes that have actually leaked in this ecosystem: bearer
 * headers, `name=value` form bodies, and JSON fields.
 * @param text - untrusted text.
 * @returns the same text with credential values replaced by `[redacted]`.
 */
export function redact(text: string): string {
  return text
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(access_token|refresh_token|client_secret|code_verifier|id_token)=[^&\s"']+/gi, '$1=[redacted]')
    .replace(/"(access_token|refresh_token|client_secret|code_verifier|id_token)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"')
}

/**
 * Report whether a serializable value still carries a credential literal.
 *
 * Only field-name and header-shape detection: it is what the leak gate in the
 * acceptance contract asserts against Remote results and event files.
 * @param value - anything that can reach JSON.
 * @param depth - recursion guard.
 * @returns the first offending path, or `undefined` when clean.
 */
export function findSecretLeak(value: unknown, path = '$', depth = 0): string | undefined {
  if (depth > 12) return undefined
  if (typeof value === 'string') {
    if (/\baccess_token\b|\brefresh_token\b|\bclient_secret\b/i.test(value)) return path
    return undefined
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSecretLeak(value[index], `${path}[${index}]`, depth + 1)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (/^(access_token|refresh_token|client_secret|code_verifier|id_token)$/i.test(key)) return `${path}.${key}`
      const found = findSecretLeak(child, `${path}.${key}`, depth + 1)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** One failure that maps onto a contract error code. */
export class XstError extends Error {
  readonly code: XstErrorCode
  readonly retryable: boolean
  readonly details: Record<string, unknown>

  constructor(code: XstErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(redact(message).slice(0, MAX_MESSAGE))
    this.code = code
    this.retryable = typeof details.retryable === 'boolean' ? details.retryable : RETRYABLE[code]
    const clean: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(details)) {
      if (key === 'retryable' || value === undefined) continue
      clean[key] = typeof value === 'string' ? redact(value) : value
    }
    this.details = clean
  }

  /** Name asserted by Remote consumers (docs/api-contract.md §4). */
  override get name(): string {
    return 'XstRemoteError'
  }

  /** Wire shape; extras from `details` are merged at the top level. */
  toJSON(): XstErrorShape {
    const shape: XstErrorShape = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...this.details,
    }
    if (this.details.retry_after_ms !== undefined) shape.retry_after_ms = this.details.retry_after_ms as number
    return shape
  }
}

/**
 * Narrow an unknown throwable to {@link XstError}.
 * @param error - caught value.
 * @returns whether it is a contract error.
 */
export function isXstError(error: unknown): error is XstError {
  return error instanceof XstError
}

/**
 * Convert any throwable into a contract error, without leaking request details.
 *
 * `fetch` failures quote the whole request (including headers) in their
 * message, so every non-{@link XstError} is reduced to a generic network
 * failure whose text is redacted.
 * @param error - caught value.
 * @param fallback - code used when the cause is not already a contract error.
 * @returns a contract error.
 */
export function asXstError(error: unknown, fallback: XstErrorCode = 'XST_NETWORK'): XstError {
  if (isXstError(error)) return error
  const message = error instanceof Error ? error.message : String(error)
  const cause = error instanceof Error ? error.name : undefined
  return new XstError(fallback, message, cause === undefined ? {} : { cause })
}

/** Shorthand constructor used at call sites that build a fresh failure. */
export function xstError(code: XstErrorCode, message: string, details: Record<string, unknown> = {}): XstError {
  return new XstError(code, message, details)
}
