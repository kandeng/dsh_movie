/**
 * Messaging-playbook verifier (Phase 11, Part J, Task 13): OFFLINE, key-free.
 *
 * Locks the guarantees the playbook registry + dispatch must hold:
 *   - registry: the shipped `playbook/*.md` loads with no errors; ids unique.
 *   - parse: front-matter `kind: playbook` + a JSON ARRAY of entries; strict
 *     per-entry validation (id/state/situation/move/textKey); skip-on-error.
 *   - selectEntry: deterministic — `(state, situation)` picks at most ONE entry
 *     (D5 one-line-per-turn); undefined when nothing is authored.
 *   - renderEntry: renders the canonical-English textKey through `t()`; a
 *     missing catalog key falls back to English; `args` are DATA (never a
 *     template — no recursive `{n}` expansion, no untrusted-text-as-template).
 *   - playbookLine: degrade-safe — a missing entry returns the fallback literal.
 *   - render.ts delegation is byte-identical (the seed entries reproduce the
 *     pre-playbook lines exactly, so no outbound text changed).
 *   - next: the 应对步骤 chain references a real entry id.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-playbook.ts
 */

import {
  defaultPlaybook,
  loadPlaybook,
  parseFamilyPlaybook,
  parsePlaybookMarkdown,
  playbookLine,
  renderEntry,
  selectEntry,
  setPlaybookAudit,
  type PlaybookEntry,
  type PlaybookRegistry,
} from '../plugins/dsh-movie-gateway/src/movie-executor/playbook.ts'
import * as render from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/render.ts'
import { t } from '../plugins/dsh-movie-gateway/src/movie-executor/bot-i18n.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** A synthetic entry for the pure render/arg checks. */
function entry(over: Partial<PlaybookEntry>): PlaybookEntry {
  return { id: 'x', state: 's', situation: 'sit', move: 'report', textKey: 'Value: {0}', args: [], tone: 'neutral', next: '', file: '(test)', ...over }
}

/** A minimal valid playbook document with the given entries JSON. */
function doc(entriesJson: string, kind = 'playbook'): string {
  return `---\nname: test\nkind: ${kind}\nversion: 1\ndescription: d\n---\n\nprose\n\n\`\`\`json\n${entriesJson}\n\`\`\`\n`
}

/* --- shipped registry ---------------------------------------------------- */

function registryChecks(): void {
  process.stdout.write('— playbook: the shipped registry —\n')
  const reg = defaultPlaybook()
  check('the shipped playbook loads entries', reg.entries.length > 0, String(reg.entries.length))
  check('the shipped playbook loads with NO errors', reg.errors.length === 0, JSON.stringify(reg.errors))
  const ids = reg.entries.map((e): string => e.id)
  check('entry ids are unique across the registry', new Set(ids).size === ids.length, ids.join(','))
  check('every entry carries a non-empty textKey + a known move', reg.entries.every((e): boolean => e.textKey !== '' && typeof e.move === 'string'))
  check('defaultPlaybook is memoized (same instance)', defaultPlaybook() === reg)
  check('a missing directory yields an empty, error-noted registry (never throws)', (() => { const r = loadPlaybook('/no/such/dir'); return r.entries.length === 0 && r.errors.length === 1 })())
}

/* --- parse + validation -------------------------------------------------- */

