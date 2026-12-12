#!/usr/bin/env node
/**
 * Packaging self-check for dsh-x-studio.
 *
 * Run before handing the directory to a profile (`npm run check:package`, also
 * hooked into `prepack`). It answers one question: if someone installs *exactly
 * what is here*, does every path the manifests promise actually resolve, and do
 * the two halves carry the pieces the Host and the browser loader look for?
 *
 * Checks, in order:
 * 1. build artifacts (`lib/index.js`, `lib/client.js`, mock server, fixtures, declarations)
 * 2. `package.json`: `files` entries exist, `exports` targets resolve, `dsh.bundle.patch`
 *    and `dsh.client` name real files and only the three external modules
 * 3. `cordis.patch.yml` inserts exactly the plugin entry
 * 4. `icon.svg` parses and carries the same geometry as `src/client/icon.tsx`,
 *    which is inlined into `lib/client.js` (so all three cannot drift)
 * 5. the client bundle is the `__ModuleLoader__` shape and registers the three seats
 * 6. the Host bundle registers all nine tools
 * 7. no credential-shaped string leaks into the client bundle (H5 regression guard)
 *
 * Exit code 0 means every check passed; 1 lists what failed. Read-only.
 * @module dsh-x-studio/scripts/check-package
 */

import { readFile, stat } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const failures = []
const notes = []

/**
 * Record a check outcome.
 * @param condition - whether the check passed.
 * @param label - what was checked.
 * @param detail - evidence or the reason it failed.
 */
