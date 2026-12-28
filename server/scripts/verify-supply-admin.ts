/**
 * Offline verifier for the Supply-page server administration module (M4).
 *
 * Covers the admin-roster parsing/matching primitives and the disk-managed
 * files store: the admin-line save guard (page access can never widen itself),
 * registry JSON validation, atomic saves, and factory resets (.env carries the
 * live roster over; the registry falls back to the compiled default when no
 * example snapshot exists). Fully offline — temp dirs only, no host, no
 * providers, no Matrix; the real `server/` files are never touched.
 *
 * Run from the `server/` directory:
 *   node --experimental-strip-types scripts/verify-supply-admin.ts
 */

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ADMIN_ENV_VAR,
  createSupplyFilesStore,
  isAdminMxid,
  localpartOfMxid,
  parseAdminLocalparts,
  registryExampleExists,
} from '../plugins/dsh-movie-gateway/src/supply-admin.ts'
import { DEFAULT_PROVIDER_REGISTRY } from '../plugins/dsh-movie-gateway/src/movie-executor/provider-registry.ts'

/* -------------------------------------------------------------------------- */
/* Harness                                                                      */
/* -------------------------------------------------------------------------- */

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** A throwaway config dir mimicking `server/` for one store test. */
function tempConfigDir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-supply-admin-'))
}

const dirs: string[] = []
function trackedDir(): string {
  const dir = tempConfigDir()
  dirs.push(dir)
  return dir
}

/* -------------------------------------------------------------------------- */
/* Roster primitives                                                            */
/* -------------------------------------------------------------------------- */

{
  const set = parseAdminLocalparts('Alice, @Bob:localhost  carol@x.com')
  check('parse: comma/space split + case fold', set.has('alice') && set.has('bob') && set.size === 3, [...set].join(','))
  check('parse: strips @ and :server suffix', parseAdminLocalparts('@dave:matrix.example.org').has('dave'))
  check('parse: tolerates an email-ish entry by cutting at :', parseAdminLocalparts('carol@x.com').has('carol@x.com'))
  check('parse: undefined → empty set (fail closed)', parseAdminLocalparts(undefined).size === 0)
  check('parse: blank → empty set (fail closed)', parseAdminLocalparts('   ').size === 0)
  check('localpartOfMxid: fully qualified', localpartOfMxid('@Alice:localhost') === 'alice')
  check('localpartOfMxid: bare name passthrough', localpartOfMxid('bob') === 'bob')
  check('isAdminMxid: member', isAdminMxid('@Alice:localhost', parseAdminLocalparts('alice')))
  check('isAdminMxid: non-member', !isAdminMxid('@eve:localhost', parseAdminLocalparts('alice')))
  check('isAdminMxid: empty roster denies everyone', !isAdminMxid('@Alice:localhost', parseAdminLocalparts('')))
}

/* -------------------------------------------------------------------------- */
/* Files store: read / save                                                     */
/* -------------------------------------------------------------------------- */

{
  const dir = trackedDir()
  const store = createSupplyFilesStore(dir)
  const empty = store.read()
  check('read: absent files → null, never throws', empty.env === null && empty.registry === null)
  check('read: paths point into the config dir', empty.envPath === join(dir, '.env') && empty.registryPath === join(dir, 'provider-registry.json'))
}

{
  const dir = trackedDir()
  writeFileSync(join(dir, '.env'), `# deployment\nMOVIE_AI_VOICE=true\n${ADMIN_ENV_VAR}=alice, bob\n`, 'utf8')
  const store = createSupplyFilesStore(dir)

  // The core tamper guard: any payload altering the roster line is rejected.
  const promote = store.save({ env: `MOVIE_AI_VOICE=true\n${ADMIN_ENV_VAR}=alice, bob, eve\n` })
  check('save: rejects widening the admin roster', !promote.ok && promote.code === 'admin-list-disk-managed', JSON.stringify(promote))
  const demote = store.save({ env: `${ADMIN_ENV_VAR}=alice\n` })
  check('save: rejects shrinking the admin roster', !demote.ok && demote.code === 'admin-list-disk-managed')
  const drop = store.save({ env: 'MOVIE_AI_VOICE=true\n' })
  check('save: rejects deleting the admin line entirely', !drop.ok && drop.code === 'admin-list-disk-managed')

  // An unchanged roster (even re-formatted around it) saves.
  const ok = store.save({ env: `# deployment\nMOVIE_AI_VOICE=false\n${ADMIN_ENV_VAR}=alice, bob\nEXTRA=1\n` })
  check('save: accepts an env payload with an unchanged roster', ok.ok, JSON.stringify(ok))
  const after = readFileSync(join(dir, '.env'), 'utf8')
  check('save: wrote the payload verbatim', after.includes('MOVIE_AI_VOICE=false') && after.includes('EXTRA=1'))

  // Quoting is normalized by the guard's value extraction.
  const quoted = store.save({ env: `${ADMIN_ENV_VAR}="alice, bob"\n` })
  check('save: quoted roster value compares equal (quotes tolerated)', quoted.ok, JSON.stringify(quoted))

  // Registry payloads must parse to a JSON object.
  const badJson = store.save({ registry: '{ not json' })
  check('save: rejects malformed registry JSON', !badJson.ok && badJson.code === 'bad-json')
  const arrayJson = store.save({ registry: '[1,2]' })
  check('save: rejects a non-object registry JSON', !arrayJson.ok && arrayJson.code === 'bad-json')
  const goodJson = store.save({ registry: JSON.stringify({ providers: [] }) })
  check('save: accepts a valid registry object', goodJson.ok)
  check('save: registry round-trips to disk', readFileSync(join(dir, 'provider-registry.json'), 'utf8') === '{"providers":[]}')

  const nothing = store.save({})
  check('save: empty update is a no-op success', nothing.ok)
}

