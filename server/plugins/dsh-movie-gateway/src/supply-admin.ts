/**
 * Supply-page server administration: the deployment-wide admin gate plus the
 * disk-managed editor for the two server configuration files the Supply page's
 * admin section exposes (`server/.env` and `server/provider-registry.json`).
 *
 * ADMIN IDENTITY. `MOVIE_ADMIN_USERS` in `server/.env` lists LOGIN NAMES
 * (Matrix localparts, comma/space separated, case-insensitive, a leading `@`
 * and/or a `:server` suffix are tolerated). Login names — not tokens — so an
 * admin changing their password stays an admin. The list is DISK-MANAGED:
 * {@link SupplyFilesStore.save} rejects any `.env` payload that alters the
 * `MOVIE_ADMIN_USERS` line, so the roster can only change by someone who can
 * log into the server itself (closing the self-promotion hole through the very
 * page being gated). An empty/missing list fails CLOSED: nobody is an admin.
 *
 * RESET SOURCES are the bundled factory files, both committed alongside the
 * code so a reset restores byte-exact factory state:
 *  - `.env`    ← `.env.example`, CARRYING OVER the current `MOVIE_ADMIN_USERS`
 *                line (a reset can never lock the admins out of the page).
 *  - registry  ← `provider-registry.example.json` (factory snapshot of the
 *                shipped registry); when the snapshot is absent the compiled
 *                {@link DEFAULT_PROVIDER_REGISTRY} JSON is used instead.
 *
 * Writes are atomic (temp file + rename). After a registry write the module
 * cache is invalidated so subsequent route resolution re-reads the file;
 * boot-time snapshots (the mounted pi-ai leg, media configs) still apply on
 * the next gateway restart, which the UI states explicitly.
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_PROVIDER_REGISTRY,
  invalidateProviderRegistryCache,
} from './movie-executor/provider-registry.ts'

/** The `server/.env` key holding the admin login-name roster (disk-managed). */
export const ADMIN_ENV_VAR = 'MOVIE_ADMIN_USERS'

/** One `.env`-line match of the admin key (`NAME=value`, quotes tolerated). */
const ADMIN_LINE = /^[ \t]*MOVIE_ADMIN_USERS[ \t]*=([^\n]*)$/

/**
 * Parse the admin roster into a normalized localpart set. Entries are split on
 * commas/whitespace; a leading `@` and a `:server` suffix are stripped; case is
 * folded. `undefined`/blank yields the empty set (fail closed — no admins).
 */
export function parseAdminLocalparts(raw: string | undefined): Set<string> {
  const out = new Set<string>()
  if (raw === undefined) return out
  for (const part of raw.split(/[,\s]+/)) {
    let name = part.trim().toLowerCase()
    if (name === '') continue
    if (name.startsWith('@')) name = name.slice(1)
    const colon = name.indexOf(':')
    if (colon >= 0) name = name.slice(0, colon)
    if (name !== '') out.add(name)
  }
  return out
}

/** The bare lowercase localpart of a fully qualified `@local:server` mxid. */
export function localpartOfMxid(mxid: string): string {
  const withoutAt = mxid.startsWith('@') ? mxid.slice(1) : mxid
  const colon = withoutAt.indexOf(':')
  return (colon < 0 ? withoutAt : withoutAt.slice(0, colon)).toLowerCase()
}

/** True when the mxid's localpart appears in the roster set. */
export function isAdminMxid(mxid: string, admins: ReadonlySet<string>): boolean {
  return admins.has(localpartOfMxid(mxid))
}

/** Which file(s) a reset targets. */
export type SupplyFileTarget = 'env' | 'registry' | 'both'

/** Raw text snapshot of the two managed files (`null` = absent on disk). */
export interface SupplyFilesSnapshot {
  /** Absolute path of `server/.env`. */
  envPath: string
  /** Current `.env` text, or `null` when the file does not exist. */
  env: string | null
  /** Absolute path of `server/provider-registry.json`. */
  registryPath: string
  /** Current registry text, or `null` when the file does not exist. */
  registry: string | null
}

/** Outcome of a save/reset attempt; failures carry a machine-readable code. */
export type SupplyFilesResult =
  | { ok: true; restored?: SupplyFileTarget[] }
  | { ok: false; code: 'bad-json' | 'admin-list-disk-managed' | 'no-example' | 'write-failed' | 'bad-target'; error: string }