function check(condition, label, detail = '') {
  if (condition) notes.push(`  ok   ${label}`)
  else failures.push(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

/**
 * Read a file under the package root as UTF-8.
 * @param path - path relative to the package root.
 * @returns the file text.
 */
async function text(path) {
  return readFile(new URL(path, root), 'utf8')
}

/**
 * Whether a path is an existing non-empty regular file.
 * @param path - path relative to the package root.
 * @returns the size in bytes, or 0 when absent/empty.
 */
async function size(path) {
  try {
    const found = await stat(new URL(path, root))
    return found.isFile() ? found.size : 0
  } catch {
    return 0
  }
}

const pkg = JSON.parse(await text('package.json'))

// ── 1. artifacts ────────────────────────────────────────────────────────────
const artifacts = [
  'lib/index.js',
  'lib/index.d.ts',
  'lib/client.js',
  'lib/mock/x-server.mjs',
  'lib/fixtures/account.json',
  'lib/fixtures/posts.json',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'DETAIL.md',
  'CHANGELOG.md',
  'LICENSE',
]
for (const path of artifacts) {
  const bytes = await size(path)
  check(bytes > 0, `artifact ${path}`, bytes === 0 ? 'missing or empty; run `npm run build`' : '')
}

// ── 2. manifest ─────────────────────────────────────────────────────────────
check(pkg.name === 'dsh-x-studio', 'package name is dsh-x-studio', String(pkg.name))
check(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ''), 'version is semver', String(pkg.version))
check(pkg.license === 'MIT', 'license is MIT', String(pkg.license))
check(pkg.type === 'module', 'type is module', String(pkg.type))

for (const entry of pkg.files ?? []) {
  const bytes = await size(entry)
  const directory = bytes === 0 ? await stat(new URL(entry, root)).then(s => s.isDirectory(), () => false) : true
  check(directory, `files entry ${entry}`, `missing (published tarball would skip it)`)
}

for (const [key, target] of Object.entries(pkg.exports ?? {})) {
  const path = typeof target === 'string' ? target : target?.default
  if (typeof path !== 'string') { check(false, `exports[${key}] has a default target`, JSON.stringify(target)); continue }
  const bytes = await size(path.replace(/^\.\//, ''))
  check(bytes > 0, `exports[${key}] -> ${path}`, 'target missing; run `npm run build`')
}

const patch = pkg.dsh?.bundle?.patch
check(typeof patch === 'string' && (await size(patch.replace(/^\.\//, ''))) > 0, 'dsh.bundle.patch resolves', String(patch))

const client = pkg.dsh?.client
check(client?.platform === 'web', 'dsh.client.platform is web', String(client?.platform))
const externalExpected = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives']
const external = client?.external ?? []
check(
  externalExpected.every((name) => external.includes(name)) && external.length === externalExpected.length,
  'dsh.client.external is exactly the three module-table specifiers',
  JSON.stringify(external),
)
check(
  (client?.inject ?? []).includes('@deepseek-ai/dsh-client-ui-primitives'),
  'dsh.client.inject carries the primitives package',
  JSON.stringify(client?.inject),
)

// The client half must not pull in anything the browser cannot resolve.
const clientBundle = await text('lib/client.js')
const requires = [...clientBundle.matchAll(/require\((["'])([^"']+)\1\)/g)].map((match) => match[2])
const unexpectedRequires = [...new Set(requires)].filter((name) => !externalExpected.includes(name))
check(unexpectedRequires.length === 0, 'client bundle only requires the externals', unexpectedRequires.join(', '))

// ── 3. bundle patch ─────────────────────────────────────────────────────────
const patchText = await text('cordis.patch.yml')
check(/^-\s*insert:/m.test(patchText), 'cordis.patch.yml has an insert block')
check(/name:\s*dsh-x-studio\b/.test(patchText), 'cordis.patch.yml names dsh-x-studio')
check(/id:\s*x-studio\b/.test(patchText), 'cordis.patch.yml uses the x-studio entry id')

// ── 4. icon ─────────────────────────────────────────────────────────────────
const iconSvg = await text('icon.svg')
const geometry = [...iconSvg.matchAll(/\sd="([Mm][^"]+)"/g)].map((match) => match[1])
const sourceIcon = await text('src/client/icon.tsx')
const markPaths = [...sourceIcon.matchAll(/(loaf|slashA|slashB|crumbA|crumbB):\s*'([^']+)'/g)].map((match) => match[2])
check(geometry.length === markPaths.length && geometry.length > 0, 'icon.svg path count matches icon.tsx', `${String(geometry.length)} vs ${String(markPaths.length)}`)
for (const path of markPaths) {
  check(iconSvg.includes(path), `icon.svg carries geometry ${path.slice(0, 14)}…`)
  check(clientBundle.includes(path), `client bundle inlines geometry ${path.slice(0, 14)}…`)
}
check(/viewBox="0 0 24 24"/.test(iconSvg), 'icon.svg viewBox is 24x24')
check(iconSvg.includes('currentColor'), 'icon.svg strokes currentColor (follows the theme)')
check(/role="img"/.test(iconSvg) && /aria-labelledby=/.test(iconSvg), 'icon.svg is exposed as a labelled image')

// ── 5. client bundle shape and seats ────────────────────────────────────────
check(/^window\.__ModuleLoader__\.load\(\{id:`dsh-x-studio`,factory:require=>\{/.test(clientBundle), 'client bundle is a __ModuleLoader__ factory')
check(clientBundle.includes('return module.exports}});'), 'client bundle closes the factory')
for (const seat of ['sidebar.panellist', 'settings.section', 'main']) {
  const registered = new RegExp(`name:\\s*["'\u0060]${seat.replaceAll('.', '\\.')}["'\u0060]`).test(clientBundle)
  check(registered, `client bundle registers seat ${seat}`)
}

// ── 6. host bundle tools ────────────────────────────────────────────────────
const hostBundle = await text('lib/index.js')
const tools = [
  'xst_status', 'xst_connect', 'xst_disconnect', 'xst_me', 'xst_search',
  'xst_user_tweets', 'xst_post', 'xst_timeline', 'xst_activity',
]
for (const tool of tools) check(hostBundle.includes(tool), `host bundle registers ${tool}`)

// ── 7. credential guard ─────────────────────────────────────────────────────
// `client_secret_env` is the *name* of an environment variable and may appear;
// the secret itself, and any token field, may not.
const forbidden = [/\baccessToken\b/, /\brefreshToken\b/, /\bclient_secret\b(?!_env)/, /\bcode_verifier\b/, /\bBearer\s/]
const leaked = forbidden.filter((pattern) => pattern.test(clientBundle)).map((pattern) => pattern.source)
check(leaked.length === 0, 'client bundle carries no credential-shaped string', leaked.join(', '))

// ── report ──────────────────────────────────────────────────────────────────
process.stdout.write(`check:package ${pkg.name}@${String(pkg.version)} (${String(notes.length)} ok, ${String(failures.length)} failed)\n`)
process.stdout.write(`${notes.join('\n')}\n`)
if (failures.length > 0) {
  process.stdout.write(`${failures.join('\n')}\n`)
  process.exitCode = 1
} else process.stdout.write('check:package PASS\n')
