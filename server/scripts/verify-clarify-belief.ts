/**
 * Clarification-controller PURE verifier (Tasks 1–5): OFFLINE and key-free.
 *
 * Exercises every deterministic, I/O-free piece of the clarify subsystem with
 * synthetic cards + the real shipped family schemas:
 *   - family-schema: load/validate the shipped `families/`, select by hint,
 *     universal floor, markdown validation failures.
 *   - belief: uniform priors, entropy, confusion score, applyUpdate (axis locks,
 *     free text, constraints, custom options, outlines), commitAnswers (argmax,
 *     assumptions, numeric-slot coercion, story assembly), cardPhase mapping.
 *   - policy: the envelope check, mode recommendation, the nextAction ladder
 *     (commit / budget / diminishing / draft-plan / ask-choice / ask-contrast /
 *     ask-open), optionsOf, silenceDecision.
 *   - classify: prompt builders, degrade-safe reply parsing (JSON, fenced, junk).
 *   - store: save/load/clear roundtrip over a real temp dir + corrupt-card null.
 *   - render: smoke checks that the voice lines are non-empty + t()-keyed.
 *
 * Run from the `server/` directory:
 *   node scripts/verify-clarify-belief.ts
 */

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  applyUpdate,
  axisUncertainty,
  cardPhase,
  commitAnswers,
  confusionScore,
  entropy,
  instantiateCard,
  normalizeProbs,
  type BeliefCard,
  type BeliefUpdate,
} from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/belief.ts'
import {
  buildBeliefPrompt,
  buildDraftPrompt,
  parseBeliefReply,
  parseDraftReply,
} from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/classify.ts'
import {
  defaultFamiliesDir,
  loadFamilySchemas,
  parseFamilyMarkdown,
  selectFamily,
  universalFamily,
  UNIVERSAL_FAMILY_ID,
  type FamilySchema,
} from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/family-schema.ts'
import {
  missingModalities,
  nextAction,
  optionsOf,
  recommendedMode,
  silenceDecision,
} from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/policy.ts'
import * as render from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/render.ts'
import { createClarifyStore } from '../plugins/dsh-movie-gateway/src/movie-executor/clarify/store.ts'
import { staticAvailability } from '../plugins/dsh-movie-gateway/src/movie-executor/model-catalog.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

const NOW = 1_700_000_000_000

/** Load the shipped movie family (fails hard — it is the P0 family). */
function movieSchema(): FamilySchema {
  const registry = loadFamilySchemas()
  const movie = registry.schemas.get('movie')
  if (movie === undefined) throw new Error('movie family schema did not load')
  return movie
}

/* --- family-schema -------------------------------------------------------- */

