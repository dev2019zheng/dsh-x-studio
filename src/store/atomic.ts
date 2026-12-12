/**
 * Atomic file primitives for the self-managed store.
 *
 * DSH 0.2.2-rc.5 has no JSON storage form for settings, so this plugin owns
 * `$DSH_HOME/x-studio`. Every write goes through a same-directory temp file and
 * a rename, so a crash mid-write can never truncate `auth.json`.
 * @module dsh-x-studio/store/atomic
 */

import { constants } from 'node:fs'
import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { XstError } from '../shared/errors.ts'

/** Directory mode: owner-only. */
export const DIR_MODE = 0o700

/** Mode for files that hold credentials. */
export const SECRET_MODE = 0o600

/** Mode for non-secret state. */
export const STATE_MODE = 0o644

/**
 * Create the store directory when missing, tightening its mode.
 * @param dir - absolute directory.
 */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE })
  await chmod(dir, DIR_MODE).catch(() => undefined)
}

/**
 * Write a file atomically and durably.
 * @param path - absolute target path.
 * @param data - file contents.
 * @param mode - file permissions applied before the rename.
 * @throws {XstError} `XST_STORE_IO` when the write fails.
 */
export async function writeFileAtomic(path: string, data: string, mode: number = STATE_MODE): Promise<void> {
  const dir = dirname(path)
  const temp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await ensureDir(dir)
    const handle = await open(temp, constants.O_CREAT | constants.O_WRONLY | constants.O_TRUNC, mode)
    try {
      await handle.writeFile(data, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(temp, mode).catch(() => undefined)
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw new XstError('XST_STORE_IO', `cannot write ${path}`, {
      path,
      cause: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Read and parse a JSON file.
 *
 * A missing file is `undefined`; corrupt content is reported as `XST_STORE_IO`
 * only when the caller asks for strictness, because a damaged `events.json`
 * must not take the whole plugin down.
 * @param path - absolute path.
 * @param options - `strict` throws on parse errors.
 * @returns the parsed value, or `undefined` when absent (or unreadable and not strict).
 * @throws {XstError} `XST_STORE_IO` in strict mode.
 */
export async function readJsonFile<T>(path: string, options: { strict?: boolean } = {}): Promise<T | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ENOENT') return undefined
    throw new XstError('XST_STORE_IO', `cannot read ${path}`, { path, cause: code ?? 'unknown' })
  }
  if (text.trim() === '') return undefined
  try {
    return JSON.parse(text) as T
  } catch (error) {
    if (options.strict === true) {
      throw new XstError('XST_STORE_IO', `${path} is not valid JSON`, { path, cause: 'parse' })
    }
    return undefined
  }
}

/**
 * Remove a file, ignoring absence.
 * @param path - absolute path.
 */
export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true })
}

/**
 * Serialize a value for disk with stable formatting.
 * @param value - any JSON value.
 * @returns pretty-printed JSON plus a trailing newline.
 */
export function stringifyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

/**
 * Run mutating work one task at a time.
 *
 * Every store guards its write path with one of these, so two overlapping
 * Remote calls cannot interleave read-modify-write on the same file.
 */
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve()

  /**
   * Queue a task behind the ones already running.
   * @param task - work to run.
   * @returns the task's result.
   */
  async run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.tail.then(task, task)
    this.tail = next.catch(() => undefined)
    return next
  }
}