/** The disk-managed editor over one server config directory. */
export interface SupplyFilesStore {
  /** The directory holding `.env` / `provider-registry.json` (`server/`). */
  readonly configDir: string
  /** Read both files' current text (absent file → `null`, never throws). */
  read(): SupplyFilesSnapshot
  /**
   * Write `.env` and/or `provider-registry.json` atomically. The registry
   * payload must parse to a JSON object; the `.env` payload must NOT alter the
   * `MOVIE_ADMIN_USERS` line (disk-managed roster). A successful registry
   * write invalidates the module cache.
   */
  save(update: { env?: string; registry?: string }): SupplyFilesResult
  /** Restore factory state for one target (or both), preserving the roster. */
  reset(target: SupplyFileTarget): SupplyFilesResult
}

/** The trimmed `MOVIE_ADMIN_USERS` value inside one `.env` text ('' = absent). */
function adminValueOf(envText: string): string {
  for (const line of envText.split('\n')) {
    const match = ADMIN_LINE.exec(line)
    if (match !== null) return (match[1] ?? '').trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return ''
}

/** Atomic write: temp file beside the target, then rename over it. */
function atomicWrite(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, path)
}

/**
 * Build the store over one config directory (production: `server/`, derived
 * from {@link PROVIDER_REGISTRY_PATH}'s parent by the gateway; verifiers point
 * it at a throwaway temp dir so tests never touch the real deployment files).
 */
export function createSupplyFilesStore(configDir: string): SupplyFilesStore {
  const envPath = join(configDir, '.env')
  const envExamplePath = join(configDir, '.env.example')
  const registryPath = join(configDir, 'provider-registry.json')
  const registryExamplePath = join(configDir, 'provider-registry.example.json')

  function readText(path: string): string | null {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  }

  return {
    configDir,

    read(): SupplyFilesSnapshot {
      return {
        envPath,
        env: readText(envPath),
        registryPath,
        registry: readText(registryPath),
      }
    },

    save(update: { env?: string; registry?: string }): SupplyFilesResult {
      if (update.registry !== undefined) {
        try {
          const parsed: unknown = JSON.parse(update.registry)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { ok: false, code: 'bad-json', error: 'provider-registry.json must be a JSON object' }
          }
        } catch (error) {
          return { ok: false, code: 'bad-json', error: `provider-registry.json does not parse: ${String(error)}` }
        }
      }
      if (update.env !== undefined) {
        const currentAdmin = adminValueOf(readText(envPath) ?? '')
        const incomingAdmin = adminValueOf(update.env)
        if (incomingAdmin !== currentAdmin) {
          return {
            ok: false,
            code: 'admin-list-disk-managed',
            error: `${ADMIN_ENV_VAR} is disk-managed: it cannot be changed through this page (edit server/.env on the host)`,
          }
        }
      }
      try {
        if (update.env !== undefined) atomicWrite(envPath, update.env)
        if (update.registry !== undefined) {
          atomicWrite(registryPath, update.registry)
          invalidateProviderRegistryCache()
        }
      } catch (error) {
        return { ok: false, code: 'write-failed', error: String(error) }
      }
      return { ok: true }
    },

    reset(target: SupplyFileTarget): SupplyFilesResult {
      if (target !== 'env' && target !== 'registry' && target !== 'both') {
        return { ok: false, code: 'bad-target', error: 'target must be "env", "registry" or "both"' }
      }
      const restored: SupplyFileTarget[] = []
      try {
        if (target === 'env' || target === 'both') {
          const example = readText(envExamplePath)
          if (example === null) {
            return { ok: false, code: 'no-example', error: '.env.example is missing; cannot reset .env' }
          }
          // Carry the live roster over so a reset never locks the admins out.
          const currentAdmin = adminValueOf(readText(envPath) ?? '')
          const text = currentAdmin === '' || adminValueOf(example) === currentAdmin
            ? example
            : `${example.replace(/\n*$/, '\n')}\n# Admin login names for the Supply page (disk-managed; see MOVIE_ADMIN_USERS docs).\n${ADMIN_ENV_VAR}=${currentAdmin}\n`
          atomicWrite(envPath, text)
          restored.push('env')
        }
        if (target === 'registry' || target === 'both') {
          const example = readText(registryExamplePath)
          const text = example !== null
            ? example
            : `${JSON.stringify(DEFAULT_PROVIDER_REGISTRY, null, 2)}\n`
          atomicWrite(registryPath, text)
          invalidateProviderRegistryCache()
          restored.push('registry')
        }
      } catch (error) {
        return { ok: false, code: 'write-failed', error: String(error) }
      }
      return { ok: true, restored }
    },
  }
}

/** True when a bundled factory snapshot exists for the registry reset. */
export function registryExampleExists(configDir: string): boolean {
  return existsSync(join(configDir, 'provider-registry.example.json'))
}
