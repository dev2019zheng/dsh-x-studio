/**
 * Plugin configuration schema and normalization.
 *
 * The schema is the profile-facing surface (snake_case keys, matching
 * docs/api-contract.md §1); {@link resolveConfig} turns it into the runtime
 * values the rest of the plugin uses, including the Mock X switch and the
 * resolved store directory.
 * @module dsh-x-studio/config
 */

import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { XstError } from './shared/errors.ts'
import type { Pricing } from './shared/types.ts'

/** Plugin name; also the `main` slot id and the Cordis service key namespace. */
export const PLUGIN_NAME = 'x-studio'

/** Raw plugin config as authored in a profile `cordis.patch.yml`. */
export interface Config {
  client_id?: string
  /**
   * Confidential-client secret. Deliberately **not** in {@link ConfigSchema}:
   * profile config is readable by the browser, so this value must come from the
   * environment instead ({@link Config.client_secret_env}).
   */
  client_secret?: string
  /** Environment variable that carries the client secret. */
  client_secret_env?: string
  callback_port?: number
  base_url?: string
  mock?: boolean
  mock_base_url?: string
  mock_autostart?: boolean
  post_approval?: boolean
  cost_confirm?: boolean
  store_dir?: string
  log_query?: boolean
  override_monthly_cap?: boolean
  pricing?: Partial<Pricing>
}

/** Public X pay-per-use prices (2026-12) and the monthly Post-read cap. */
export const DEFAULT_PRICING: Readonly<Pricing> = Object.freeze({
  owned_post_read_usd: 0.001,
  post_read_usd: 0.005,
  user_read_usd: 0.01,
  post_create_usd: 0.015,
  post_create_with_url_usd: 0.2,
  post_delete_usd: 0.01,
  media_metadata_usd: 0.005,
  monthly_post_read_cap: 3_000_000,
})

/** File `auth.json`, `events.json` and `usage.json` live in the store directory. */
export const AUTH_FILENAME = 'auth.json'
export const EVENTS_FILENAME = 'events.json'
export const USAGE_FILENAME = 'usage.json'

/** Port bounds accepted for the loopback OAuth callback. */
export const CALLBACK_PORT_MIN = 1024
export const CALLBACK_PORT_MAX = 65535
export const CALLBACK_PORT_DEFAULT = 56131

/** Mock X server default origin. */
export const MOCK_BASE_URL_DEFAULT = 'http://127.0.0.1:56132'

/** Authorize endpoint; never derived from `base_url` (the Mock server overrides it). */
export const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize'

/** OAuth scopes this plugin requests. */
export const OAUTH_SCOPES = ['tweet.read', 'tweet.write', 'users.read', 'offline.access'] as const

/** Cordis config schema; every key is optional with a documented default. */
export const ConfigSchema: z<Config> = z.object({
  client_id: z.string().default('').description('X OAuth2 client id (public client).'),
  client_secret_env: z
    .string()
    .default('DSH_X_STUDIO_CLIENT_SECRET')
    .description('Environment variable holding the optional confidential-client secret (never a profile value: profile config is visible to the browser).'),
  callback_port: z.number().default(CALLBACK_PORT_DEFAULT).description('Loopback port for http://127.0.0.1:<port>/callback.'),
  base_url: z.string().default('https://api.x.com').description('X API origin.'),
  mock: z.boolean().default(false).description('Use the offline Mock X server instead of api.x.com.'),
  mock_base_url: z.string().default(MOCK_BASE_URL_DEFAULT).description('Origin of the Mock X server.'),
  mock_autostart: z.boolean().default(false).description('Start lib/mock/x-server.mjs as a child process while attached.'),
  post_approval: z.boolean().default(true).description('Require human approval before xst_post writes to X.'),
  cost_confirm: z.boolean().default(true).description('Require confirm_cost for posts containing a URL.'),
  store_dir: z.string().default('').description('Override the state directory (default $DSH_HOME/x-studio).'),
  log_query: z.boolean().default(false).description('Log search queries verbatim at info level.'),
  override_monthly_cap: z.boolean().default(false).description('Allow reads past the monthly Post-read cap.'),
  pricing: z
    .object({
      owned_post_read_usd: z.number().default(DEFAULT_PRICING.owned_post_read_usd),
      post_read_usd: z.number().default(DEFAULT_PRICING.post_read_usd),
      user_read_usd: z.number().default(DEFAULT_PRICING.user_read_usd),
      post_create_usd: z.number().default(DEFAULT_PRICING.post_create_usd),
      post_create_with_url_usd: z.number().default(DEFAULT_PRICING.post_create_with_url_usd),
      post_delete_usd: z.number().default(DEFAULT_PRICING.post_delete_usd),
      media_metadata_usd: z.number().default(DEFAULT_PRICING.media_metadata_usd),
      monthly_post_read_cap: z.number().default(DEFAULT_PRICING.monthly_post_read_cap),
    })
    .default({})
    .description('Unit prices in USD and the monthly Post-read cap.'),
})

/**
 * Require an origin that the bearer token may be sent to.
 *
 * `https:` anywhere, `http:` only on a loopback host (the Mock X server). A
 * config typo such as `api.x.com` (no scheme) must not become a request that
 * leaks the token over `http://`.
 * @param value - configured origin without a trailing slash.
 * @param field - config key, for the error message.
 * @returns the same origin.
 * @throws {XstError} `XST_INVALID_INPUT` when the scheme or host is unusable.
 */
