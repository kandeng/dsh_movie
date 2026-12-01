/**
 * df16 local-tool step — env-scrubbed child process (Phase 3 §7.7).
 *
 * The {@link ToolStep} seam the dataflow core calls to run a LOCAL command
 * (bash or ffmpeg). This is the ONLY place the movie executor spawns a child
 * process, and it is deliberately minimal:
 *
 *  - NO shell re-parsing by us: `spawn(command, args)` with `shell: false`, so
 *    argv is passed verbatim to the kernel. The command line is a STATIC widget
 *    (see `makeToolCore`), never token-interpolated, so the graph's data flow
 *    can never reach a shell parser — there is no RCE-from-data-flow surface.
 *  - ENV-SCRUBBED child: the spawned process inherits ONLY `PATH`, `HOME` and
 *    `TEMP`. Every other variable — crucially every `DSH_*` secret, API key and
 *    access token in the gateway's own environment — is dropped, so a command
 *    (or anything it execs) cannot read the host's credentials.
 *  - NO jail / NO rlimits / NO timeout (the accepted df16 scope): there is no
 *    Docker/nsjail isolation and no per-command deadline. A command may touch
 *    the host filesystem and a hung command wedges the run until the engine's
 *    wall-clock watchdog trips. This is the documented, accepted risk floor.
 *
 * @module dsh-movie-gateway/movie-executor/tool-step
 */

import { spawn } from 'node:child_process'
import type { ToolStep } from './dataflow/types.ts'

/** The ONLY environment variables the scrubbed child inherits (df16 floor). */
export const TOOL_ALLOWED_ENV: readonly string[] = ['PATH', 'HOME', 'TEMP']

/**
 * Split a STATIC ffmpeg command line into argv tokens (df16). The Tool node's
 * `command` widget is authored as one line; bash takes it verbatim via `-c`, but
 * ffmpeg is spawned with `shell: false`, so its arguments must be pre-split
 * here. This is a minimal POSIX-ish tokenizer: whitespace separates tokens,
 * single/double quotes group (the quotes themselves are dropped), and a
 * backslash escapes the next character. It NEVER consults runtime token data —
 * the input is only the static widget string, so there is no data-flow → argv
 * injection surface.
 * @param command - the static command line from the `command` widget.
 * @returns the argv tokens (empty entries from `""`/`''` are preserved).
 */
export function tokenizeCommand(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      started = true
      continue
    }
    if (ch === '\\') {
      const next = command[i + 1]
      if (next !== undefined) {
        current += next
        i++
      }
      started = true
      continue
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += ch
    started = true
  }
  if (started) tokens.push(current)
  return tokens
}

/**
 * Build the minimal, scrubbed environment for a tool child: copy just the
 * allowlisted variables that are actually set and drop everything else. Because
 * `spawn`'s `env` option REPLACES the child environment (it never merges with
 * `process.env`), returning only this allowlist guarantees no `DSH_*` secret,
 * API key or token leaks into the spawned command.
 * @param env - the source environment (defaults to `process.env`).
 * @returns a fresh record containing only PATH/HOME/TEMP (when present).
 */
export function scrubEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const scrubbed: Record<string, string> = {}
  for (const key of TOOL_ALLOWED_ENV) {
    const value = env[key]
    if (typeof value === 'string') scrubbed[key] = value
  }
  return scrubbed
}

/**
 * The real {@link ToolStep}: spawn `command args...` with an env-scrubbed child,
 * capture stdout, and resolve `{ stdout, exitCode }` on success. A non-zero exit
 * (or a spawn error such as ENOENT) REJECTS with a diagnostic message carrying
 * the trimmed stderr, so the run fails loudly AT the Tool node (failure
 * localization) instead of silently emitting empty stdout.
 */
export class SpawnToolStep implements ToolStep {
  /** The source environment to scrub (injectable so a test can poison it). */
  private readonly env: NodeJS.ProcessEnv

  /**
   * @param env - the source environment to scrub (defaults to `process.env`).
   *   Injectable so a test can poison it and assert the child sees no secrets.
   */
  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env
  }

  invoke(command: string, args: readonly string[]): Promise<{ stdout: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, [...args], {
        // Allowlist-only environment; `shell: false` passes argv verbatim.
        env: scrubEnv(this.env),
        shell: false,
        // stdin ignored so a command that reads it can never wedge on EOF-wait.
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      child.on('error', (error: Error) => {
        reject(new Error(`tool "${command}" failed to spawn: ${error.message}`))
      })
      child.on('close', (code: number | null) => {
        const exitCode = code === null ? 1 : code
        if (exitCode !== 0) {
          reject(new Error(`tool "${command}" exited ${String(exitCode)}: ${stderr.trim() === '' ? 'no stderr' : stderr.trim()}`))
          return
        }
        resolve({ stdout, exitCode })
      })
    })
  }
}