/* -------------------------------------------------------------------------- */
/* Files store: reset                                                           */
/* -------------------------------------------------------------------------- */

{
  const dir = trackedDir()
  writeFileSync(join(dir, '.env.example'), '# factory\nMOVIE_AI_VOICE=true\n', 'utf8')
  writeFileSync(join(dir, '.env'), `# live\nMOVIE_AI_VOICE=false\n${ADMIN_ENV_VAR}=alice\n`, 'utf8')
  writeFileSync(join(dir, 'provider-registry.example.json'), '{"factory":true}\n', 'utf8')
  writeFileSync(join(dir, 'provider-registry.json'), '{"mutated":true}', 'utf8')
  const store = createSupplyFilesStore(dir)

  check('registryExampleExists: true when the snapshot is bundled', registryExampleExists(dir))

  const envReset = store.reset('env')
  check('reset(env): ok', envReset.ok && (envReset.restored ?? []).includes('env'), JSON.stringify(envReset))
  const envText = readFileSync(join(dir, '.env'), 'utf8')
  check('reset(env): factory body restored', envText.includes('MOVIE_AI_VOICE=true') && !envText.includes('MOVIE_AI_VOICE=false'))
  check('reset(env): live roster carried over (never locks admins out)', envText.includes(`${ADMIN_ENV_VAR}=alice`))

  const regReset = store.reset('registry')
  check('reset(registry): ok', regReset.ok && (regReset.restored ?? []).includes('registry'))
  check('reset(registry): example snapshot restored byte-exact', readFileSync(join(dir, 'provider-registry.json'), 'utf8') === '{"factory":true}\n')

  const both = store.reset('both')
  check('reset(both): restores both targets', both.ok && (both.restored ?? []).length === 2)

  const bad = store.reset('nope' as 'env')
  check('reset: rejects an unknown target', !bad.ok && bad.code === 'bad-target')
}

{
  // No .env.example on disk → the env reset must fail closed, not guess.
  const dir = trackedDir()
  writeFileSync(join(dir, '.env'), `${ADMIN_ENV_VAR}=alice\n`, 'utf8')
  const store = createSupplyFilesStore(dir)
  const missing = store.reset('env')
  check('reset(env): missing .env.example → no-example', !missing.ok && missing.code === 'no-example')
  check('reset(env): a failed reset leaves .env untouched', readFileSync(join(dir, '.env'), 'utf8') === `${ADMIN_ENV_VAR}=alice\n`)
}

{
  // No registry example snapshot → fall back to the compiled default registry.
  const dir = trackedDir()
  const store = createSupplyFilesStore(dir)
  check('registryExampleExists: false without the snapshot', !registryExampleExists(dir))
  const fallback = store.reset('registry')
  check('reset(registry): ok without a snapshot (compiled fallback)', fallback.ok)
  const text = readFileSync(join(dir, 'provider-registry.json'), 'utf8')
  check('reset(registry): fallback equals the compiled default JSON', text === `${JSON.stringify(DEFAULT_PROVIDER_REGISTRY, null, 2)}\n`)
}

/* -------------------------------------------------------------------------- */
/* Summary                                                                      */
/* -------------------------------------------------------------------------- */

for (const dir of dirs) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // Temp-dir cleanup is best-effort.
  }
}

process.stdout.write(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`}\n`)
process.exit(failures === 0 ? 0 : 1)