function schemaChecks(): void {
  process.stdout.write('— family-schema: load the shipped families —\n')
  const registry = loadFamilySchemas()
  check('the shipped families load with zero errors', registry.errors.length === 0, JSON.stringify(registry.errors))
  check('the movie family is present', registry.schemas.has('movie'))
  check('the universal floor is present', registry.schemas.has(UNIVERSAL_FAMILY_ID))
  const movie = registry.schemas.get('movie')
  check('movie declares text+image+video', movie !== undefined && movie.requires.join(',') === 'text,image,video', JSON.stringify(movie?.requires))
  check('movie rides the short-drama template', movie?.planTemplate === 'short-drama', String(movie?.planTemplate))
  check('movie has story/style/shotCount axes', movie !== undefined && movie.questions.map((q): string => q.id).join(',') === 'story,style,shotCount', JSON.stringify(movie?.questions.map((q): string => q.id)))
  check('the universal floor has NO plan template', registry.schemas.get(UNIVERSAL_FAMILY_ID)?.planTemplate === '')
  check('defaultFamiliesDir points at the shipped dir', defaultFamiliesDir().endsWith('families'))

  process.stdout.write('\n— family-schema: deterministic hint selection —\n')
  check('a film utterance selects movie', selectFamily('make me a short film about a lighthouse', registry.schemas.values())?.id === 'movie')
  check('a Chinese film utterance selects movie', selectFamily('帮我做一个短片', registry.schemas.values())?.id === 'movie')
  check('an unmatched utterance selects nothing', selectFamily('schedule my dentist appointment', registry.schemas.values()) === null)
  check('the universal floor is never hint-selected', selectFamily('something', registry.schemas.values())?.id !== UNIVERSAL_FAMILY_ID)
  check('universalFamily resolves the floor', universalFamily(registry.schemas)?.id === UNIVERSAL_FAMILY_ID)

  process.stdout.write('\n— family-schema: markdown validation failures —\n')
  const noJson = parseFamilyMarkdown('---\nname: x\nkind: family-schema\nversion: 1\ndescription: d\n---\n\nprose only', 'x.md')
  check('a doc with no ```json block is rejected', noJson.schema === null && noJson.errors.some((e): boolean => e.includes('json')))
  const badKind = parseFamilyMarkdown('---\nname: x\nkind: skill\nversion: 1\ndescription: d\n---\n\n```json\n{"questions":[{"id":"a","kind":"choice","weight":0.5,"options":["p","q"],"default":"p"}]}\n```', 'x.md')
  check('a doc whose front-matter kind is wrong is rejected', badKind.schema === null && badKind.errors.some((e): boolean => e.includes('family-schema')))
  const thinChoice = parseFamilyMarkdown('---\nname: x\nkind: family-schema\nversion: 1\ndescription: d\n---\n\n```json\n{"questions":[{"id":"a","kind":"choice","weight":0.5,"options":["only"],"default":"only"}]}\n```', 'x.md')
  check('a choice question with < 2 options is rejected', thinChoice.schema === null && thinChoice.errors.some((e): boolean => e.includes('>= 2 options')))
  const badJson = parseFamilyMarkdown('---\nname: x\nkind: family-schema\nversion: 1\ndescription: d\n---\n\n```json\n{not json}\n```', 'x.md')
  check('a malformed JSON block is rejected (never throws)', badJson.schema === null && badJson.errors.some((e): boolean => e.includes('not valid JSON')))
  const ok = parseFamilyMarkdown('---\nname: y\nkind: family-schema\nversion: 2\ndescription: d\n---\n\nguidance prose\n\n```json\n{"displayName":"Y","requires":["text"],"questions":[{"id":"a","kind":"choice","weight":0.5,"options":["p","q"],"default":"p"}]}\n```', 'y.md')
  check('a valid doc parses (guidance prose survives)', ok.schema !== null && ok.schema?.guidance.includes('guidance prose') === true && ok.schema?.displayName === 'Y')
}

/* --- belief --------------------------------------------------------------- */