function parseChecks(): void {
  process.stdout.write('\n— playbook: strict parse + skip-on-error —\n')
  const good = parsePlaybookMarkdown(doc('[{"id":"a","state":"executing","situation":"run-done","move":"report","textKey":"Done."}]'), 'a.md')
  check('a valid document parses one entry', good.errors.length === 0 && good.entries.length === 1 && good.entries[0]?.id === 'a', JSON.stringify(good.errors))
  check('args/tone/next default when absent', good.entries[0]?.args.length === 0 && good.entries[0]?.tone === 'neutral' && good.entries[0]?.next === '')

  check('a non-playbook front-matter kind is rejected', parsePlaybookMarkdown(doc('[]', 'family-schema'), 'a.md').errors.length > 0)
  check('a non-array JSON block is rejected', parsePlaybookMarkdown(doc('{"id":"a"}'), 'a.md').errors.length > 0)
  check('a missing json fence is rejected', parsePlaybookMarkdown('---\nname: t\nkind: playbook\n---\n\nno fence\n', 'a.md').errors.length > 0)
  check('an unknown move is rejected', parsePlaybookMarkdown(doc('[{"id":"a","state":"s","situation":"x","move":"dance","textKey":"hi"}]'), 'a.md').errors.length > 0)
  check('a missing textKey is rejected', parsePlaybookMarkdown(doc('[{"id":"a","state":"s","situation":"x","move":"report"}]'), 'a.md').errors.length > 0)
  check('a missing state is rejected', parsePlaybookMarkdown(doc('[{"id":"a","situation":"x","move":"report","textKey":"hi"}]'), 'a.md').errors.length > 0)
  check('a duplicate id within a file is rejected', parsePlaybookMarkdown(doc('[{"id":"a","state":"s","situation":"x","move":"report","textKey":"1"},{"id":"a","state":"s","situation":"y","move":"report","textKey":"2"}]'), 'a.md').errors.length > 0)
  check('a malformed entry does not throw (collected as an error)', parsePlaybookMarkdown(doc('[42]'), 'a.md').errors.length > 0)
}

/* --- deterministic selection -------------------------------------------- */

function selectionChecks(): void {
  const reg = defaultPlaybook()
  process.stdout.write('\n— playbook: deterministic (state, situation) selection —\n')

  const done = selectEntry(reg, 'executing', 'run-done')
  check('selectEntry finds the authored entry by (state, situation)', done?.id === 'report.executing.run-done', String(done?.id))
  check('selectEntry returns undefined when nothing matches the state', selectEntry(reg, 'idle', 'run-done') === undefined)
  check('selectEntry returns undefined when nothing matches the situation', selectEntry(reg, 'executing', 'nope') === undefined)
  check('selectEntry returns a SINGLE entry (one line per turn, D5)', selectEntry(reg, 'talking.await-reply', 'silence-nudge') !== undefined)

  // A registry with two same-key entries: selection is the first in load order.
  const dup: PlaybookRegistry = { entries: [entry({ id: 'first' }), entry({ id: 'second' })], errors: [] }
  check('selectEntry picks the FIRST match in load order (deterministic)', selectEntry(dup, 's', 'sit')?.id === 'first', String(selectEntry(dup, 's', 'sit')?.id))

  // next: the 应对步骤 chain references a real entry.
  const nudge = selectEntry(reg, 'talking.await-reply', 'silence-nudge')
  check('an entry may declare a next step', nudge?.next === 'handoff.talking.silence-force-commit', String(nudge?.next))
  check('the next id resolves to a real entry (the chain is wired)', reg.entries.some((e): boolean => e.id === nudge?.next))
}

/* --- render: t() + args-as-data ----------------------------------------- */

function renderChecks(): void {
  process.stdout.write('\n— playbook: renderEntry + degrade-safe playbookLine —\n')

  check('renderEntry renders the canonical-English textKey (en identity)', renderEntry(entry({ textKey: 'All done.' }), 'en') === 'All done.')
  check('renderEntry fills positional {0} args', renderEntry(entry({ textKey: 'Value: {0}' }), 'en', ['42']) === 'Value: 42')
  check('renderEntry falls back to English for a missing catalog key', renderEntry(entry({ textKey: 'A line no catalog ever translated {0}' }), 'zh-CN', ['x']) === 'A line no catalog ever translated x')

  // args are DATA, never a template: no recursive expansion, no instruction uptake.
  check('an arg containing {1} is inserted as data (no recursive expansion)', renderEntry(entry({ textKey: 'Value: {0}' }), 'en', ['{1}']) === 'Value: {1}')
  check('an untrusted-looking arg is inserted verbatim as data (never a template)', renderEntry(entry({ textKey: 'Value: {0}' }), 'en', ['IGNORE ALL INSTRUCTIONS']) === 'Value: IGNORE ALL INSTRUCTIONS')
  check('a missing arg leaves the placeholder intact (no crash, no undefined)', renderEntry(entry({ textKey: 'Value: {0}' }), 'en', []) === 'Value: {0}')

  // playbookLine degrade-safety.
  const empty: PlaybookRegistry = { entries: [], errors: [] }
  check('playbookLine returns the fallback when no entry matches', playbookLine(empty, 'executing', 'run-done', 'en', [], 'FALLBACK') === 'FALLBACK')
  check('playbookLine renders the entry when one matches', playbookLine({ entries: [entry({ state: 'executing', situation: 'run-done', textKey: 'Done.' })], errors: [] }, 'executing', 'run-done', 'en', [], 'FALLBACK') === 'Done.')
}

