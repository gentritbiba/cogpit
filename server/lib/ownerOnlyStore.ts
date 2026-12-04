import { chmod, mkdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { sha256Hex } from "./sha256"

/** File plumbing for stores kept owner-only: a 0700 directory of 0600 files. */

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT"
}

/** The file's bytes, or null when it does not exist; any other failure throws. */
export async function readIfPresent(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

export async function ensureOwnerOnlyDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  // Windows has no POSIX modes: chmod only toggles the read-only bit there.
  if (process.platform !== "win32") {
    await chmod(dir, 0o700)
  }
}

/** A store file as it was read: its text and the sha256 of its bytes, both null when it does not exist. */
export interface OpenedStore {
  path: string
  raw: string | null
  sha256: string | null
}

/**
 * Create the store directory owner-only and read `<dir>/<fileName>`. A missing
 * file reads as null; any other failure throws, so a store that exists but
 * cannot be read never loads as empty.
 */
export async function openOwnerOnlyStore(dir: string, fileName: string): Promise<OpenedStore> {
  await ensureOwnerOnlyDir(dir)
  const path = join(dir, fileName)
  const bytes = await readIfPresent(path)
  return bytes === null
    ? { path, raw: null, sha256: null }
    : { path, raw: bytes.toString("utf-8"), sha256: sha256Hex(bytes) }
}

/**
 * A store that stops boot: the message names its file, what is wrong, and how
 * an operator recovers, ending with `help` where whoever runs the server has a
 * guide of their own.
 */
export class StoreLoadError extends Error {
  constructor(readonly path: string, readonly problem: string, options?: ErrorOptions & { help?: string }) {
    super(`Cannot load ${path}: ${problem}. Restore it from a backup or remove the offending entry${options?.help ? `; ${options.help}` : ""}.`, options)
    this.name = "StoreLoadError"
  }
}

/** A store file as it was read, and what `parse` made of its text. */
export interface LoadedStore<T> extends Omit<OpenedStore, "raw"> {
  value: T
}

/**
 * openOwnerOnlyStore, then `parse` its text (null when there is no file). A
 * file that cannot be read, or whose text `parse` refuses by throwing, fails as
 * one StoreLoadError, which ends with `help` when there is one.
 */
export async function loadOwnerOnlyStore<T>(dir: string, fileName: string, parse: (raw: string | null) => T, help?: string): Promise<LoadedStore<T>> {
  const path = join(dir, fileName)
  try {
    const { raw, ...file } = await openOwnerOnlyStore(dir, fileName)
    return { ...file, value: parse(raw) }
  } catch (error) {
    throw new StoreLoadError(path, error instanceof Error ? error.message : String(error), { cause: error, help })
  }
}

/** JSON.parse for a store file, refusing text that is not JSON without echoing it. */
export function parseStoreJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error("it is not valid JSON")
  }
}