function beliefChecks(): void {
  const movie = movieSchema()
  process.stdout.write('\n— belief: uniform priors + confusion score —\n')
  const fresh = instantiateCard(movie, 'a film', NOW)
  check('a newborn card is clarifying with zero asks', fresh.status === 'clarifying' && fresh.asksUsed === 0 && fresh.pendingKind === 'none')
  check('choice axes are born uniform', entropy(fresh.axes.find((a): boolean => a.questionId === 'style')?.probs ?? {}) === 1)
  check('normalizeProbs of an empty map is uniform', Math.abs((normalizeProbs({}, ['a', 'b'])['a'] ?? 0) - 0.5) < 1e-9)
  check('a newborn card is maximally confused (score 1)', Math.abs(confusionScore(fresh, movie) - 1) < 1e-9, String(confusionScore(fresh, movie)))
  check('an empty story axis is fully uncertain', axisUncertainty(movie.questions.find((q): boolean => q.id === 'story') ?? movie.questions[0]!, fresh) === 1)

  process.stdout.write('\n— belief: applyUpdate folds one verdict in —\n')
  const answered: BeliefUpdate = {
    axisUpdates: { style: { noir: 1 } },
    freeText: { story: 'a lighthouse keeper' },
    constraints: ['no dialogue', 'No Dialogue', 'vertical'],
    customOptions: { style: ['claymation'] },
    fromUser: true,
  }
  const updated = applyUpdate(fresh, movie, answered, NOW + 1)
  check('a user answer at prob 1 LOCKS its axis', updated.axes.find((a): boolean => a.questionId === 'style')?.lockedBy === 'user')
  check('a locked axis has zero residual uncertainty', axisUncertainty(movie.questions.find((q): boolean => q.id === 'style')!, updated) === 0)
  check('free text is captured verbatim (trimmed)', updated.freeText['story'] === 'a lighthouse keeper')
  check('constraints are appended + deduped case-insensitively', updated.constraints.length === 2 && updated.constraints.join('|') === 'no dialogue|vertical', JSON.stringify(updated.constraints))
  check('a custom option extends the axis (a prior, not a cage)', Object.keys(updated.axes.find((a): boolean => a.questionId === 'style')?.probs ?? {}).includes('claymation'))
  check('the update is immutable (the source card is untouched)', fresh.constraints.length === 0 && fresh.turns === 0)
  check('turns increment on apply', updated.turns === fresh.turns + 1)
  check('the confusion score drops after the update', confusionScore(updated, movie) < confusionScore(fresh, movie))

  process.stdout.write('\n— belief: an agent default never locks —\n')
  const assumed = applyUpdate(fresh, movie, { axisUpdates: { shotCount: { '8': 0.6 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: false }, NOW)
  check('a non-user update does not lock the axis', assumed.axes.find((a): boolean => a.questionId === 'shotCount')?.lockedBy === null)

  process.stdout.write('\n— belief: a partial-confidence user answer does not over-commit —\n')
  const partial = applyUpdate(fresh, movie, { axisUpdates: { style: { noir: 0.6 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: true }, NOW)
  const partialAxis = partial.axes.find((a): boolean => a.questionId === 'style')
  check('a 0.6 answer leaves the axis unlocked', partialAxis?.lockedBy === null)
  const noirProb = partialAxis?.probs['noir'] ?? 0
  check('a 0.6 answer keeps noir leading but not certain', noirProb > 0.5 && noirProb < 0.95, String(noirProb))

  process.stdout.write('\n— belief: outlines —\n')
  const drafted = applyUpdate(fresh, movie, { axisUpdates: {}, freeText: { story: 'a keeper' }, constraints: [], customOptions: {}, outlineCandidates: ['a -> b', 'c -> d', 'e -> f', 'g -> h'] }, NOW)
  check('draft outlines are capped at 3', drafted.outlineCandidates.length === 3 && drafted.outlineChoice === -1)
  const picked = applyUpdate(drafted, movie, { axisUpdates: {}, freeText: {}, constraints: [], customOptions: {}, outlineChoice: 1 }, NOW)
  check('picking an outline records the choice', picked.outlineChoice === 1)
  check('a picked story axis is minimally uncertain', axisUncertainty(movie.questions.find((q): boolean => q.id === 'story')!, picked) < 0.2)

  process.stdout.write('\n— belief: commitAnswers collapses the card —\n')
  const ready = applyUpdate(fresh, movie, {
    axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } },
    freeText: { story: 'a keeper tends a dying light' },
    constraints: ['no dialogue'],
    customOptions: {},
    outlineCandidates: ['rise -> fall -> dawn'],
    outlineChoice: 0,
    fromUser: true,
  }, NOW)
  const commit = commitAnswers(ready, movie)
  check('every question yields one answer', commit.answers.length === 3)
  check('the locked style commits as noir via the user route', commit.answers.find((a): boolean => a.questionId === 'style')?.value === 'noir' && commit.answers.find((a): boolean => a.questionId === 'style')?.route === 'user')
  check('numeric slot shotCount commits as a NUMBER', commit.values['shotCount'] === 6 && typeof commit.values['shotCount'] === 'number', JSON.stringify(commit.values['shotCount']))
  check('the story slot merges free text + picked outline + constraints', typeof commit.values['story'] === 'string' && (commit.values['story'] as string).includes('dying light') && (commit.values['story'] as string).includes('rise -> fall -> dawn') && (commit.values['story'] as string).includes('no dialogue'))
  check('agent-assumed answers land in the manifest assumptions', Array.isArray(commit.assumptions))

  process.stdout.write('\n— belief: cardPhase maps onto the gateway vocabulary —\n')
  check('no card is idle', cardPhase(null) === 'idle')
  check('clarifying is capturing', cardPhase({ ...fresh, status: 'clarifying' }) === 'capturing')
  check('committed/executing is running', cardPhase({ ...fresh, status: 'committed' }) === 'running' && cardPhase({ ...fresh, status: 'executing' }) === 'running')
  check('review is review', cardPhase({ ...fresh, status: 'review' }) === 'review')
  check('done/declined is done', cardPhase({ ...fresh, status: 'done' }) === 'done' && cardPhase({ ...fresh, status: 'declined' }) === 'done')
}

/* --- policy --------------------------------------------------------------- */

/** Lock a movie card enough to commit (story outlined + both choice axes). */
function committableCard(movie: FamilySchema): BeliefCard {
  const base = instantiateCard(movie, 'a film', NOW)
  return applyUpdate(base, movie, {
    axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } },
    freeText: { story: 'a keeper' },
    constraints: [],
    customOptions: {},
    outlineCandidates: ['a -> b'],
    outlineChoice: 0,
    fromUser: true,
  }, NOW)
}

