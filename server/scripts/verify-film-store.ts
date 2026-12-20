/**
 * Film-index store verifier (Task 10): OFFLINE and key-free.
 *
 * Exercises the per-room FILM index that gives every film-scoped artifact its
 * `<filmId>` address, over a real temp dir:
 *   - empty-room defaults, mintFilm (id shape, active pointer, dir creation,
 *     oldest-first listing, title derivation),
 *   - setActive (known/unknown), activeFilm,
 *   - resolveFilm by 1-based number, exact id, and case-insensitive title
 *     fragment (newest match wins) + every miss degrading to null,
 *   - touchFilm recency, writeIndex/readIndex round-trip + cross-instance
 *     persistence,
 *   - path-safety: a hostile filmId never escapes the room's `films/` dir,
 *   - the pure helpers sanitizeFilm + filmTitle,
 *   - LEGACY migration: a pre-multi-film flat room is folded into one
 *     `f-legacy` film (files moved, marked active), idempotent on re-run, and a
 *     flat room with no film-scoped files migrates to nothing,
 *   - removeFilms (the `/clear` purge) drops the index + every film directory.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-film-store.ts
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createFilmStore,
  filmTitle,
  LEGACY_FILM_ID,
  sanitizeFilm,
  type FilmIndex,
  type FilmStore,
} from '../plugins/dsh-movie-gateway/src/movie-executor/film-store.ts'
import { sanitizeRoom } from '../plugins/dsh-movie-gateway/src/workspace-store.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** A room's flat `memory/` directory (where a legacy room keeps its files). */
function memoryDir(root: string, roomId: string): string {
  return join(root, sanitizeRoom(roomId), 'memory')
}

/* --- pure helpers --------------------------------------------------------- */

function helperChecks(): void {
  process.stdout.write('— film-store: sanitizeFilm path guard —\n')
  check('an allowed id is kept verbatim', sanitizeFilm('f-abc_123') === 'f-abc_123', sanitizeFilm('f-abc_123'))
  check('separators + dots are folded to underscores', !sanitizeFilm('../../etc/passwd').includes('/') && !sanitizeFilm('../../etc/passwd').includes('.'), sanitizeFilm('../../etc/passwd'))
  check('an empty id degrades to f-unknown', sanitizeFilm('') === 'f-unknown')
  check('a dot-only id degrades to f-unknown', sanitizeFilm('...') === 'f-unknown')

  process.stdout.write('\n— film-store: filmTitle derivation —\n')
  check('a short goal is the title verbatim', filmTitle('make a short film') === 'make a short film')
  check('the first non-empty line wins', filmTitle('  line one \n line two ') === 'line one', filmTitle('  line one \n line two '))
  check('interior whitespace is collapsed', filmTitle('a    b') === 'a b')
  check('an empty goal is Untitled film', filmTitle('') === 'Untitled film' && filmTitle('   ') === 'Untitled film')
  const long = filmTitle('x'.repeat(80))
  check('a long goal is truncated to 60 chars with an ellipsis', long.length === 60 && long.endsWith('…'), `len ${long.length}`)
}

/* --- index CRUD ----------------------------------------------------------- */