function checkBaseUrl(value: string, field: 'base_url' | 'mock_base_url'): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new XstError('XST_INVALID_INPUT', `${field} must be an absolute URL such as https://api.x.com`, {
      field,
      value,
    })
  }
  if (parsed.protocol === 'https:') return value
  const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  if (parsed.protocol === 'http:' && loopback) return value
  throw new XstError(
    'XST_INVALID_INPUT',
    `${field} must use https; plain http is only accepted for 127.0.0.1/localhost (the Mock server)`,
    { field, value, protocol: parsed.protocol },
  )
}

/** Fully resolved runtime configuration. */
export interface ResolvedConfig {
  client_id: string
  /** Read from {@link ResolvedConfig.client_secret_env}; empty for a public client. */
  client_secret: string
  callback_port: number
  base_url: string
  mock: boolean
  mock_base_url: string
  mock_autostart: boolean
  post_approval: boolean
  cost_confirm: boolean
  store_dir: string
  log_query: boolean
  override_monthly_cap: boolean
  pricing: Pricing
  /** Mock inherited from `DSH_X_STUDIO_MOCK=1` rather than from config. */
  mock_from_env: boolean
}

/**
 * Resolve the Harness home directory.
 * @param env - environment to read.
 * @param home - fallback home directory.
 * @returns the absolute `$DSH_HOME` path.
 */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const declared = env.DSH_HOME?.trim()
  return declared !== undefined && declared !== '' ? declared : join(home, '.dsh')
}

/**
 * Normalize raw config into runtime values.
 *
 * Never throws for a missing `client_id`: that is a usable state (the plugin
 * reports `disconnected`/`missing_client_id`), and only the connect paths fail.
 * @param raw - schema-resolved config.
 * @param env - environment (Mock switch).
 * @param home - home directory used for the default store path.
 * @returns resolved configuration.
 * @throws {XstError} `XST_INVALID_INPUT` when the callback port is unusable.
 */
export function resolveConfig(
  raw: Config,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ResolvedConfig {
  const port = raw.callback_port ?? CALLBACK_PORT_DEFAULT
  if (!Number.isInteger(port) || port < CALLBACK_PORT_MIN || port > CALLBACK_PORT_MAX) {
    throw new XstError(
      'XST_INVALID_INPUT',
      `callback_port must be an integer between ${CALLBACK_PORT_MIN} and ${CALLBACK_PORT_MAX}`,
      { field: 'callback_port' },
    )
  }
  const mockFromEnv = env.DSH_X_STUDIO_MOCK === '1' || env.DSH_X_STUDIO_MOCK === 'true'
  const mock = Boolean(raw.mock) || mockFromEnv
  const declaredStore = raw.store_dir?.trim() ?? ''
  const storeDir = declaredStore === ''
    ? join(resolveDshHome(env, home), PLUGIN_NAME)
    : (isAbsolute(declaredStore) ? declaredStore : join(resolveDshHome(env, home), declaredStore))
  const baseUrl = checkBaseUrl(
    (raw.base_url?.trim() ?? '') === '' ? 'https://api.x.com' : raw.base_url!.trim().replace(/\/+$/, ''),
    'base_url',
  )
  const mockBaseUrl = checkBaseUrl(
    (raw.mock_base_url?.trim() ?? '') === '' ? MOCK_BASE_URL_DEFAULT : raw.mock_base_url!.trim().replace(/\/+$/, ''),
    'mock_base_url',
  )
  const secretEnv = (raw.client_secret_env ?? '').trim() === ''
    ? 'DSH_X_STUDIO_CLIENT_SECRET'
    : raw.client_secret_env!.trim()
  // Environment first: a secret never travels through profile config, which the
  // Client half of the plugin receives verbatim as `config.value`.
  const secret = (env[secretEnv] ?? '').trim() === '' ? (raw.client_secret ?? '').trim() : env[secretEnv]!.trim()
  return {
    client_id: raw.client_id?.trim() ?? '',
    client_secret: secret,
    callback_port: port,
    base_url: mock ? mockBaseUrl : baseUrl,
    mock,
    mock_base_url: mockBaseUrl,
    mock_autostart: Boolean(raw.mock_autostart),
    post_approval: raw.post_approval !== false,
    cost_confirm: raw.cost_confirm !== false,
    store_dir: storeDir,
    log_query: Boolean(raw.log_query),
    override_monthly_cap: Boolean(raw.override_monthly_cap),
    pricing: { ...DEFAULT_PRICING, ...(raw.pricing ?? {}) },
    mock_from_env: mockFromEnv && !raw.mock,
  }
}

/**
 * Build the loopback redirect URI the X app must have registered.
 * @param port - callback port.
 * @returns `http://127.0.0.1:<port>/callback` (never `localhost`).
 */
export function redirectUri(port: number): string {
  return `http://127.0.0.1:${port}/callback`
}

/**
 * Resolve the authorize origin, which Mock replaces.
 * @param config - resolved config.
 * @returns the authorize endpoint URL.
 */
export function authorizeEndpoint(config: ResolvedConfig): string {
  return config.mock ? `${config.mock_base_url}/i/oauth2/authorize` : AUTHORIZE_URL
}
