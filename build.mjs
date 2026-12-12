/**
 * Build both halves of the plugin.
 *
 * The Host half is ordinary ESM for Node with every dependency external, because
 * DSH already provides them. The Client half has to arrive as the browser module
 * system expects it: a `window.__ModuleLoader__.load({ id, factory })` call whose
 * factory body is CommonJS and whose `require` comes from the module table. That
 * wrapper is the only reason this file is a script instead of two esbuild flags.
 *
 * Externals of the Client half are exactly the specifiers the module table
 * answers: `react`, `react/jsx-runtime` and the primitives package. Everything
 * else — the contract, the controller, the dictionaries — is inlined, so the
 * panel cannot drift from the Host contract at runtime.
 * @module dsh-x-studio/build
 */

import { spawnSync } from 'node:child_process'
import { access, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('.', import.meta.url))
const pkg = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))

/** Specifiers the browser module table answers for this package. */
const CLIENT_EXTERNALS = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives']

await mkdir(new URL('./lib/', import.meta.url), { recursive: true })

/** The Host entry; the other half of this package may not be written yet. */
const hostEntry = new URL('./src/index.ts', import.meta.url)
const hostPresent = await access(hostEntry).then(() => true, () => false)

if (hostPresent) await build({
  absWorkingDir: root,
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['node:*', '@deepseek-ai/*', 'zod', 'schemastery'],
  sourcemap: true,
  logLevel: 'warning',
})

const client = await build({
  absWorkingDir: root,
  entryPoints: ['src/client/index.ts'],
  outfile: 'lib/client.js',
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  jsx: 'automatic',
  external: CLIENT_EXTERNALS,
  sourcemap: 'external',
  logLevel: 'warning',
})

const artifact = client.outputFiles.find((file) => file.path.endsWith('.js'))
if (artifact === undefined) throw new Error('build: esbuild produced no client artifact')
const body = artifact.text
const banner = `window.__ModuleLoader__.load({id:\`${pkg.name}\`,factory:require=>{var module={exports:{}};var exports=module.exports;`
const footer = ';return module.exports}});'
const mapName = `${pkg.name}/client.js.map`
await writeFile(new URL('./lib/client.js', import.meta.url), `${banner}${body}${footer}\n//# sourceMappingURL=${mapName}\n`)

const map = client.outputFiles.find((file) => file.path.endsWith('.map'))
if (map !== undefined) await writeFile(new URL('./lib/client.js.map', import.meta.url), map.text)

// Declarations for the Host half: consumers (and the Loader's schema lookup)
// read `lib/index.d.ts`, which esbuild cannot produce.
if (hostPresent) {
  const tsc = spawnSync(
    process.execPath,
    ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.build.json'],
    { cwd: root, stdio: 'inherit' },
  )
  if (tsc.status !== 0) throw new Error(`build: declaration emit failed (tsc exit ${String(tsc.status)})`)
  // Source imports carry `.ts` (allowImportingTsExtensions); declarations must
  // point at the emitted `.js` or a consumer's default config rejects them.
  for (const file of await declarationFiles(new URL('./lib/', import.meta.url))) {
    const text = await readFile(file, 'utf8')
    const rewritten = text.replace(/(from\s+|import\s*\(\s*)(['"])(\.[^'"]*?)\.ts\2/g, '$1$2$3.js$2')
    if (rewritten !== text) await writeFile(file, rewritten)
  }
}

/**
 * Every `.d.ts` under a directory.
 * @param dir - directory URL to walk.
 * @returns the declaration files.
 */
async function declarationFiles(dir) {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = new URL(`./${entry.name}`, dir)
    if (entry.isDirectory()) found.push(...await declarationFiles(new URL(`./${entry.name}/`, dir)))
    else if (entry.name.endsWith('.d.ts')) found.push(child)
  }
  return found
}

// The offline Mock X server travels with the plugin so `mock_autostart` can
// spawn it from `lib/` without a source checkout. The server resolves its
// fixtures as `<its own dir>/../fixtures`, which is `lib/fixtures` once copied —
// so the fixtures have to travel too, or the spawned server dies on first load.
const mockSource = new URL('./test/mock-x-server.mjs', import.meta.url)
const mockPresent = await access(mockSource).then(() => true, () => false)
if (mockPresent) {
  await mkdir(new URL('./lib/mock/', import.meta.url), { recursive: true })
  await copyFile(mockSource, new URL('./lib/mock/x-server.mjs', import.meta.url))
  const fixtureDir = new URL('./fixtures/', import.meta.url)
  await mkdir(new URL('./lib/fixtures/', import.meta.url), { recursive: true })
  for (const entry of await readdir(fixtureDir, { withFileTypes: true })) {
    if (entry.isFile()) await copyFile(new URL(`./fixtures/${entry.name}`, import.meta.url), new URL(`./lib/fixtures/${entry.name}`, import.meta.url))
  }
}

process.stdout.write(hostPresent
  ? `build: lib/index.js + lib/client.js (${pkg.name})\n`
  : `build: lib/client.js only — src/index.ts is absent (${pkg.name})\n`)