function crudChecks(): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-film-store-'))
  try {
    const films: FilmStore = createFilmStore(root)
    const room = '!film-room:localhost'

    process.stdout.write('\n— film-store: empty-room defaults —\n')
    const empty = films.readIndex(room)
    check('a fresh index is rev 0 with no active film', empty.rev === 0 && empty.activeFilmId === null && empty.films.length === 0, JSON.stringify(empty))
    check('listFilms on a fresh room is []', films.listFilms(room).length === 0)
    check('activeFilm on a fresh room is null', films.activeFilm(room) === null)
    check('resolveFilm on a fresh room is null', films.resolveFilm(room, '1') === null)

    process.stdout.write('\n— film-store: mintFilm —\n')
    const f1 = films.mintFilm(room, 'a lighthouse keeper')
    check('a minted id has the f- prefix', f1.startsWith('f-'), f1)
    check('mintFilm marks the new film active', films.activeFilm(room) === f1)
    check('mintFilm creates the film directory', existsSync(films.filmDir(room, f1)))
    check('listFilms now has one film', films.listFilms(room).length === 1)
    check('the title is derived from the goal', films.listFilms(room)[0]?.title === 'a lighthouse keeper', String(films.listFilms(room)[0]?.title))

    const f2 = films.mintFilm(room, 'a second film')
    check('a second mint becomes the active film', films.activeFilm(room) === f2 && f2 !== f1)
    check('listFilms is oldest-first', films.listFilms(room).map((e): string => e.filmId).join(',') === `${f1},${f2}`, films.listFilms(room).map((e): string => e.filmId).join(','))
    check('the index rev bumped on each structural write', films.readIndex(room).rev >= 2, String(films.readIndex(room).rev))

    process.stdout.write('\n— film-store: setActive —\n')
    check('setActive re-points at a known film', films.setActive(room, f1) === true && films.activeFilm(room) === f1)
    check('setActive on the already-active film is a no-op true', films.setActive(room, f1) === true)
    check('setActive on an unknown film is false', films.setActive(room, 'f-does-not-exist') === false)
    films.setActive(room, f2)

    process.stdout.write('\n— film-store: resolveFilm —\n')
    check('a 1-based number resolves by listing position', films.resolveFilm(room, '1') === f1 && films.resolveFilm(room, '2') === f2)
    check('an out-of-range number is null', films.resolveFilm(room, '0') === null && films.resolveFilm(room, '3') === null)
    check('an exact filmId resolves', films.resolveFilm(room, f1) === f1)
    check('a title fragment resolves case-insensitively', films.resolveFilm(room, 'LIGHTHOUSE') === f1, String(films.resolveFilm(room, 'LIGHTHOUSE')))
    check('an unknown selector is null', films.resolveFilm(room, 'no-such-thing') === null)
    check('an empty selector is null', films.resolveFilm(room, '   ') === null)
    // Newest match wins on a repeated fragment.
    const f3 = films.mintFilm(room, 'a lighthouse keeper, part two')
    check('a repeated fragment resolves to the newest film', films.resolveFilm(room, 'lighthouse') === f3, String(films.resolveFilm(room, 'lighthouse')))

    process.stdout.write('\n— film-store: touchFilm recency —\n')
    const before = films.listFilms(room).find((e): boolean => e.filmId === f1)?.updatedAt ?? 0
    films.touchFilm(room, f1)
    const after = films.listFilms(room).find((e): boolean => e.filmId === f1)?.updatedAt ?? 0
    check('touchFilm bumps updatedAt (never lowers it)', after >= before, `${before} -> ${after}`)
    check('touchFilm on an unknown film is a no-op', (() => { try { films.touchFilm(room, 'f-nope'); return true } catch { return false } })())

    process.stdout.write('\n— film-store: writeIndex/readIndex round-trip + persistence —\n')
    const snapshot: FilmIndex = films.readIndex(room)
    const reread: FilmStore = createFilmStore(root)
    check('a fresh store instance re-reads the same index', reread.activeFilm(room) === snapshot.activeFilmId && reread.listFilms(room).length === snapshot.films.length)
    check('film ids survive the round-trip', reread.listFilms(room).map((e): string => e.filmId).join(',') === snapshot.films.map((e): string => e.filmId).join(','))

    process.stdout.write('\n— film-store: path-safety of filmDir —\n')
    const filmsRoot = join(memoryDir(root, room), 'films')
    const hostile = films.filmDir(room, '../../../escape')
    check('a hostile filmId stays under the room films/ dir', hostile.startsWith(filmsRoot), hostile)
    check('a hostile filmId never reintroduces a separator above films/', !hostile.slice(filmsRoot.length).includes('..'), hostile)

    process.stdout.write('\n— film-store: removeFilms (the /clear purge) —\n')
    films.removeFilms(room)
    check('removeFilms drops the index', films.readIndex(room).films.length === 0 && films.activeFilm(room) === null)
    check('removeFilms drops the films directory', !existsSync(filmsRoot))
    check('removeFilms is idempotent', (() => { try { films.removeFilms(room); return true } catch { return false } })())
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/* --- legacy migration ----------------------------------------------------- */

function migrationChecks(): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-film-migrate-'))
  try {
    const films: FilmStore = createFilmStore(root)

    process.stdout.write('\n— film-store: legacy flat-room migration —\n')
    const legacy = '!legacy-room:localhost'
    const dir = memoryDir(root, legacy)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'clarify.json'), JSON.stringify({ goal: 'a legacy noir', schemaId: 'movie' }), 'utf8')
    writeFileSync(join(dir, 'plan.json'), JSON.stringify({ goal: 'a legacy noir', steps: [] }), 'utf8')
    writeFileSync(join(dir, 'artifact-index.json'), JSON.stringify([]), 'utf8')
    // A room-level file that must NOT move (it is shared, not film-scoped).
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ locale: 'zh-CN' }), 'utf8')

    const migrated = films.readIndex(legacy)
    check('a legacy room migrates to exactly one film', migrated.films.length === 1, JSON.stringify(migrated.films))
    check('the migrated film is the legacy id', migrated.films[0]?.filmId === LEGACY_FILM_ID, String(migrated.films[0]?.filmId))
    check('the legacy film is marked active', migrated.activeFilmId === LEGACY_FILM_ID)
    check('the title is read from the legacy card goal', migrated.films[0]?.title === 'a legacy noir', String(migrated.films[0]?.title))
    const legacyDir = films.filmDir(legacy, LEGACY_FILM_ID)
    check('clarify.json moved into the film dir', existsSync(join(legacyDir, 'clarify.json')))
    check('plan.json moved into the film dir', existsSync(join(legacyDir, 'plan.json')))
    check('artifact-index.json moved into the film dir', existsSync(join(legacyDir, 'artifact-index.json')))
    check('the flat copies are gone', !existsSync(join(dir, 'clarify.json')) && !existsSync(join(dir, 'plan.json')) && !existsSync(join(dir, 'artifact-index.json')))
    check('the migrated card content survived the move', JSON.parse(readFileSync(join(legacyDir, 'clarify.json'), 'utf8')).schemaId === 'movie')
    check('a room-level file is left flat (not film-scoped)', existsSync(join(dir, 'state.json')))

    process.stdout.write('\n— film-store: migration is idempotent —\n')
    const again = createFilmStore(root).readIndex(legacy)
    check('a second read does not re-mint or duplicate', again.films.length === 1 && again.films[0]?.filmId === LEGACY_FILM_ID, JSON.stringify(again.films))
    check('a mint after migration adds a SECOND film (legacy preserved)', (() => {
      const f = createFilmStore(root).mintFilm(legacy, 'a brand new film')
      const list = createFilmStore(root).listFilms(legacy)
      return f !== LEGACY_FILM_ID && list.length === 2 && list[0]?.filmId === LEGACY_FILM_ID
    })())

    process.stdout.write('\n— film-store: a flat room with no film files migrates to nothing —\n')
    const bare = '!bare-room:localhost'
    const bareDir = memoryDir(root, bare)
    mkdirSync(bareDir, { recursive: true })
    writeFileSync(join(bareDir, 'state.json'), JSON.stringify({ locale: 'en' }), 'utf8')
    const bareIndex = films.readIndex(bare)
    check('no film-scoped files means no migration', bareIndex.films.length === 0 && bareIndex.activeFilmId === null, JSON.stringify(bareIndex))
    check('no films.json is written for a non-migrated room', !existsSync(join(bareDir, 'films.json')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function run(): void {
  helperChecks()
  crudChecks()
  migrationChecks()
  process.stdout.write(failures === 0 ? '\nALL FILM-STORE CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

run()
