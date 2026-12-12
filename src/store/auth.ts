/**
 * Credential store: `auth.json` with 0600 permissions.
 *
 * Holds the token pair, the granted scope, the expiry and the cached account
 * summary. Nothing else in the plugin re-reads tokens from anywhere, and no
 * caller ever receives this object over Remote — `TokenSummary` is the only
 * shape that leaves the process.
 * @module dsh-x-studio/store/auth
 */

import { join } from 'node:path'
import { AUTH_FILENAME } from '../config.ts'
import { XstError } from '../shared/errors.ts'
import type { AccountSummary, TokenSummary } from '../shared/types.ts'
import { SECRET_MODE, ensureDir, readJsonFile, removeFile, stringifyJson, writeFileAtomic } from './atomic.ts'

/** Schema version of `auth.json`. */
export const AUTH_VERSION = 1

/** On-disk credential record. */
export interface AuthRecord {
  version: number
  access_token: string
  refresh_token?: string
  token_type: string
  scope: string
  /** Epoch milliseconds at which the access token is considered stale. */
  expires_at: number
  obtained_at: number
  /** True when the tokens came from the Mock X server. */
  mock: boolean
  account?: AccountSummary
}

/** Token bundle the OAuth layer produces. */
export interface TokenSet {
  accessToken: string
  refreshToken?: string
  tokenType: string
  scope: string
  expiresAt: number
}

/** Credential store bound to one directory. */
export class AuthStore {
  /** Absolute path of `auth.json`. */
  readonly path: string

  constructor(readonly dir: string) {
    this.path = join(dir, AUTH_FILENAME)
  }

  /**
   * Read the stored record.
   * @returns the record, or `undefined` when absent or unreadable.
   */
  async load(): Promise<AuthRecord | undefined> {
    const raw = await readJsonFile<AuthRecord>(this.path)
    if (raw === undefined || typeof raw.access_token !== 'string' || raw.access_token === '') return undefined
    return {
      version: typeof raw.version === 'number' ? raw.version : AUTH_VERSION,
      access_token: raw.access_token,
      ...(typeof raw.refresh_token === 'string' && raw.refresh_token !== '' ? { refresh_token: raw.refresh_token } : {}),
      token_type: typeof raw.token_type === 'string' ? raw.token_type : 'bearer',
      scope: typeof raw.scope === 'string' ? raw.scope : '',
      expires_at: typeof raw.expires_at === 'number' ? raw.expires_at : 0,
      obtained_at: typeof raw.obtained_at === 'number' ? raw.obtained_at : 0,
      mock: raw.mock === true,
      ...(raw.account === undefined ? {} : { account: raw.account }),
    }
  }

  /**
   * Persist a token set, keeping a previously stored refresh token and account.
   *
   * X may omit `refresh_token` on refresh; dropping the old one would end the
   * grant on the next restart, so the previous value is retained.
   * @param tokens - the new token set.
   * @param options - mock flag and account summary.
   * @throws {XstError} `XST_STORE_IO` when the write fails.
   */
  async save(tokens: TokenSet, options: { mock: boolean; account?: AccountSummary }): Promise<AuthRecord> {
    const previous = await this.load()
    const record: AuthRecord = {
      version: AUTH_VERSION,
      access_token: tokens.accessToken,
      ...(tokens.refreshToken !== undefined && tokens.refreshToken !== ''
        ? { refresh_token: tokens.refreshToken }
        : previous?.refresh_token === undefined
          ? {}
          : { refresh_token: previous.refresh_token }),
      token_type: tokens.tokenType,
      scope: tokens.scope,
      expires_at: tokens.expiresAt,
      obtained_at: Date.now(),
      mock: options.mock,
    }
    const account = options.account ?? previous?.account
    if (account !== undefined) record.account = account
    await ensureDir(this.dir)
    await writeFileAtomic(this.path, stringifyJson(record), SECRET_MODE)
    return record
  }

  /**
   * Store the account summary discovered after connecting.
   * @param account - the resolved account.
   */
  async saveAccount(account: AccountSummary): Promise<void> {
    const record = await this.load()
    if (record === undefined) return
    record.account = account
    await writeFileAtomic(this.path, stringifyJson(record), SECRET_MODE)
  }

  /**
   * Delete the credential file.
   */
  async clear(): Promise<void> {
    await removeFile(this.path)
  }

  /**
   * Report whether the record is usable right now.
   * @param record - stored record.
   * @param skewMs - treat tokens expiring within this window as stale.
   * @returns whether a refresh (or a reconnect) is needed.
   */
  static isExpired(record: AuthRecord, skewMs = 60_000): boolean {
    return record.expires_at > 0 && record.expires_at - skewMs <= Date.now()
  }

  /**
   * The token facts that may leave the process.
   * @param record - stored record.
   * @returns expiry, scopes and refresh availability; never the tokens.
   */
  static summary(record: AuthRecord): TokenSummary {
    return {
      expires_at: new Date(record.expires_at).toISOString(),
      scopes: record.scope.split(/\s+/).filter(Boolean),
      has_refresh_token: record.refresh_token !== undefined,
    }
  }
}