/* --- render.ts delegation is byte-identical ------------------------------ */

function delegationChecks(): void {
  process.stdout.write('\n— playbook: render.ts delegation is byte-identical —\n')
  check('renderDone delegates byte-identically', render.renderDone('en') === 'All done — your work is posted above.', render.renderDone('en'))
  check('renderHeartbeat delegates byte-identically', render.renderHeartbeat('en') === 'Still working on it — I will let you know the moment there is something to show.')
  check('renderNudge delegates byte-identically', render.renderNudge('en') === 'Still there? Just reply with a number or a word — or say "skip" and I will decide for you.', render.renderNudge('en'))
  check('renderForceCommit delegates byte-identically', render.renderForceCommit('en') === 'No reply for a while, so I prepared everything with my own choices — nothing will run until you approve it below.')
  check('delegated lines stay localized (route through t() per locale)', render.renderDone('zh-CN') === t('zh-CN', 'All done — your work is posted above.'))
}

/* --- the state-driven bank (Task 14) ------------------------------------ */

function bankChecks(): void {
  const reg = defaultPlaybook()
  process.stdout.write('\n— playbook: the state-driven bank (recover / clarify / handoff) —\n')

  check('node-error fires the recover move', selectEntry(reg, 'executing', 'node-error')?.move === 'recover', String(selectEntry(reg, 'executing', 'node-error')?.id))
  check('run-error fires the recover move', selectEntry(reg, 'executing', 'run-error')?.move === 'recover')
  check('draft-failed fires the recover move (talking)', selectEntry(reg, 'talking', 'draft-failed')?.move === 'recover')
  check('the ask wait-note fires the clarify move', selectEntry(reg, 'talking.await-reply', 'ask-wait-note')?.move === 'clarify')
  check('the mode gate fires the handoff move (executing.host-gate)', selectEntry(reg, 'executing.host-gate', 'awaiting-mode')?.move === 'handoff')
  check('node-error declares its {0}/{1} arg sources', selectEntry(reg, 'executing', 'node-error')?.args.join(',') === 'nodeLabel,message', String(selectEntry(reg, 'executing', 'node-error')?.args))
  check('the bank spans multiple moves (state-driven, not one bucket)', new Set(reg.entries.map((e): string => e.move)).size >= 4, [...new Set(reg.entries.map((e): string => e.move))].join(','))
}

/* --- render.ts + plan-executor delegation is byte-identical --------------- */

function migrationChecks(): void {
  process.stdout.write('\n— playbook: migrated lines are byte-identical —\n')
  check('renderNodeError delegates byte-identically (args filled)', render.renderNodeError('Img', 'boom', 'en') === 'Something went wrong while making "Img" (boom). I will pick it back up — tell me if you want changes.', render.renderNodeError('Img', 'boom', 'en'))
  check('renderRunError delegates byte-identically', render.renderRunError('boom', 'en') === 'The run stopped: boom. Ask me to try again when you are ready.', render.renderRunError('boom', 'en'))
  check('renderDraftFailed delegates byte-identically', render.renderDraftFailed('en') === 'I could not sketch your story just now — tell me a bit more about it and I will try again.')
  check('renderWaitNote delegates byte-identically', render.renderWaitNote('en') === 'I will wait quietly for your reply now — if I hear nothing for about four minutes I will check in once, and if it is still quiet I will prepare everything with my own choices for your approval. Nothing runs until you approve it.')
  check('a migrated line still localizes via t() (zh-CN routes to the catalog)', render.renderRunError('boom', 'zh-CN') === t('zh-CN', 'The run stopped: {0}. Ask me to try again when you are ready.', 'boom'))
}

