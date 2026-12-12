/**
 * Configuration edges: secret handling and origin validation.
 *
 * Review findings H5 and M7. H5: `client_secret` sat in the profile schema and
 * `config.value` travels to the browser, so a confidential-client secret was one
 * settings-page read away from the page. The key is gone from the schema and the
 * secret now comes from the environment. M7: `base_url` accepted anything, so a
 * typo like `api.x.com` would have sent the bearer token over a URL that is not
 * https.
 * @module dsh-x-studio/test/config
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ConfigSchema, resolveConfig } from '../src/config.ts'
import { isXstError } from '../src/shared/errors.ts'

/** One empty environment, so the host's own variables cannot leak in. */
const EMPTY_ENV: NodeJS.ProcessEnv = {}

describe('client secret (H5)', () => {
  it('is not a profile key, so it can never travel to the browser', () => {
    const keys = Object.keys(ConfigSchema.dict ?? {})
    assert.ok(!keys.includes('client_secret'), `schema still exposes client_secret: ${keys.join(', ')}`)
    assert.ok(keys.includes('client_secret_env'), 'the environment variable name is the profile-facing key')
  })

  it('is never a declared field, so no settings form can serialise one', () => {
    const parsed = ConfigSchema({ client_id: 'abc', client_secret: 'x' }) as Record<string, unknown>
    assert.ok(!Object.keys(ConfigSchema.dict ?? {}).includes('client_secret'))
    // The schema declares no such field, so it cannot appear in a rendered form.
    // (schemastery passes unknown keys through, which is why `state()` must not
    // echo the resolved config either — see test/approval.test.ts.)
    assert.equal(parsed.client_id, 'abc')
  })

  it('is read from the environment', () => {
    const config = resolveConfig({}, { DSH_X_STUDIO_CLIENT_SECRET: 'from-env' }, '/tmp/xst-home')
    assert.equal(config.client_secret, 'from-env')
  })

  it('honours a custom variable name and defaults to a public client', () => {
    assert.equal(
      resolveConfig({ client_secret_env: 'MY_X_SECRET' }, { MY_X_SECRET: 'custom' }, '/tmp/xst-home').client_secret,
      'custom',
    )
    assert.equal(resolveConfig({}, EMPTY_ENV, '/tmp/xst-home').client_secret, '')
  })
})

describe('origin validation (M7)', () => {
  it('accepts https and the loopback mock', () => {
    assert.equal(resolveConfig({ base_url: 'https://api.x.com' }, EMPTY_ENV, '/tmp/x').base_url, 'https://api.x.com')
    assert.equal(
      resolveConfig({ mock: true, mock_base_url: 'http://127.0.0.1:56132' }, EMPTY_ENV, '/tmp/x').base_url,
      'http://127.0.0.1:56132',
    )
  })

  it('refuses a scheme-less origin and plain http elsewhere', () => {
    for (const base_url of ['api.x.com', 'http://api.x.com', 'ftp://api.x.com']) {
      assert.throws(
        () => resolveConfig({ base_url }, EMPTY_ENV, '/tmp/x'),
        (error: unknown) => isXstError(error) && (error as { code: string }).code === 'XST_INVALID_INPUT',
        `expected ${base_url} to be refused`,
      )
    }
  })
})
