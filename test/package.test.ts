/**
 * Packaging guard for the Mock X server that ships inside `lib/`.
 *
 * `mock_autostart` spawns `lib/mock/x-server.mjs`, and that file resolves its
 * fixtures as `<its own dir>/../fixtures` — i.e. `lib/fixtures`, not the repo's
 * top-level `fixtures/`. When the build stopped copying the fixtures the server
 * still started but died on the first request, silently (the Host spawns it with
 * `stdio: 'ignore'`), so a green `npm run build` proved nothing about a working
 * Mock. This test starts the *built* copy and talks to it over HTTP.
 *
 * Requires `npm run build` to have run (npm's `pretest` does).
 * @module dsh-x-studio/test/package
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const script = fileURLToPath(new URL('../lib/mock/x-server.mjs', import.meta.url))

/**
 * Start the built Mock server on an ephemeral port.
 * @returns the base URL and a stop function.
 */
async function startBuiltMock() {
  const child = spawn(process.execPath, [script, '--port', '0'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let buffer = ''
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`lib/mock/x-server.mjs did not report READY within 10s. stderr:\n${buffer}`))
    }, 10_000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      buffer += chunk
    })
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      const ready = /MOCK_X_READY (\S+)/.exec(buffer)
      if (ready === null) return
      clearTimeout(timer)
      resolve(ready[1])
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`lib/mock/x-server.mjs exited with ${String(code)} before READY. Output:\n${buffer}`))
    })
  })
  return {
    url,
    output: () => buffer,
    stop: () => {
      child.kill('SIGTERM')
    },
  }
}

test('the Mock X server built into lib/ serves the shipped fixtures', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../lib/fixtures/account.json', import.meta.url), 'utf8'))
  const account = fixtures.data ?? fixtures
  const mock = await startBuiltMock()
  try {
    const tokenResponse = await fetch(`${mock.url}/2/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: 'mock-code',
        code_verifier: 'a'.repeat(43),
        client_id: 'test-client',
        redirect_uri: 'http://127.0.0.1:56131/callback',
      }),
    })
    const tokenText = await tokenResponse.text()
    assert.equal(tokenResponse.status, 200, `token endpoint: ${tokenText}`)
    const token = JSON.parse(tokenText) as { access_token?: string }
    assert.equal(typeof token.access_token, 'string')

    const me = await fetch(`${mock.url}/2/users/me?user.fields=username,name,profile_image_url`, {
      headers: { authorization: `Bearer ${token.access_token}` },
    })
    const meText = await me.text()
    assert.equal(me.status, 200, `users/me: ${meText}`)
    const profile = JSON.parse(meText) as { data: { username?: string, profile_image_url?: string } }
    assert.equal(profile.data.username, account.username, 'the built copy reads lib/fixtures/account.json')
    assert.equal(typeof profile.data.profile_image_url, 'string', 'user.fields=profile_image_url is served')

    const timeline = await fetch(
      `${mock.url}/2/users/me/timelines/reverse_chronological?max_results=20&tweet.fields=created_at,public_metrics&expansions=author_id&user.fields=username`,
      { headers: { authorization: `Bearer ${token.access_token}` } },
    )
    const timelineText = await timeline.text()
    assert.equal(timeline.status, 200, `owned timeline: ${timelineText}`)
    const page = JSON.parse(timelineText) as { data: { id: string }[] }
    assert.ok(Array.isArray(page.data) && page.data.length > 0, 'the built copy reads lib/fixtures/timeline.json')
    const first = page.data[0]
    assert.ok(first !== undefined, 'the owned timeline page is non-empty')
    assert.match(first.id, /^1900000/, 'post ids come from the shipped fixtures')
  } finally {
    mock.stop()
  }
})