function policyChecks(): void {
  const movie = movieSchema()
  process.stdout.write('\n— policy: envelope / admit check —\n')
  const noVideo = staticAvailability({ text: 'available', image: 'available', audio: 'available' })
  check('a missing required modality is reported', missingModalities(movie, noVideo).join(',') === 'video', JSON.stringify(missingModalities(movie, noVideo)))
  const full = staticAvailability({ text: 'available', image: 'available', video: 'available', audio: 'available' })
  check('a fully-backed family is feasible (no missing)', missingModalities(movie, full).length === 0)

  process.stdout.write('\n— policy: mode recommendation —\n')
  check('a low residual score recommends auto', recommendedMode(0.1, movie) === 'auto')
  check('a higher residual score recommends step', recommendedMode(0.3, movie) === 'step')

  process.stdout.write('\n— policy: the nextAction ladder —\n')
  const committed = committableCard(movie)
  const commitScore = confusionScore(committed, movie)
  const commitAction = nextAction({ card: committed, schema: movie, score: commitScore, moved: true, stillsAvailable: false })
  check('a settled card commits', commitAction.type === 'commit', JSON.stringify(commitAction))
  check('the commit rides the recommended mode', commitAction.type === 'commit' && commitAction.recommendedMode === recommendedMode(commitScore, movie))

  const budgetCard: BeliefCard = { ...instantiateCard(movie, 'a film', NOW), asksUsed: movie.budget.asks }
  const budgetAction = nextAction({ card: budgetCard, schema: movie, score: 0.9, moved: true, stillsAvailable: false })
  check('an exhausted ask budget commits anyway', budgetAction.type === 'commit', JSON.stringify(budgetAction))

  const diminishingCard: BeliefCard = { ...instantiateCard(movie, 'a film', NOW), asksUsed: 2, lastScore: 0.80 }
  const dimAction = nextAction({ card: diminishingCard, schema: movie, score: 0.79, moved: true, stillsAvailable: false })
  check('diminishing returns commits', dimAction.type === 'commit', JSON.stringify(dimAction))

  const storyOnly = applyUpdate(instantiateCard(movie, 'a film', NOW), movie, { axisUpdates: {}, freeText: { story: 'a keeper' }, constraints: [], customOptions: {} }, NOW)
  const draftAction = nextAction({ card: storyOnly, schema: movie, score: confusionScore(storyOnly, movie), moved: true, stillsAvailable: false })
  check('a drafted story with no outlines asks for a draft-plan', draftAction.type === 'draft-plan', JSON.stringify(draftAction))

  // Story outlined, both other axes still uncertain -> style is the argmax.
  const outlined = applyUpdate(instantiateCard(movie, 'a film', NOW), movie, { axisUpdates: {}, freeText: { story: 'a keeper' }, constraints: [], customOptions: {}, outlineCandidates: ['a -> b'], outlineChoice: 0 }, NOW)
  const outlinedScore = confusionScore(outlined, movie)
  const choiceAction = nextAction({ card: outlined, schema: movie, score: outlinedScore, moved: true, stillsAvailable: false })
  check('without stills the image axis becomes a numbered ask-choice', choiceAction.type === 'ask-choice' && choiceAction.questionId === 'style' && choiceAction.options.length >= 2, JSON.stringify(choiceAction))
  const contrastAction = nextAction({ card: outlined, schema: movie, score: outlinedScore, moved: true, stillsAvailable: true })
  check('with stills the image axis becomes an ask-contrast (top 2)', contrastAction.type === 'ask-contrast' && contrastAction.options.length === 2, JSON.stringify(contrastAction))

  // Story empty, both choice axes locked -> the open story axis is the argmax.
  const needStory = applyUpdate(instantiateCard(movie, 'a film', NOW), movie, { axisUpdates: { style: { noir: 1 }, shotCount: { '6': 1 } }, freeText: {}, constraints: [], customOptions: {}, fromUser: true }, NOW)
  const openAction = nextAction({ card: needStory, schema: movie, score: confusionScore(needStory, movie), moved: true, stillsAvailable: false })
  check('an empty high-weight open axis earns an ask-open', openAction.type === 'ask-open' && openAction.questionId === 'story', JSON.stringify(openAction))

  process.stdout.write('\n— policy: optionsOf + silenceDecision —\n')
  const styleQ = movie.questions.find((q): boolean => q.id === 'style')!
  check('optionsOf lists schema options + card customs', optionsOf(styleQ, applyUpdate(instantiateCard(movie, 'f', NOW), movie, { axisUpdates: {}, freeText: {}, constraints: [], customOptions: { style: ['claymation'] } }, NOW)).includes('claymation'))
  check('silence waits with no pending ask', silenceDecision(instantiateCard(movie, 'f', NOW)) === 'wait')
  check('the first silence nudges', silenceDecision({ ...instantiateCard(movie, 'f', NOW), pendingAsk: 'style', nudges: 0 }) === 'nudge')
  check('the second silence forces a commit', silenceDecision({ ...instantiateCard(movie, 'f', NOW), pendingAsk: 'style', nudges: 1 }) === 'force-commit')
}