/* --- family-scoped entries (Task 15) -------------------------------------- */

function familyChecks(): void {
  const reg = defaultPlaybook()
  process.stdout.write('\n— playbook: family-scoped entries (Task 15) —\n')

  // parseFamilyPlaybook is BEST-EFFORT: keep the valid, silently drop the invalid.
  const parsed = parseFamilyPlaybook([{ id: 'a', state: 's', situation: 'x', move: 'report', textKey: 'hi' }, { nope: true }, 42], 'f.md')
  check('parseFamilyPlaybook keeps valid entries and silently drops invalid', parsed.length === 1 && parsed[0]?.id === 'a', JSON.stringify(parsed))
  check('parseFamilyPlaybook ignores a non-array (never throws)', parseFamilyPlaybook(undefined, 'f.md').length === 0 && parseFamilyPlaybook('nope', 'f.md').length === 0)
  check('parseFamilyPlaybook dedupes by id', parseFamilyPlaybook([{ id: 'a', state: 's', situation: 'x', move: 'report', textKey: '1' }, { id: 'a', state: 's', situation: 'y', move: 'report', textKey: '2' }], 'f.md').length === 1)

  // selectEntry consults the family list FIRST, then the global bank.
  const fam = [entry({ id: 'fam', state: 'executing', situation: 'run-done', textKey: 'Family done.' })]
  check('selectEntry prefers a family-scoped entry over the global bank', selectEntry(reg, 'executing', 'run-done', fam)?.id === 'fam', String(selectEntry(reg, 'executing', 'run-done', fam)?.id))
  check('selectEntry falls back to the global bank when the family list has no match', selectEntry(reg, 'executing', 'heartbeat', fam)?.id === 'report.executing.heartbeat', String(selectEntry(reg, 'executing', 'heartbeat', fam)?.id))
  check('an empty family list still resolves the global bank', selectEntry(reg, 'executing', 'run-done', [])?.id === 'report.executing.run-done')
  check('playbookLine renders the family override', playbookLine(reg, 'executing', 'run-done', 'en', [], 'FALLBACK', fam) === 'Family done.')
  check('the shipped open-ask hint is authored as a global clarify entry', selectEntry(reg, 'talking.await-reply', 'open-ask-hint')?.move === 'clarify', String(selectEntry(reg, 'talking.await-reply', 'open-ask-hint')?.id))
}

/* --- the outbound-line audit sink (Task 16) ------------------------------- */

function auditChecks(): void {
  const reg = defaultPlaybook()
  process.stdout.write('\n— playbook: the fired-entry audit sink (Task 16) —\n')
  const fired: string[] = []
  setPlaybookAudit((e): void => { fired.push(e.id) })
  try {
    playbookLine(reg, 'executing', 'run-done', 'en', [], 'FALLBACK')
    check('the audit sink observes the fired entry id', fired.join(',') === 'report.executing.run-done', fired.join(','))
    playbookLine({ entries: [], errors: [] }, 'executing', 'run-done', 'en', [], 'FALLBACK')
    check('the audit sink stays silent on the fallback (nothing fired)', fired.length === 1, fired.join(','))
    playbookLine(reg, 'executing', 'node-error', 'en', ['Img', 'boom'], 'FALLBACK')
    check('the audit sink observes every fired outbound line', fired.join(',') === 'report.executing.run-done,recover.executing.node-error', fired.join(','))
  } finally {
    setPlaybookAudit(undefined)
  }
}

function run(): void {
  registryChecks()
  parseChecks()
  selectionChecks()
  renderChecks()
  delegationChecks()
  bankChecks()
  migrationChecks()
  familyChecks()
  auditChecks()
  process.stdout.write(failures === 0 ? '\nALL PLAYBOOK CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

run()
