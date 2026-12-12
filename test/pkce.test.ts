/**
 * PKCE, state and authorize-URL invariants (docs/api-contract.md §2.2).
 *
 * X accepts S256 only and rejects `localhost` as a callback host, so both are
 * asserted literally rather than assumed.
 * @module dsh-x-studio/test/pkce
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  base64url,
  buildAuthorizeUrl,
  createPkce,
  createState,
  stateMatches,
} from '../src/x/oauth.ts'
import { authorizeEndpoint, redirectUri, resolveConfig } from '../src/config.ts'

/**
 * The RFC 7636 reference encoding: base64url of the SHA-256 digest.
 * @param verifier - the verifier string.
 * @returns the expected challenge.
 */
function challengeOf(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest())
}

test('verifier and challenge are 43-char base64url strings', () => {
  const { verifier, challenge } = createPkce()
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/)
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/)
})

test('challenge is base64url(sha256(verifier)) with S256 padding stripped', () => {
  const { verifier, challenge } = createPkce()
  const expected = challengeOf(verifier)
  assert.equal(challenge, expected)
  assert.equal(challenge.length, 43)
  assert.ok(!challenge.includes('='), 'no base64 padding may reach X')
})

test('a deterministic byte source yields a deterministic pair', () => {
  const bytes = Buffer.alloc(32, 7)
  const first = createPkce(() => bytes)
  const second = createPkce(() => Buffer.alloc(32, 7))
  assert.equal(first.verifier, second.verifier)
  assert.equal(first.challenge, second.challenge)
  assert.equal(first.challenge, challengeOf(first.verifier))
})

test('state is opaque, 43 chars, and never repeats', () => {
  const seen = new Set<string>()
  for (let index = 0; index < 32; index += 1) {
    const value = createState()
    assert.match(value, /^[A-Za-z0-9_-]{43}$/)
    assert.ok(!seen.has(value), 'state must not repeat')
    seen.add(value)
  }
})

test('state comparison rejects empty, short and wrong values', () => {
  const state = createState()
  assert.equal(stateMatches(state, state), true)
  assert.equal(stateMatches(state, `${state}x`), false)
  assert.equal(stateMatches(state, state.slice(0, 42)), false)
  assert.equal(stateMatches(state, ''), false)
  assert.equal(stateMatches(state, null), false)
  assert.equal(stateMatches(state, undefined), false)
})

test('authorize URL carries exactly the parameters X requires', () => {
  const { challenge } = createPkce()
  const url = new URL(
    buildAuthorizeUrl({
      endpoint: 'https://x.com/i/oauth2/authorize',
      clientId: 'client-abc',
      redirectUri: 'http://127.0.0.1:56131/callback',
      state: 'state-xyz',
      challenge,
      scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline.access'],
    }),
  )
  assert.equal(url.origin + url.pathname, 'https://x.com/i/oauth2/authorize')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('code_challenge'), challenge)
  assert.equal(url.searchParams.get('state'), 'state-xyz')
  assert.equal(url.searchParams.get('client_id'), 'client-abc')
  assert.equal(url.searchParams.get('redirect_uri'), 'http://127.0.0.1:56131/callback')
  assert.equal(
    url.searchParams.get('scope'),
    'tweet.read tweet.write users.read offline.access',
  )
  assert.equal(url.searchParams.has('client_secret'), false)
})

test('callback host is 127.0.0.1, never localhost', () => {
  const uri = redirectUri(56131)
  assert.equal(uri, 'http://127.0.0.1:56131/callback')
  assert.ok(!uri.includes('localhost'))
})

test('mock mode redirects both endpoints at the Mock server', () => {
  const config = resolveConfig({ mock: true, client_id: 'client-abc', callback_port: 56131 })
  assert.equal(config.mock, true)
  assert.equal(config.base_url, 'http://127.0.0.1:56132')
  assert.equal(authorizeEndpoint(config), 'http://127.0.0.1:56132/i/oauth2/authorize')
  assert.equal(config.client_id, 'client-abc')
})