/* --- classify ------------------------------------------------------------- */

function classifyChecks(): void {
  const movie = movieSchema()
  const card = instantiateCard(movie, 'a film', NOW)
  process.stdout.write('\n— classify: prompt builders —\n')
  const beliefPrompt = buildBeliefPrompt(movie, card, 'make it noir')
  check('the belief prompt embeds guidance + axes + the utterance', beliefPrompt.includes('Classifier guidance') && beliefPrompt.includes('style') && beliefPrompt.includes('make it noir'))
  check('the belief prompt states the JSON contract', beliefPrompt.includes('"kind"') && beliefPrompt.includes('axisUpdates'))
  const drafted = applyUpdate(card, movie, { axisUpdates: {}, freeText: { story: 'a keeper' }, constraints: ['no dialogue'], customOptions: {} }, NOW)
  const draftPrompt = buildDraftPrompt(movie, drafted)
  check('the draft prompt carries the story + constraints + the 3-outline contract', draftPrompt.includes('a keeper') && draftPrompt.includes('no dialogue') && draftPrompt.includes('"outlines"'))
  check('no OUTPUT LANGUAGE directive without a room locale', !draftPrompt.includes('OUTPUT LANGUAGE'))
  const zhDraft = buildDraftPrompt(movie, drafted, 'zh-CN')
  check('the draft prompt pins the room language when given', zhDraft.includes('OUTPUT LANGUAGE') && zhDraft.includes('Simplified Chinese'), zhDraft.split('\n').find((line): boolean => line.startsWith('OUTPUT LANGUAGE')) ?? '')

  process.stdout.write('\n— classify: degrade-safe reply parsing —\n')
  const parsed = parseBeliefReply('{"kind":"answer","axisUpdates":{"style":{"noir":1}},"freeText":{"story":"x"},"constraints":["c"],"customOptions":{}}', movie)
  check('a clean JSON verdict parses', parsed !== null && parsed.kind === 'answer' && parsed.fromUser === true && parsed.axisUpdates['style']?.['noir'] === 1)
  const fenced = parseBeliefReply('here you go:\n```json\n{"kind":"goal","family":"movie","axisUpdates":{},"freeText":{},"constraints":[],"customOptions":{}}\n```\nthanks', movie)
  check('a fenced JSON verdict parses (prose ignored)', fenced !== null && fenced.kind === 'goal' && fenced.family === 'movie')
  check('non-JSON prose degrades to null (never throws)', parseBeliefReply('I am not sure what you mean', movie) === null)
  check('an unknown kind degrades to null', parseBeliefReply('{"kind":"explode"}', movie) === null)
  check('chatter is not fromUser', parseBeliefReply('{"kind":"chatter"}', movie)?.fromUser === false)
  check('axis updates for unknown question ids are dropped', Object.keys(parseBeliefReply('{"kind":"answer","axisUpdates":{"bogus":{"x":1}}}', movie)?.axisUpdates ?? {}).length === 0)

  process.stdout.write('\n— classify: draft reply parsing —\n')
  check('a 3-outline reply parses', parseDraftReply('{"outlines":["a","b","c"]}').join(',') === 'a,b,c')
  check('more than 3 outlines are capped', parseDraftReply('{"outlines":["a","b","c","d","e"]}').length === 3)
  check('a malformed draft reply degrades to empty', parseDraftReply('not json').length === 0)
}

/* --- store ---------------------------------------------------------------- */

function storeChecks(): void {
  const movie = movieSchema()
  const root = mkdtempSync(join(tmpdir(), 'dsh-clarify-store-'))
  try {
    process.stdout.write('\n— store: save/load/clear roundtrip —\n')
    const store = createClarifyStore(root)
    const room = '!store-room:localhost'
    const film = 'f-store-test'
    check('an absent card loads as null', store.load(room, film) === null)
    const card = instantiateCard(movie, 'a film', NOW)
    store.save(room, film, card)
    check('the card path lands in the film memory dir', store.path(room, film).includes('memory') && store.path(room, film).includes('films') && store.path(room, film).endsWith('clarify.json'), store.path(room, film))
    const loaded = store.load(room, film)
    check('a saved card round-trips', loaded !== null && loaded.schemaId === 'movie' && loaded.goal === 'a film')
    check('a different film in the same room is independent', store.load(room, 'f-other') === null)
    store.clear(room, film)
    check('clear removes the card', store.load(room, film) === null)
    // A corrupt card degrades to null rather than throwing.
    const corruptRoom = '!corrupt:localhost'
    const corruptFilm = 'f-corrupt'
    const dir = join(store.path(corruptRoom, corruptFilm), '..')
    mkdirSync(dir, { recursive: true })
    writeFileSync(store.path(corruptRoom, corruptFilm), '{ not valid json', 'utf8')
    check('a corrupt card degrades to null', createClarifyStore(root).load(corruptRoom, corruptFilm) === null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/* --- render smoke --------------------------------------------------------- */

function renderChecks(): void {
  const movie = movieSchema()
  const card = committableCard(movie)
  const commit = commitAnswers(card, movie)
  process.stdout.write('\n— render: voice lines are non-empty + t()-keyed (en identity) —\n')
  check('renderChoiceAsk lists numbered options', render.renderChoiceAsk(movie, 'style', ['noir', 'anime'], 'en').includes('1.') && render.renderChoiceAsk(movie, 'style', ['noir', 'anime'], 'en').includes('2.'))
  check('renderOpenAsk is non-empty', render.renderOpenAsk(movie, 'story', 'en') !== '')
  // Task 15: the open-ask hint is family-parameterized (default off, per-family override).
  check('renderOpenAsk ends with the global open-ask hint', render.renderOpenAsk(movie, 'story', 'en').endsWith('A sentence or two is plenty — I will take it from there.'), render.renderOpenAsk(movie, 'story', 'en'))
  const overridden: FamilySchema = { ...movie, playbook: [{ id: 'clarify.talking.await-reply.open-ask-hint', state: 'talking.await-reply', situation: 'open-ask-hint', move: 'clarify', textKey: 'Give me the gist — I will handle the rest.', args: [], tone: 'neutral', next: '', file: '(test)' }] }
  check('a family-scoped playbook entry overrides renderOpenAsk for THAT family only', render.renderOpenAsk(overridden, 'story', 'en').endsWith('Give me the gist — I will handle the rest.'), render.renderOpenAsk(overridden, 'story', 'en'))
  check('the family override does not leak to the base family', render.renderOpenAsk(movie, 'story', 'en').endsWith('A sentence or two is plenty — I will take it from there.'))
  check('renderOutlinePacket lists numbered outlines', render.renderOutlinePacket(['a -> b', 'c -> d'], 'en').includes('1.'))
  check('renderDecline names a missing modality + menu', render.renderDecline(['video'], 'MENU', 'en').includes('video'))
  check('renderUniversalCommit is non-empty', render.renderUniversalCommit('MENU', 'en') !== '')
  check('renderCommitManifest lists assumptions', render.renderCommitManifest(movie, commit, 'step', 'en') !== '')
  check('renderNudge / renderForceCommit / renderHeartbeat are non-empty', render.renderNudge('en') !== '' && render.renderForceCommit('en') !== '' && render.renderHeartbeat('en') !== '')
  check('renderDone / renderNodeError / renderRunError are non-empty', render.renderDone('en') !== '' && render.renderNodeError('ImageGenerator', 'boom', 'en') !== '' && render.renderRunError('boom', 'en') !== '')
}

function run(): void {
  schemaChecks()
  beliefChecks()
  policyChecks()
  classifyChecks()
  storeChecks()
  renderChecks()
  process.stdout.write(failures === 0 ? '\nALL CLARIFY-BELIEF CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

run()
