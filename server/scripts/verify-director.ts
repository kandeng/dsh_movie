/**
 * Conversational-director verifier (slice 2): OFFLINE and key-free.
 *
 * Proves the two new pure/deterministic seams the director is built on, without
 * a live gateway, Synapse, subagents, or a Bailian key:
 *
 *  - the file-backed per-room SESSION MEMORY store (`workspace-memory.ts`):
 *    append/readWindow/countEntries, state merge, summary, conclusions, the
 *    artifact manifest, open-question lifecycle, the Phase-9 dialogue state
 *    (write -> re-read -> restart-resume) and its DIALOGUE section in `assemble`,
 *    on-disk persistence across a fresh store instance, and the bounded
 *    priority-ordered `assemble` blob;
 *  - the 4-way ROUTER reply parser (`parseDirectorRouterReply`): every action,
 *    code fences + surrounding prose, and every malformed / missing-payload
 *    case degrading to `silent`;
 *  - the router PROMPT builder embeds the memory context + message;
 *  - the Phase-9 CONSUMER CLASSIFIER (`parseConsumerClassifierReply` +
 *    `buildConsumerClassifierPrompt`): the six turn kinds, slot-value
 *    extraction, fence/prose tolerance, degrade-to-`chatter`, and the
 *    dialogue/gate/checkpoint state + template slot schema in the prompt;
 *  - the `MOVIE_AI_VOICE` master switch (`aiVoiceEnabled`) defaults OFF.
 *
 * Run from the `server/` directory:
 *   npx tsx scripts/verify-director.ts
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceMemory, type DialogueState, type PlanRecord } from '../plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts'
import {
  buildConsumerClassifierPrompt,
  buildDirectorRouterPrompt,
  parseConsumerClassifierReply,
  parseDirectorRouterReply,
  type DirectorDecision,
} from '../plugins/dsh-movie-gateway/src/movie-executor/llm-text.ts'
import type { ClassifyContext } from '../plugins/dsh-movie-gateway/src/movie-executor/conversation-controller.ts'
import { validatePlannerOutput, validatePlanRunPrecondition } from '../plugins/dsh-movie-gateway/src/canvas-agent.ts'
import { parseClearCommand } from '../plugins/dsh-movie-gateway/src/movie-executor/chat-clear.ts'
import { buildHelpText, parseHelpCommand } from '../plugins/dsh-movie-gateway/src/movie-executor/chat-help.ts'
import { parseStatusCommand } from '../plugins/dsh-movie-gateway/src/movie-executor/chat-status.ts'
import { PlanExecutor, residualGraph, workflowStages } from '../plugins/dsh-movie-gateway/src/movie-executor/plan-executor.ts'
import { TEMPLATES } from '../plugins/dsh-movie-gateway/src/movie-executor/template.ts'
import type { RoomNotifier } from '../plugins/dsh-movie-gateway/src/movie-executor/room-notifier.ts'
import { createWorkspaceStore, type WorkspaceStore } from '../plugins/dsh-movie-gateway/src/workspace-store.ts'
import { aiVoiceEnabled } from '../plugins/dsh-movie-gateway/src/index.ts'
import type { CacheCard, PromptGraph, WorkflowGraph } from '@dsh-movie/protocol'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** The `action` tag of a decision, for concise assertions. */
function actionOf(decision: DirectorDecision): string {
  return decision.action
}

/** Build a full {@link ClassifyContext} from a partial dialogue + overrides. */
function classifyCtx(dialogue: Partial<DialogueState> = {}, extra: Partial<Omit<ClassifyContext, 'dialogue'>> = {}): ClassifyContext {
  const full: DialogueState = {
    phase: 'idle',
    templateId: '',
    slotValuation: {},
    missingSlots: [],
    openQuestion: '',
    openQuestionSlot: '',
    pendingCheckpoint: '',
    lastProgressAt: 0,
    lastNudgeAt: 0,
    updatedAt: 0,
    ...dialogue,
  }
  return {
    dialogue: full,
    templateId: extra.templateId ?? full.templateId,
    memoryContext: extra.memoryContext ?? '',
    gateActive: extra.gateActive ?? false,
    awaitingReview: extra.awaitingReview ?? false,
    ...(extra.locale === undefined ? {} : { locale: extra.locale }),
  }
}

function main(): void {
  void run()
}

/** Build a valid plan record for persistence/gate assertions. */
function makeRecord(partial: Partial<PlanRecord>): PlanRecord {
  const now = Date.now()
  return {
    rev: 1,
    goal: 'a test plan',
    author: '@host:localhost',
    steps: [],
    mode: null,
    gateState: null,
    gateExpiresAt: 0,
    stepIndex: 0,
    state: 'active',
    createdAt: now,
    updatedAt: now,
    ...partial,
  }
}

async function run(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-director-verify-'))
  // A throwaway "server root" with NO .env, so directorEnabled reads only the
  // live process.env we manipulate below.
  const envRoot = mkdtempSync(join(tmpdir(), 'dsh-director-env-'))
  const room = '!verify-director:localhost'
  const film = 'f-verify-film'

  try {
    process.stdout.write('— session memory: write-ahead log —\n')
    const memory = createWorkspaceMemory(root)
    check('a fresh room has no log entries', memory.countEntries(room) === 0, `count ${memory.countEntries(room)}`)
    check('readWindow on an empty log is []', memory.readWindow(room, 5).length === 0)
    memory.append(room, { kind: 'inbound', text: 'make me a 3-shot drama', by: '@alice:localhost' })
    memory.append(room, { kind: 'outbound', text: 'on it — building now', by: 'bot' })
    memory.append(room, { kind: 'exec', text: 'storyboard produced', tag: 'execution_success' })
    check('append stamps an `at` on each entry', memory.append(room, { kind: 'inbound', text: 'thanks', by: '@alice:localhost' }).at > 0)
    check('countEntries reflects all appends', memory.countEntries(room) === 4, `count ${memory.countEntries(room)}`)
    const window = memory.readWindow(room, 2)
    check('readWindow returns the last N oldest-first', window.length === 2 && window[0]?.text === 'storyboard produced' && window[1]?.text === 'thanks', window.map((e): string => e.text).join('|'))
    check('readWindow larger than the log returns everything', memory.readWindow(room, 99).length === 4)

    process.stdout.write('\n— session memory: project state —\n')
    const zero = memory.getState(room)
    check('a fresh state is zeroed', zero.story === '' && zero.style === '' && zero.shotCount === 0 && zero.graphRev === 0 && zero.stagesDone.length === 0 && zero.entities.length === 0, JSON.stringify(zero))
    memory.putState(room, { story: 'a lonely lighthouse keeper', style: 'noir', shotCount: 3 })
    const merged = memory.putState(room, { graphRev: 7, stagesDone: ['script'] })
    check('putState MERGES (keeps prior fields)', merged.story === 'a lonely lighthouse keeper' && merged.style === 'noir' && merged.shotCount === 3, JSON.stringify(merged))
    check('putState applies the new fields', merged.graphRev === 7 && merged.stagesDone.join(',') === 'script', JSON.stringify(merged))

    process.stdout.write('\n— session memory: summary + conclusions —\n')
    check('a fresh summary is empty', memory.getSummary(room).text === '' && memory.getSummary(room).upto === 0)
    memory.putSummary(room, 'user wants a 3-shot noir about a lighthouse keeper', 4)
    const summary = memory.getSummary(room)
    check('putSummary round-trips text + upto', summary.text.startsWith('user wants') && summary.upto === 4, JSON.stringify(summary))
    check('a fresh conclusion list is empty', memory.getConclusions(room).length === 0)
    memory.appendConclusion(room, 'script stage done at rev 7')
    memory.appendConclusion(room, '  storyboard references 3 shots  ')
    memory.appendConclusion(room, '   ')
    const conclusions = memory.getConclusions(room)
    check('appendConclusion stores trimmed conclusions oldest-first, skipping blanks', conclusions.length === 2 && conclusions[0] === 'script stage done at rev 7' && conclusions[1] === 'storyboard references 3 shots', JSON.stringify(conclusions))

    process.stdout.write('\n— session memory: artifact manifest —\n')
    check('a fresh artifact manifest is empty', memory.getArtifacts(room, film).length === 0)
    const indexed = memory.indexArtifact(room, film, { stage: 'Storyboard', intent: 'build a 3-shot drama', rev: 7, ref: 'artifacts/storyboard-001.png' })
    check('indexArtifact stamps `at` and echoes the ref', indexed.at > 0 && indexed.ref === 'artifacts/storyboard-001.png' && indexed.rev === 7, JSON.stringify(indexed))
    memory.indexArtifact(room, film, { stage: 'VideoGenerator', intent: 'render shot 1', rev: 8, ref: 'artifacts/shot-001.mp4' })
    const artifacts = memory.getArtifacts(room, film)
    check('getArtifacts returns the manifest oldest-first', artifacts.length === 2 && artifacts[1]?.ref === 'artifacts/shot-001.mp4', artifacts.map((a): string => a.ref).join('|'))
    check('artifacts are isolated per film', memory.getArtifacts(room, 'f-other-film').length === 0)

    process.stdout.write('\n— session memory: open-question lifecycle —\n')
    check('a fresh room has no open questions', memory.getOpenQuestions(room).length === 0)
    const q1 = memory.openQuestion(room, 'how many shots do you want?')
    const q2 = memory.openQuestion(room, 'should the keeper have a name?')
    check('openQuestion returns a stable id', q1.id !== '' && q1.id !== q2.id, `${q1.id} / ${q2.id}`)
    check('both questions are open', memory.getOpenQuestions(room).length === 2)
    memory.resolveQuestion(room, q1.id)
    const remaining = memory.getOpenQuestions(room)
    check('resolveQuestion drops only the answered one', remaining.length === 1 && remaining[0]?.id === q2.id, remaining.map((q): string => q.question).join('|'))
    memory.resolveQuestion(room, 'not-a-real-id')
    check('resolveQuestion on an unknown id is a no-op', memory.getOpenQuestions(room).length === 1)

    process.stdout.write('\n— session memory: assemble (bounded, priority-ordered) —\n')
    const blob = memory.assemble(room, 4000, film)
    check('assemble leads with PROJECT STATE', blob.startsWith('PROJECT STATE'), blob.slice(0, 40))
    check('assemble carries the story + style', blob.includes('a lonely lighthouse keeper') && blob.includes('noir'))
    check('assemble carries the summary', blob.includes('SUMMARY') && blob.includes('lighthouse keeper'))
    check('assemble carries conclusions', blob.includes('CONCLUSIONS') && blob.includes('script stage done at rev 7'))
    check('assemble carries artifact refs', blob.includes('ARTIFACTS') && blob.includes('artifacts/storyboard-001.png'))
    check('a room-level assemble (no film) omits film-scoped artifacts', !memory.assemble(room, 4000).includes('ARTIFACTS'))
    check('assemble carries the open question', blob.includes('OPEN QUESTIONS') && blob.includes('should the keeper have a name?'))
    check('assemble carries the recent window', blob.includes('RECENT MESSAGES') && blob.includes('make me a 3-shot drama'))
    const tight = memory.assemble(room, 60)
    check('assemble respects a tight budget', tight.length <= 61, `len ${tight.length}`)
    check('a tight budget still keeps the head', tight.startsWith('PROJECT STATE'), tight.slice(0, 20))
    check('assemble of an empty room is just the zeroed head', createWorkspaceMemory(root).assemble('!brand-new:localhost', 4000).startsWith('PROJECT STATE'))

    process.stdout.write('\n— session memory: on-disk persistence —\n')
    // A SECOND store instance over the SAME root must re-read everything.
    const reread = createWorkspaceMemory(root)
    check('log persists across store instances', reread.countEntries(room) === 4, `count ${reread.countEntries(room)}`)
    check('state persists across store instances', reread.getState(room).story === 'a lonely lighthouse keeper')
    check('summary persists across store instances', reread.getSummary(room).upto === 4)
    check('conclusions persist across store instances', reread.getConclusions(room).length === 2)
    check('artifacts persist across store instances', reread.getArtifacts(room, film).length === 2)
    check('open questions persist across store instances', reread.getOpenQuestions(room).length === 1)
    // Rooms are isolated by sanitizeRoom: a different room id sees nothing.
    check('rooms are isolated', reread.countEntries('!other-room:localhost') === 0 && reread.getState('!other-room:localhost').story === '')

    process.stdout.write('\n— session memory: dialogue state (Phase 9) —\n')
    const freshDialogue = memory.readDialogue(room)
    check('a fresh dialogue is idle + zeroed', freshDialogue.phase === 'idle' && freshDialogue.templateId === '' && freshDialogue.missingSlots.length === 0 && Object.keys(freshDialogue.slotValuation).length === 0 && freshDialogue.lastProgressAt === 0 && freshDialogue.updatedAt === 0, JSON.stringify(freshDialogue))
    const dialogue: DialogueState = {
      phase: 'capturing',
      templateId: 'short-drama',
      slotValuation: { story: 'a dragon', style: 'noir' },
      missingSlots: ['story'],
      openQuestion: 'what should the story be about?',
      openQuestionSlot: 'story',
      pendingCheckpoint: '',
      lastProgressAt: 111,
      lastNudgeAt: 222,
      updatedAt: 333,
    }
    memory.writeDialogue(room, dialogue)
    check('writeDialogue -> readDialogue round-trips verbatim', JSON.stringify(memory.readDialogue(room)) === JSON.stringify(dialogue), JSON.stringify(memory.readDialogue(room)))
    // Restart-resume: a fresh store instance over the SAME root re-reads it.
    const resumed = createWorkspaceMemory(root).readDialogue(room)
    check('dialogue resumes across a restart (phase/template/slots preserved)', resumed.phase === 'capturing' && resumed.templateId === 'short-drama' && resumed.slotValuation['story'] === 'a dragon' && resumed.missingSlots.join(',') === 'story' && resumed.updatedAt === 333, JSON.stringify(resumed))
    const dialogueBlob = memory.assemble(room, 4000)
    const dialogueAt = dialogueBlob.indexOf('DIALOGUE')
    check('assemble renders the DIALOGUE section when a phase is active', dialogueAt >= 0 && dialogueBlob.includes('phase: capturing') && dialogueBlob.includes('template: short-drama') && dialogueBlob.includes('missing: story'), dialogueAt >= 0 ? dialogueBlob.slice(dialogueAt, dialogueAt + 90) : 'absent')
    check('the DIALOGUE section sits right after PROJECT STATE', dialogueBlob.startsWith('PROJECT STATE') && dialogueAt < dialogueBlob.indexOf('RECENT MESSAGES'), `dialogue@${dialogueAt}`)
    memory.clearDialogue(room)
    check('clearDialogue resets to the idle default', memory.readDialogue(room).phase === 'idle' && memory.readDialogue(room).templateId === '' && memory.readDialogue(room).updatedAt === 0)
    check('assemble omits the DIALOGUE section while idle', memory.assemble(room, 4000).includes('DIALOGUE') === false)
    check('dialogue is isolated per room', reread.readDialogue('!other-room:localhost').phase === 'idle')

    process.stdout.write('\n— router reply parser: the four actions —\n')
    const silent = parseDirectorRouterReply('{"action":"silent"}')
    check('parses a silent decision', actionOf(silent) === 'silent', JSON.stringify(silent))
    const answer = parseDirectorRouterReply('{"action":"answer","reply":"The keeper is alone by choice."}')
    check('parses an answer decision + reply', answer.action === 'answer' && answer.reply === 'The keeper is alone by choice.', JSON.stringify(answer))
    const ask = parseDirectorRouterReply('{"action":"ask","question":"How many shots do you want?"}')
    check('parses an ask decision + question', ask.action === 'ask' && ask.question === 'How many shots do you want?', JSON.stringify(ask))
    const act = parseDirectorRouterReply('{"action":"act","intent":"build a 3-shot noir drama"}')
    check('parses an act decision + intent', act.action === 'act' && act.intent === 'build a 3-shot noir drama', JSON.stringify(act))

    process.stdout.write('\n— router reply parser: tolerance —\n')
    const fenced = parseDirectorRouterReply('```json\n{"action":"act","intent":"render shot 1"}\n```')
    check('tolerates ```json fences', fenced.action === 'act' && fenced.intent === 'render shot 1', JSON.stringify(fenced))
    const bare = parseDirectorRouterReply('```\n{"action":"silent"}\n```')
    check('tolerates bare ``` fences', actionOf(bare) === 'silent', JSON.stringify(bare))
    const prose = parseDirectorRouterReply('Sure! Here you go: {"action":"answer","reply":"hi there"} hope that helps')
    check('tolerates surrounding prose', prose.action === 'answer' && prose.reply === 'hi there', JSON.stringify(prose))
    const trimmed = parseDirectorRouterReply('{"action":"answer","reply":"  padded  "}')
    check('trims payload text', trimmed.action === 'answer' && trimmed.reply === 'padded', JSON.stringify(trimmed))

    process.stdout.write('\n— router reply parser: degrade to silent —\n')
    check('empty reply → silent', actionOf(parseDirectorRouterReply('')) === 'silent')
    check('non-JSON reply → silent', actionOf(parseDirectorRouterReply('I think we should build a drama!')) === 'silent')
    check('unknown action → silent', actionOf(parseDirectorRouterReply('{"action":"explode"}')) === 'silent')
    check('act without intent → silent', actionOf(parseDirectorRouterReply('{"action":"act"}')) === 'silent')
    check('act with blank intent → silent', actionOf(parseDirectorRouterReply('{"action":"act","intent":"   "}')) === 'silent')
    check('answer without reply → silent', actionOf(parseDirectorRouterReply('{"action":"answer"}')) === 'silent')
    check('answer with blank reply → silent', actionOf(parseDirectorRouterReply('{"action":"answer","reply":""}')) === 'silent')
    check('ask without question → silent', actionOf(parseDirectorRouterReply('{"action":"ask"}')) === 'silent')
    check('a JSON array → silent', actionOf(parseDirectorRouterReply('[{"action":"silent"}]')) === 'silent')
    check('truncated JSON → silent', actionOf(parseDirectorRouterReply('{"action":"answer","reply":"oops')) === 'silent')

    process.stdout.write('\n— router prompt builder —\n')
    const prompt = buildDirectorRouterPrompt('make it noir', 'PROJECT STATE\nstory: a lighthouse keeper')
    check('prompt names all four actions', prompt.includes('"silent"') && prompt.includes('"answer"') && prompt.includes('"ask"') && prompt.includes('"act"'))
    check('prompt embeds the memory context', prompt.includes('MEMORY CONTEXT:') && prompt.includes('a lighthouse keeper'))
    check('prompt embeds the message', prompt.includes('MESSAGE:') && prompt.includes('make it noir'))
    check('prompt demands a single JSON object', prompt.includes('EXACTLY one JSON object'))
    check('an empty memory context renders (none)', buildDirectorRouterPrompt('hi', '   ').includes('(none)'))

    process.stdout.write('\n— consumer classifier parser: the six kinds (Phase 9) —\n')
    const cChatter = parseConsumerClassifierReply('{"kind":"chatter"}')
    check('parses chatter', cChatter.kind === 'chatter', JSON.stringify(cChatter))
    const cQuestion = parseConsumerClassifierReply('{"kind":"question","reply":"I can make short movies."}')
    check('parses question + reply', cQuestion.kind === 'question' && cQuestion.reply === 'I can make short movies.', JSON.stringify(cQuestion))
    const cIntent = parseConsumerClassifierReply('{"kind":"intent","intent":"make a birthday card","slotValues":{"theme":"my mom","style":"watercolor"}}')
    check('parses intent + intent + slotValues', cIntent.kind === 'intent' && cIntent.intent === 'make a birthday card' && cIntent.slotValues?.['theme'] === 'my mom' && cIntent.slotValues?.['style'] === 'watercolor', JSON.stringify(cIntent))
    const cAnswer = parseConsumerClassifierReply('{"kind":"answer","slotValues":{"story":"a lonely dragon"}}')
    check('parses answer + slotValues', cAnswer.kind === 'answer' && cAnswer.slotValues?.['story'] === 'a lonely dragon', JSON.stringify(cAnswer))
    check('parses approve', parseConsumerClassifierReply('{"kind":"approve"}').kind === 'approve')
    check('parses reject', parseConsumerClassifierReply('{"kind":"reject"}').kind === 'reject')

    process.stdout.write('\n— consumer classifier parser: tolerance —\n')
    const cFenced = parseConsumerClassifierReply('```json\n{"kind":"intent","intent":"make a slideshow"}\n```')
    check('tolerates ```json fences', cFenced.kind === 'intent' && cFenced.intent === 'make a slideshow', JSON.stringify(cFenced))
    const cProse = parseConsumerClassifierReply('Sure: {"kind":"question","reply":"hi"} hope that helps')
    check('tolerates surrounding prose', cProse.kind === 'question' && cProse.reply === 'hi', JSON.stringify(cProse))
    const cTrim = parseConsumerClassifierReply('{"kind":"question","reply":"  padded  "}')
    check('trims payload text', cTrim.kind === 'question' && cTrim.reply === 'padded', JSON.stringify(cTrim))

    process.stdout.write('\n— consumer classifier parser: degrade to chatter —\n')
    check('empty reply → chatter', parseConsumerClassifierReply('').kind === 'chatter')
    check('non-JSON reply → chatter', parseConsumerClassifierReply('lets make a movie!').kind === 'chatter')
    check('unknown kind → chatter', parseConsumerClassifierReply('{"kind":"explode"}').kind === 'chatter')
    check('question without reply → chatter', parseConsumerClassifierReply('{"kind":"question"}').kind === 'chatter')
    check('question with blank reply → chatter', parseConsumerClassifierReply('{"kind":"question","reply":"  "}').kind === 'chatter')
    check('intent without intent → chatter', parseConsumerClassifierReply('{"kind":"intent"}').kind === 'chatter')
    check('intent with blank intent → chatter', parseConsumerClassifierReply('{"kind":"intent","intent":""}').kind === 'chatter')
    check('a JSON array → chatter', parseConsumerClassifierReply('[{"kind":"chatter"}]').kind === 'chatter')
    check('truncated JSON → chatter', parseConsumerClassifierReply('{"kind":"answer","slotValues":{"story":"oops').kind === 'chatter')
    const cSlotsNonObject = parseConsumerClassifierReply('{"kind":"answer","slotValues":"nope"}')
    check('a non-object slotValues is dropped', cSlotsNonObject.kind === 'answer' && cSlotsNonObject.slotValues === undefined, JSON.stringify(cSlotsNonObject))
    const cSlotsEmpty = parseConsumerClassifierReply('{"kind":"answer","slotValues":{}}')
    check('an empty slotValues is dropped', cSlotsEmpty.kind === 'answer' && cSlotsEmpty.slotValues === undefined, JSON.stringify(cSlotsEmpty))
    const cSlotsArray = parseConsumerClassifierReply('{"kind":"intent","intent":"x","slotValues":[1,2]}')
    check('an array slotValues is dropped', cSlotsArray.kind === 'intent' && cSlotsArray.slotValues === undefined, JSON.stringify(cSlotsArray))

    process.stdout.write('\n— consumer classifier prompt builder —\n')
    const cPrompt = buildConsumerClassifierPrompt('make me a birthday card for mom', classifyCtx({}, { memoryContext: 'PROJECT STATE\nstyle: warm' }))
    check('classifier prompt names all six kinds', cPrompt.includes('"chatter"') && cPrompt.includes('"question"') && cPrompt.includes('"intent"') && cPrompt.includes('"answer"') && cPrompt.includes('"approve"') && cPrompt.includes('"reject"'))
    check('classifier prompt embeds the memory context', cPrompt.includes('MEMORY CONTEXT:') && cPrompt.includes('style: warm'))
    check('classifier prompt embeds the message', cPrompt.includes('MESSAGE:') && cPrompt.includes('make me a birthday card for mom'))
    check('classifier prompt demands a single JSON object', cPrompt.includes('EXACTLY one JSON object'))
    check('an empty memory context renders (none)', buildConsumerClassifierPrompt('hi', classifyCtx()).includes('(none)'))
    const slotPrompt = buildConsumerClassifierPrompt('watercolor please', classifyCtx({ phase: 'capturing' }, { templateId: 'birthday-greeting' }))
    check('a selected template lists its slot names', slotPrompt.includes('TEMPLATE SLOTS') && slotPrompt.includes('"message"') && slotPrompt.includes('"theme"') && slotPrompt.includes('"style"'), slotPrompt.slice(slotPrompt.indexOf('TEMPLATE SLOTS'), slotPrompt.indexOf('TEMPLATE SLOTS') + 120))
    check('a choice slot lists its options', slotPrompt.includes('warm | watercolor | cartoon | elegant'))
    check('no template lists no slots', !buildConsumerClassifierPrompt('hi', classifyCtx()).includes('TEMPLATE SLOTS'))
    const gatePromptC = buildConsumerClassifierPrompt('yes go ahead', classifyCtx({ phase: 'review', pendingCheckpoint: 'card' }, { templateId: 'birthday-greeting', gateActive: true, awaitingReview: true }))
    check('a gate-active prompt flags the pending gate', gatePromptC.includes('plan gate is PENDING'))
    check('an awaiting review prompt flags the checkpoint', gatePromptC.includes('checkpoint review is PENDING') && gatePromptC.includes('"card"'))
    const openPrompt = buildConsumerClassifierPrompt('a lonely dragon', classifyCtx({ phase: 'capturing', openQuestion: 'What is your story about?', openQuestionSlot: 'story' }, { templateId: 'short-drama' }))
    check('an open question is surfaced with its slot', openPrompt.includes('What is your story about?') && openPrompt.includes('"story" value'))
    const localizedPrompt = buildConsumerClassifierPrompt('hello there', classifyCtx({}, { locale: 'zh-TW' }))
    check('a room locale injects the OUTPUT LANGUAGE directive', localizedPrompt.includes('OUTPUT LANGUAGE: write the "reply" in Traditional Chinese'))
    check('the directive overrides the message language', localizedPrompt.includes('regardless of the language the message itself is written in'))
    check('the directive keeps English jargon allowed', localizedPrompt.includes('keep the term in English'))
    check('no locale keeps the historical user-language rule', cPrompt.includes('in the user language') && !cPrompt.includes('OUTPUT LANGUAGE'))

    process.stdout.write('\n— MOVIE_AI_VOICE master switch —\n')
    const saved = process.env['MOVIE_AI_VOICE']
    try {
      delete process.env['MOVIE_AI_VOICE']
      check('the AI voice is OFF by default', aiVoiceEnabled(envRoot) === false)
      process.env['MOVIE_AI_VOICE'] = '1'
      check('MOVIE_AI_VOICE=1 arms it', aiVoiceEnabled(envRoot) === true)
      process.env['MOVIE_AI_VOICE'] = 'on'
      check('MOVIE_AI_VOICE=on arms it', aiVoiceEnabled(envRoot) === true)
      process.env['MOVIE_AI_VOICE'] = '0'
      check('MOVIE_AI_VOICE=0 keeps it off', aiVoiceEnabled(envRoot) === false)
      process.env['MOVIE_AI_VOICE'] = 'off'
      check('MOVIE_AI_VOICE=off keeps it off', aiVoiceEnabled(envRoot) === false)
    } finally {
      if (saved === undefined) delete process.env['MOVIE_AI_VOICE']
      else process.env['MOVIE_AI_VOICE'] = saved
    }

    process.stdout.write('\n— router reply parser: gate approve/veto —\n')
    const approve = parseDirectorRouterReply('{"action":"approve","choice":"step"}')
    check('parses approve + choice', approve.action === 'approve' && approve.choice === 'step', JSON.stringify(approve))
    const approveAuto = parseDirectorRouterReply('{"action":"approve","choice":"auto"}')
    check('parses approve auto', approveAuto.action === 'approve' && approveAuto.choice === 'auto', JSON.stringify(approveAuto))
    const restAuto = parseDirectorRouterReply('{"action":"approve","restAuto":true}')
    check('parses approve restAuto', restAuto.action === 'approve' && restAuto.restAuto === true, JSON.stringify(restAuto))
    const veto = parseDirectorRouterReply('{"action":"veto"}')
    check('parses veto', veto.action === 'veto', JSON.stringify(veto))
    const badChoice = parseDirectorRouterReply('{"action":"approve","choice":"nope"}')
    check('an invalid choice is dropped', badChoice.action === 'approve' && badChoice.choice === undefined, JSON.stringify(badChoice))
    const gatePrompt = buildDirectorRouterPrompt('yes do it', 'PENDING PLAN', true)
    check('a gate-active prompt names approve/veto', gatePrompt.includes('"approve"') && gatePrompt.includes('"veto"'))
    check('a non-gate prompt omits approve/veto', !buildDirectorRouterPrompt('hi', '', false).includes('"veto"'))

    process.stdout.write('\n— /clear + /clean command parser —\n')
    check('parses /clear', parseClearCommand('/clear')?.spelling === '/clear')
    check('parses /clean', parseClearCommand('/clean')?.spelling === '/clean')
    check('parses /CLEAR (case-insensitive)', parseClearCommand('  /CLEAR')?.spelling === '/clear')
    check('parses /ClEaN (mixed case)', parseClearCommand('/ClEaN')?.spelling === '/clean')
    check('trailing args are ignored', parseClearCommand('/clear everything now')?.spelling === '/clear')
    check('/clearly is not a command', parseClearCommand('/clearly wrong') === null)
    check('a mid-message /clear is not a command', parseClearCommand('please /clear this') === null)
    check('ordinary chat is not a clear command', parseClearCommand('let us clear this up') === null)
    check('an empty body is not a clear command', parseClearCommand('   ') === null)

    process.stdout.write('\n— /help command parser + catalog —\n')
    check('parses /help', parseHelpCommand('/help')?.spelling === '/help')
    check('parses /HELP (case-insensitive)', parseHelpCommand('  /HELP')?.spelling === '/help')
    check('trailing args are ignored', parseHelpCommand('/help me please')?.spelling === '/help')
    check('/helpful is not a command', parseHelpCommand('/helpful tips') === null)
    check('a mid-message /help is not a command', parseHelpCommand('can you /help me') === null)
    check('ordinary chat is not a help command', parseHelpCommand('I need help with the story') === null)
    check('an empty body is not a help command', parseHelpCommand('   ') === null)
    const helpEn = buildHelpText('en')
    check('help lists /help', helpEn.includes('/help'))
    check('help lists /clear', helpEn.includes('/clear'))
    check('help mentions the /clean alias', helpEn.includes('/clean'))
    check('help lists /status', helpEn.includes('/status'))
    check('help lists /films', helpEn.includes('/films'))
    check('help lists /stop', helpEn.includes('/stop'))
    check('help lists /resume', helpEn.includes('/resume'))
    check('help is a header + one line per command', helpEn.split('\n').length === 7, helpEn)
    check('an unknown locale falls back to English', buildHelpText('zz') === helpEn)

    process.stdout.write('\n— /status command parser —\n')
    check('parses /status', parseStatusCommand('/status')?.spelling === '/status')
    check('parses /STATUS (case-insensitive)', parseStatusCommand('  /STATUS')?.spelling === '/status')
    check('trailing args are ignored', parseStatusCommand('/status please')?.spelling === '/status')
    check('/statuses is not a command', parseStatusCommand('/statuses list') === null)
    check('a mid-message /status is not a command', parseStatusCommand('the /status line?') === null)
    check('ordinary chat is not a status command', parseStatusCommand('what is the status of the run') === null)
    check('an empty body is not a status command', parseStatusCommand('   ') === null)

    process.stdout.write('\n— workspace memory clearRoom (full forget) —\n')
    const clearRoom = '!verify-clear:localhost'
    memory.putState(clearRoom, { story: 'a storm at sea', style: 'noir', shotCount: 2 })
    memory.writePlan(clearRoom, film, makeRecord({ goal: 'a pending plan', steps: [{ kind: 'report', param: 'x', status: 'pending' }] }))
    check('state is present before clearRoom', memory.getState(clearRoom).story === 'a storm at sea')
    check('plan is present before clearRoom', memory.readPlan(clearRoom, film) !== null)
    memory.clearRoom(clearRoom)
    check('clearRoom wipes the project state', memory.getState(clearRoom).story === '')
    check('clearRoom drops the plan record', memory.readPlan(clearRoom, film) === null)
    check('clearRoom is idempotent (a second call never throws)', (() => { try { memory.clearRoom(clearRoom); return true } catch { return false } })())

    process.stdout.write('\n— /clear workspace-store purge (cache cards, artifacts, draft) —\n')
    // A real file-backed store on a throwaway dir, so we prove the three purge
    // seams `/clear` relies on actually delete the on-disk state that made the
    // storyboard keep the previous run's images.
    {
      const storeRoot = mkdtempSync(join(tmpdir(), 'dsh-verify-clear-'))
      try {
        const store: WorkspaceStore = createWorkspaceStore(storeRoot)
        const purgeRoom = '!verify-purge:localhost'
        const cacheNode = '12'
        // Seed: a Cache-node card list (the storyboard images), a generated
        // artifact (intermediate frame / final film), and an uncommitted draft.
        store.appendCacheCards(purgeRoom, cacheNode, [
          { sourceName: 'Storyboard', pieces: [{ artifact: 'artifacts/frame-1.png', sourceType: 'IMAGE' }] },
          { sourceName: 'Storyboard', pieces: [{ artifact: 'artifacts/frame-2.png', sourceType: 'IMAGE' }] },
        ])
        store.writeArtifact(purgeRoom, 'artifacts/frame-1.png', new TextEncoder().encode('png-bytes'))
        store.writeArtifact(purgeRoom, 'artifacts/final-film.mp4', new TextEncoder().encode('mp4-bytes'))
        store.putDraft(purgeRoom, { last_node_id: 12, last_link_id: 0, nodes: [], links: [], groups: [], version: 0.4 })
        check('cache cards are present before the purge', store.getCacheCards(purgeRoom, cacheNode).length === 2)
        check('an artifact resolves before the purge', store.artifactPath(purgeRoom, 'artifacts/frame-1.png') !== null)
        check('a draft is present before the purge', store.readDraft(purgeRoom).hasDraft)

        // The three `/clear` purge calls.
        store.clearCacheCards(purgeRoom)
        store.clearArtifacts(purgeRoom)
        store.clearDraft(purgeRoom)

        check('clearCacheCards empties every Cache-node card list', store.getCacheCards(purgeRoom, cacheNode).length === 0)
        check('clearArtifacts deletes intermediate frames', store.artifactPath(purgeRoom, 'artifacts/frame-1.png') === null)
        check('clearArtifacts deletes the final film', store.artifactPath(purgeRoom, 'artifacts/final-film.mp4') === null)
        check('clearDraft drops the uncommitted working copy', !store.readDraft(purgeRoom).hasDraft)
        // Idempotence: a `/clear` on an already-empty room must never throw.
        check('the purge trio is idempotent (a second call never throws)', (() => { try { store.clearCacheCards(purgeRoom); store.clearArtifacts(purgeRoom); store.clearDraft(purgeRoom); return true } catch { return false } })())
      } finally {
        rmSync(storeRoot, { recursive: true, force: true })
      }
    }

    process.stdout.write('\n— appendCacheCards: idempotent (reuse-safe) dedup —\n')
    {
      const dedupRoot = mkdtempSync(join(tmpdir(), 'dsh-verify-dedup-'))
      try {
        const dedupStore: WorkspaceStore = createWorkspaceStore(dedupRoot)
        const dedupRoom = '!verify-dedup:localhost'
        const clipNode = '6'
        dedupStore.appendCacheCards(dedupRoom, clipNode, [{ sourceName: 'Video Generator', pieces: [{ artifact: 'artifacts/clip-1.mp4', sourceType: 'VIDEO' }] }])
        dedupStore.appendCacheCards(dedupRoom, clipNode, [{ sourceName: 'Video Generator', pieces: [{ artifact: 'artifacts/clip-1.mp4', sourceType: 'VIDEO' }] }])
        check('a reused arrival (same source + piece multiset) is NOT appended again', dedupStore.getCacheCards(dedupRoom, clipNode).length === 1, `count ${dedupStore.getCacheCards(dedupRoom, clipNode).length}`)
        dedupStore.appendCacheCards(dedupRoom, clipNode, [{ sourceName: 'Video Generator', pieces: [{ artifact: 'artifacts/clip-2.mp4', sourceType: 'VIDEO' }] }])
        check('a genuinely new clip IS appended', dedupStore.getCacheCards(dedupRoom, clipNode).length === 2)
        dedupStore.appendCacheCards(dedupRoom, clipNode, [{ sourceName: 'Other Source', pieces: [{ artifact: 'artifacts/clip-2.mp4', sourceType: 'VIDEO' }] }])
        check('dedup is source-scoped (same artifact, different source appends)', dedupStore.getCacheCards(dedupRoom, clipNode).length === 3)
        const seqs = dedupStore.getCacheCards(dedupRoom, clipNode).map((card): number => card.seq)
        check('seq stays contiguous (no gaps from skipped duplicates)', JSON.stringify(seqs) === JSON.stringify([1, 2, 3]), JSON.stringify(seqs))
      } finally {
        rmSync(dedupRoot, { recursive: true, force: true })
      }
    }

    process.stdout.write('\n— planner output validators —\n')
    const directOut = validatePlannerOutput({ mode: 'direct', ops: [{ op: 'view.fit', payload: {} }] })
    check('validates a direct op-script', directOut.ok && directOut.output.mode === 'direct', JSON.stringify(directOut).slice(0, 80))
    const clarifyOut = validatePlannerOutput({ mode: 'clarify', questions: ['how many shots?', 'what style?'] })
    check('validates clarify questions', clarifyOut.ok && clarifyOut.output.mode === 'clarify', JSON.stringify(clarifyOut).slice(0, 80))
    check('rejects >3 clarify questions', !validatePlannerOutput({ mode: 'clarify', questions: ['a', 'b', 'c', 'd'] }).ok)
    check('rejects empty clarify questions', !validatePlannerOutput({ mode: 'clarify', questions: [] }).ok)
    const planOut = validatePlannerOutput({ mode: 'plan', goal: 'make a drama', steps: [{ kind: 'edit', param: 'add nodes' }, { kind: 'commit', param: 'publish' }, { kind: 'run', param: 'render' }] })
    check('validates a plan', planOut.ok && planOut.output.mode === 'plan', JSON.stringify(planOut).slice(0, 80))
    check('rejects an unknown step kind', !validatePlannerOutput({ mode: 'plan', goal: 'g', steps: [{ kind: 'explode', param: 'x' }] }).ok)
    check('rejects >8 steps', !validatePlannerOutput({ mode: 'plan', goal: 'g', steps: Array.from({ length: 9 }, () => ({ kind: 'report', param: 'x' })) }).ok)
    check('rejects a bad mode', !validatePlannerOutput({ mode: 'nope' }).ok)
    check('run needs a prior commit (no HEAD)', validatePlanRunPrecondition([{ kind: 'run', param: 'x' }], false) !== null)
    check('run is fine with an existing HEAD', validatePlanRunPrecondition([{ kind: 'run', param: 'x' }], true) === null)

    process.stdout.write('\n— workflowStages: a DAG described as topological stages —\n')
    const stageNode = (id: number, title: string): Record<string, unknown> => ({ id, type: 'Stub', pos: [0, 0], size: [10, 10], flags: 0, order: 0, mode: 0, title })
    const link = (id: number, from: number, to: number): unknown[] => [id, from, 0, to, 0]
    const linearGraph = { nodes: [stageNode(1, 'Story'), stageNode(2, 'Script'), stageNode(3, 'Save')], links: [link(1, 1, 2), link(2, 2, 3)] } as unknown as WorkflowGraph
    const diamondGraph = { nodes: [stageNode(1, 'A'), stageNode(2, 'B'), stageNode(3, 'C'), stageNode(4, 'D')], links: [link(1, 1, 2), link(2, 1, 3), link(3, 2, 4), link(4, 3, 4)] } as unknown as WorkflowGraph
    const cycleGraph = { nodes: [stageNode(1, 'X'), stageNode(2, 'Y')], links: [link(1, 1, 2), link(2, 2, 1)] } as unknown as WorkflowGraph
    check('a linear chain is one stage per node, in order', JSON.stringify(workflowStages(linearGraph)) === JSON.stringify([['Story'], ['Script'], ['Save']]), JSON.stringify(workflowStages(linearGraph)))
    check('a diamond groups the parallel branch into ONE stage', JSON.stringify(workflowStages(diamondGraph)) === JSON.stringify([['A'], ['B', 'C'], ['D']]), JSON.stringify(workflowStages(diamondGraph)))
    check('an empty graph has no stages', workflowStages({ nodes: [] } as unknown as WorkflowGraph).length === 0)
    check('a cycle terminates and prints no empty stage', JSON.stringify(workflowStages(cycleGraph)) === JSON.stringify([['Y'], ['X']]), JSON.stringify(workflowStages(cycleGraph)))
    check('no template plan carries a report step', TEMPLATES.every((tpl): boolean => tpl.steps.every((step): boolean => step.kind !== 'report')))
    check('run is fine after a commit step', validatePlanRunPrecondition([{ kind: 'commit', param: 'p' }, { kind: 'run', param: 'x' }], false) === null)

    process.stdout.write('\n— plan record persistence + assemble —\n')
    const planRoom = '!verify-plan:localhost'
    check('a fresh room has no plan', memory.readPlan(planRoom, film) === null)
    memory.putState(planRoom, { actPolicy: 'step' })
    check('actPolicy persists in state', memory.getState(planRoom).actPolicy === 'step')
    check('assemble carries the actPolicy bit', memory.assemble(planRoom, 4000).includes('actPolicy: step'))
    const rec = makeRecord({ goal: 'build a 3-shot drama', steps: [{ kind: 'edit', param: 'add nodes', status: 'done' }, { kind: 'run', param: 'render', status: 'pending' }], state: 'suspended', gateState: 'awaiting-step', mode: 'step' })
    memory.writePlan(planRoom, film, rec)
    const planBlob = memory.assemble(planRoom, 4000, film)
    check('assemble shows the PENDING PLAN section', planBlob.includes('PENDING PLAN') && planBlob.includes('build a 3-shot drama'), planBlob.slice(0, 60))
    check('a room-level assemble (no film) omits the film-scoped plan', !memory.assemble(planRoom, 4000).includes('PENDING PLAN'))
    const rereadPlan = createWorkspaceMemory(root).readPlan(planRoom, film)
    check('the plan record persists across instances', rereadPlan !== null && rereadPlan.goal === 'build a 3-shot drama' && rereadPlan.steps.length === 2)
    memory.clearPlan(planRoom, film)
    check('clearPlan drops the record', memory.readPlan(planRoom, film) === null)

    process.stdout.write('\n— plan executor: gates + host authority —\n')
    const posts: { body: string; mentions: string[] }[] = []
    const fakeNotifier: RoomNotifier = {
      notifyModelUnavailable: async () => {},
      echoArtifact: async () => {},
      echoHuman: async () => {},
      echoMediaFile: async () => undefined,
      flushMediaEcho: async () => {},
      narrateTxn: async () => {},
      postText: async (_roomId, body) => { posts.push({ body, mentions: [] }) },
      postThinking: async (_roomId, compact) => { posts.push({ body: compact, mentions: [] }) },
      postMention: async (_roomId, body, mxids) => { posts.push({ body, mentions: [...mxids] }) },
    }
    const HOST = '@host:localhost'
    const MEMBER = '@bob:localhost'
    const executor = new PlanExecutor({
      memory,
      notifier: fakeNotifier,
      store: { getHead: () => null } as unknown as WorkspaceStore,
      canvasAgent: undefined,
      logger: { info: () => {}, warn: () => {} },
      roomHost: async () => HOST,
      editCanvas: async () => ({ committed: true, rev: 1 }),
      admitRun: async () => ({ ok: true, promptId: 'p1' }),
    })
    const execRoom = '!verify-exec:localhost'
    // policy 'ask' -> opens the mode gate with an @host mention.
    await executor.startPlan(execRoom, film, HOST, { goal: 'two reports', steps: [{ kind: 'report', param: 'first' }, { kind: 'report', param: 'second' }] }, 'ask')
    check('ask policy opens the awaiting-mode gate', executor.pendingGate(execRoom, film) === 'awaiting-mode')
    check('the mode question @-mentions the host', posts.some((p): boolean => p.mentions.includes(HOST) && p.body.includes('How should I run this?')))
    // A non-host cannot grant permission.
    posts.length = 0
    await executor.onGateDecision(execRoom, film, MEMBER, { action: 'approve', choice: 'auto' })
    check('a non-host approval leaves the gate open', executor.pendingGate(execRoom, film) === 'awaiting-mode')
    check('a non-host earns one notice line', posts.some((p): boolean => p.body.includes('Only the room host')))
    // The host approves automatic -> both report steps run and the plan finalizes.
    posts.length = 0
    await executor.onGateDecision(execRoom, film, HOST, { action: 'approve', choice: 'auto' })
    check('auto mode ran both report steps', posts.some((p): boolean => p.body === 'first') && posts.some((p): boolean => p.body === 'second'))
    check('the plan finalized and cleared', executor.pendingGate(execRoom, film) === null && memory.readPlan(execRoom, film) === null)

    // policy 'step' -> runs step 1 immediately, then suspends before EACH later
    // step; restAuto flips the remainder.
    const stepRoom = '!verify-step:localhost'
    posts.length = 0
    await executor.startPlan(stepRoom, film, HOST, { goal: 'stepped', steps: [{ kind: 'report', param: 'one' }, { kind: 'report', param: 'two' }, { kind: 'report', param: 'three' }] }, 'step')
    check('step policy ran step 1 immediately', posts.some((p): boolean => p.body === 'one') && !posts.some((p): boolean => p.body === 'two'))
    check('step policy suspends before step 2', executor.pendingGate(stepRoom, film) === 'awaiting-step')
    check('the step approval @-mentions the host', posts.some((p): boolean => p.mentions.includes(HOST) && p.body.includes('Step 2/3')))
    posts.length = 0
    await executor.onGateDecision(stepRoom, film, HOST, { action: 'approve' })
    check('approving ran step 2 only', posts.some((p): boolean => p.body === 'two') && !posts.some((p): boolean => p.body === 'three'))
    check('step mode re-suspends before step 3', executor.pendingGate(stepRoom, film) === 'awaiting-step')
    posts.length = 0
    await executor.onGateDecision(stepRoom, film, HOST, { action: 'approve', restAuto: true })
    check('restAuto ran the remaining step and finalized', posts.some((p): boolean => p.body === 'three') && memory.readPlan(stepRoom, film) === null)

    // veto cancels the plan.
    const vetoRoom = '!verify-veto:localhost'
    await executor.startPlan(vetoRoom, film, HOST, { goal: 'to cancel', steps: [{ kind: 'report', param: 'never' }] }, 'ask')
    await executor.onGateDecision(vetoRoom, film, HOST, { action: 'veto' })
    check('veto cancels and clears the plan', memory.readPlan(vetoRoom, film) === null)

    // ask step -> awaiting-answer, any member may answer.
    const askRoom = '!verify-ask:localhost'
    posts.length = 0
    await executor.startPlan(askRoom, film, HOST, { goal: 'ask then report', steps: [{ kind: 'ask', param: 'how many shots?' }, { kind: 'report', param: 'done' }] }, 'auto')
    check('an ask step suspends awaiting-answer', executor.pendingGate(askRoom, film) === 'awaiting-answer')
    check('the ask step posted its question', posts.some((p): boolean => p.body === 'how many shots?'))
    posts.length = 0
    await executor.answerQuestion(askRoom, film, MEMBER, 'three please')
    check('a member answer resumes and finishes the plan', posts.some((p): boolean => p.body === 'done') && memory.readPlan(askRoom, film) === null)

    // supersede cancels a pending gate.
    const superRoom = '!verify-super:localhost'
    await executor.startPlan(superRoom, film, HOST, { goal: 'pending', steps: [{ kind: 'report', param: 'x' }] }, 'ask')
    executor.supersede(superRoom, film, 'a new action was requested')
    check('supersede cancels the pending plan', memory.readPlan(superRoom, film) === null)

    // lazy expiry sweep.
    const expireRoom = '!verify-expire:localhost'
    memory.writePlan(expireRoom, film, makeRecord({ goal: 'stale', gateState: 'awaiting-mode', gateExpiresAt: Date.now() - 1000, state: 'suspended', steps: [{ kind: 'report', param: 'x', status: 'pending' }] }))
    executor.sweepExpired(expireRoom, film)
    check('an expired gate is swept and cleared', memory.readPlan(expireRoom, film) === null)

    // /stop pause + /resume unpause are scoped to ONE film of a room.
    process.stdout.write('\n— plan executor: per-film /stop pause + /resume unpause —\n')
    const pauseRoom = '!verify-pause:localhost'
    const pauseFilm = 'f-pause-film'
    posts.length = 0
    // A plan paused before it was ever approved (its mode gate is open, mode null).
    await executor.startPlan(pauseRoom, pauseFilm, HOST, { goal: 'pausable', steps: [{ kind: 'report', param: 'one' }, { kind: 'report', param: 'two' }] }, 'ask')
    check('the pausable plan opened its mode gate', executor.pendingGate(pauseRoom, pauseFilm) === 'awaiting-mode')
    executor.pause(pauseRoom, pauseFilm)
    const paused = memory.readPlan(pauseRoom, pauseFilm)
    check('pause suspends the plan + clears its gate', paused !== null && paused.state === 'suspended' && paused.gateState === null, JSON.stringify(paused === null ? null : { s: paused.state, g: paused.gateState }))
    check('pause KEEPS the steps + stepIndex for resume', paused !== null && paused.steps.length === 2 && paused.stepIndex === 0, JSON.stringify(paused === null ? null : { n: paused.steps.length, i: paused.stepIndex }))
    check('a paused plan reports no open gate', executor.pendingGate(pauseRoom, pauseFilm) === null)
    check('pause is scoped to the one film (a sibling film is untouched)', memory.readPlan(pauseRoom, 'f-sibling-film') === null)
    check('pause logged a conclusion naming the plan', memory.getConclusions(pauseRoom).some((c): boolean => c.includes('paused by the host')), JSON.stringify(memory.getConclusions(pauseRoom)))
    // /resume un-pauses: a never-approved plan re-opens its mode gate.
    posts.length = 0
    executor.unpause(pauseRoom, pauseFilm)
    await new Promise((resolve): void => { setTimeout(resolve, 5) })
    check('unpause re-opens the mode gate for a never-approved plan', executor.pendingGate(pauseRoom, pauseFilm) === 'awaiting-mode', JSON.stringify(executor.pendingGate(pauseRoom, pauseFilm)))
    check('unpause re-posted the mode question', posts.some((p): boolean => p.body.includes('How should I run this?')), JSON.stringify(posts.map((p): string => p.body)))

    // An ALREADY-approved plan resumes from its stepIndex (no gate re-open).
    process.stdout.write('\n— plan executor: /resume continues an approved plan from its stepIndex —\n')
    const contRoom = '!verify-resume:localhost'
    const contFilm = 'f-resume-film'
    posts.length = 0
    // auto mode, paused AFTER step 1 completed (stepIndex advanced to 1).
    memory.writePlan(contRoom, contFilm, makeRecord({ goal: 'resume mid-run', mode: 'auto', state: 'suspended', gateState: null, stepIndex: 1, steps: [{ kind: 'report', param: 'one', status: 'done' }, { kind: 'report', param: 'two', status: 'pending' }] }))
    executor.unpause(contRoom, contFilm)
    await new Promise((resolve): void => { setTimeout(resolve, 5) })
    check('resume ran the remaining step from the stepIndex', posts.some((p): boolean => p.body === 'two'), JSON.stringify(posts.map((p): string => p.body)))
    check('resume did NOT re-run the already-done step', !posts.some((p): boolean => p.body === 'one'))
    check('the resumed plan finalized + cleared', memory.readPlan(contRoom, contFilm) === null)

    // The mode-gate checklist describes the CANVAS WORKFLOW (topological
    // stages) when the plan runs what is committed now; edit-first plans keep
    // the step list because HEAD would be stale for them.
    process.stdout.write('\n— plan checklist describes the canvas workflow —\n')
    const wfPosts: { body: string; mentions: string[] }[] = []
    const wfExecutor = new PlanExecutor({
      memory,
      notifier: {
        notifyModelUnavailable: async () => {},
        echoArtifact: async () => {},
        echoHuman: async () => {},
        echoMediaFile: async () => undefined,
        flushMediaEcho: async () => {},
        narrateTxn: async () => {},
        postText: async (_roomId, body) => { wfPosts.push({ body, mentions: [] }) },
        postThinking: async (_roomId, compact) => { wfPosts.push({ body: compact, mentions: [] }) },
        postMention: async (_roomId, body, mxids) => { wfPosts.push({ body, mentions: [...mxids] }) },
      },
      store: { getHead: () => ({ rev: 3, graph: diamondGraph }) } as unknown as WorkspaceStore,
      canvasAgent: undefined,
      logger: { info: () => {}, warn: () => {} },
      roomHost: async () => HOST,
      editCanvas: async () => ({ committed: true, rev: 4 }),
      admitRun: async () => ({ ok: true, promptId: 'p9' }),
    })
    const wfRoom = '!verify-workflow:localhost'
    await wfExecutor.startPlan(wfRoom, film, HOST, { goal: 'render the canvas', steps: [{ kind: 'run', param: 'Render' }] }, 'ask')
    const wfBody = wfPosts.find((p): boolean => p.body.includes('Plan (rev'))?.body ?? ''
    check('the checklist describes the canvas workflow', wfBody.includes('Workflow on the canvas:'), wfBody.slice(0, 120))
    check('parallel branches share one stage line', wfBody.includes('2. B + C (in parallel)'), wfBody)
    check('the checklist no longer lists executor step kinds', !wfBody.includes('Steps:') && !wfBody.includes('run: Render'))
    wfPosts.length = 0
    const wfEditRoom = '!verify-workflow-edit:localhost'
    await wfExecutor.startPlan(wfEditRoom, film, HOST, { goal: 'edit then run', steps: [{ kind: 'edit', param: 'add a node' }, { kind: 'run', param: 'Render' }] }, 'ask')
    const wfEditBody = wfPosts.find((p): boolean => p.body.includes('Plan (rev'))?.body ?? ''
    check('an edit-first plan falls back to the step list', wfEditBody.includes('Steps:') && wfEditBody.includes('1. edit: add a node'), wfEditBody.slice(0, 120))
    wfExecutor.dispose()

    // Interrupted-run resume: the residual-graph stage skip (pure helper).
    process.stdout.write('\n— residualGraph: cache-aware stage skip —\n')
    const mvNode = (id: number, type: string): Record<string, unknown> => ({ id, type, pos: [0, 0], size: [10, 10], flags: 0, order: 0, mode: 0 })
    const mvLink = (id: number, from: number, to: number): unknown[] => [id, from, 0, to, 0]
    const nodeIds = (g: WorkflowGraph): number[] => g.nodes.map((n): number => n.id).sort((a, b): number => a - b)
    const pipeline = {
      nodes: [mvNode(1, 'Script'), mvNode(2, 'ShotPlan'), mvNode(3, 'Storyboard'), mvNode(4, 'Cache'), mvNode(5, 'VideoGenerator'), mvNode(6, 'Cache'), mvNode(7, 'MediaConcat'), mvNode(8, 'SaveOutput')],
      links: [mvLink(1, 1, 2), mvLink(2, 2, 3), mvLink(3, 3, 4), mvLink(4, 4, 5), mvLink(5, 5, 6), mvLink(6, 6, 7), mvLink(7, 7, 8)],
    } as unknown as WorkflowGraph
    check('an empty cache set returns the SAME graph object', residualGraph(pipeline, new Set<string>()) === pipeline)
    const framesCached = residualGraph(pipeline, new Set<string>(['4']))
    check('a populated Frames cache drops Script/ShotPlan/Storyboard', JSON.stringify(nodeIds(framesCached)) === JSON.stringify([4, 5, 6, 7, 8]), JSON.stringify(nodeIds(framesCached)))
    check('the VideoGenerator is PROTECTED (kept so a partial clip cache tops up)', framesCached.nodes.some((n): boolean => n.type === 'VideoGenerator'))
    check('dropped nodes lose their links too', (framesCached.links ?? []).every((l): boolean => l[1] !== 3 && l[3] !== 3 && l[1] !== 2 && l[1] !== 1))
    const clipsOnly = residualGraph(pipeline, new Set<string>(['6']))
    check('a Clips-only cache keeps the whole frame pipeline (VideoGenerator protected)', JSON.stringify(nodeIds(clipsOnly)) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]), JSON.stringify(nodeIds(clipsOnly)))
    const diaSafe = {
      nodes: [mvNode(1, 'Script'), mvNode(2, 'Storyboard'), mvNode(3, 'TextGenerator'), mvNode(4, 'Cache'), mvNode(5, 'SaveOutput')],
      links: [mvLink(1, 1, 2), mvLink(2, 1, 3), mvLink(3, 2, 4), mvLink(4, 3, 5)],
    } as unknown as WorkflowGraph
    const diaResidual = residualGraph(diaSafe, new Set<string>(['4']))
    check('a shared ancestor with a live branch survives (diamond-safe)', diaResidual.nodes.some((n): boolean => n.id === 1) && diaResidual.nodes.some((n): boolean => n.id === 3) && !diaResidual.nodes.some((n): boolean => n.id === 2), JSON.stringify(nodeIds(diaResidual)))

    // Frame top-up: a PARTIAL Frames cache (a persisted shot plan is injected)
    // keeps the Storyboard alive and rewires its input to a synthetic source.
    process.stdout.write('\n— residualGraph: partial-frame top-up (synthetic shot-plan source) —\n')
    const partial = residualGraph(pipeline, new Set<string>(['4']), 'shot A\nshot B\nshot C')
    check('a PARTIAL cache KEEPS the Storyboard (protected for top-up)', partial.nodes.some((n): boolean => n.id === 3 && n.type === 'Storyboard'), JSON.stringify(nodeIds(partial)))
    check('a PARTIAL cache still drops the Script/ShotPlan text legs', !partial.nodes.some((n): boolean => n.id === 1) && !partial.nodes.some((n): boolean => n.id === 2), JSON.stringify(nodeIds(partial)))
    const synth = partial.nodes.find((n): boolean => n.type === 'TextInput')
    check('a synthetic TextInput carries the persisted shot plan', synth !== undefined && synth.widgets_values?.[0] === 'shot A\nshot B\nshot C', JSON.stringify(synth?.widgets_values))
    check('the synthetic source is wired into the kept Storyboard input slot', synth !== undefined && (partial.links ?? []).some((l): boolean => Number(l[1]) === Number(synth.id) && Number(l[3]) === 3), JSON.stringify(partial.links))
    check('the COMPLETE cache (no shot plan injected) still drops the Storyboard', !framesCached.nodes.some((n): boolean => n.id === 3), JSON.stringify(nodeIds(framesCached)))

    // Interrupted-run resume: the zombie sweep parks a crash-interrupted plan.
    process.stdout.write('\n— interrupted-run resume: zombie sweep —\n')
    const zombieRoom = '!verify-zombie:localhost'
    memory.writePlan(zombieRoom, film, makeRecord({ goal: 'crashed run', mode: 'auto', state: 'active', gateState: null, stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'running' }] }))
    posts.length = 0
    check('a crashed run has no live in-memory waiter', executor.hasLiveRun(zombieRoom, film) === false)
    executor.sweepInterrupted(zombieRoom, film)
    const zombie = memory.readPlan(zombieRoom, film)
    check('the zombie plan is parked as failed', zombie !== null && zombie.state === 'failed' && zombie.steps[0]?.status === 'failed', JSON.stringify(zombie === null ? null : zombie.state))
    check('the failed step is annotated as interrupted', zombie?.steps[0]?.note?.includes('interrupted') === true)
    check('exactly one welcome-back notice is posted', posts.filter((p): boolean => p.body.includes('Welcome back')).length === 1, JSON.stringify(posts.map((p): string => p.body)))
    posts.length = 0
    executor.sweepInterrupted(zombieRoom, film)
    check('the sweep is once-only (a second pass posts nothing)', posts.filter((p): boolean => p.body.includes('Welcome back')).length === 0)
    const liveRoom = '!verify-notzombie:localhost'
    memory.writePlan(liveRoom, film, makeRecord({ goal: 'suspended ok', mode: 'auto', state: 'suspended', gateState: 'awaiting-step', stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'pending' }] }))
    posts.length = 0
    executor.sweepInterrupted(liveRoom, film)
    check('a plan that is NOT mid-run is left untouched', memory.readPlan(liveRoom, film)?.state === 'suspended' && posts.length === 0)

    // Interrupted-run resume: the reuse checkpoint gate + its decision threading.
    process.stdout.write('\n— interrupted-run resume: reuse checkpoint gate —\n')
    const reusePosts: { body: string; mentions: string[] }[] = []
    const admittedOptions: { reuseCache?: boolean }[] = []
    const admittedPrompts: PromptGraph[] = []
    const frameCard = (i: number): CacheCard => ({ seq: i, sourceName: 'Storyboard', arrivedAt: 0, pieces: [{ artifact: `artifacts/frame-${i}.png`, sourceType: 'IMAGE', role: 'FIRST' }, { artifact: `shot ${i}`, sourceType: 'TEXT', role: 'PROMPT' }] })
    const clipCard = (i: number): CacheCard => ({ seq: i, sourceName: 'Video Generator', arrivedAt: 0, pieces: [{ artifact: `artifacts/clip-${i}.mp4`, sourceType: 'VIDEO' }] })
    const frameCards = [frameCard(1), frameCard(2)]
    const clipCards = [clipCard(1), clipCard(2)]
    const emptyCacheRoom = '!verify-reuse-empty:localhost'
    const reuseExecutor = new PlanExecutor({
      memory,
      notifier: {
        notifyModelUnavailable: async () => {},
        echoArtifact: async () => {},
        echoHuman: async () => {},
        echoMediaFile: async () => undefined,
        flushMediaEcho: async () => {},
        narrateTxn: async () => {},
        postText: async (_roomId, body) => { reusePosts.push({ body, mentions: [] }) },
        postThinking: async (_roomId, compact) => { reusePosts.push({ body: compact, mentions: [] }) },
        postMention: async (_roomId, body, mxids) => { reusePosts.push({ body, mentions: [...mxids] }) },
      },
      store: {
        getHead: () => ({ rev: 1, graph: pipeline }),
        getCacheCards: (room: string, nodeId: string): CacheCard[] => (room === emptyCacheRoom ? [] : nodeId === '4' ? frameCards : nodeId === '6' ? clipCards : []),
        // Two cached frames against a two-shot plan => COMPLETE cache, so the
        // Storyboard is dropped (no synthetic top-up source injected).
        getShotPlan: (): string[] => ['shot 1', 'shot 2'],
      } as unknown as WorkspaceStore,
      canvasAgent: undefined,
      logger: { info: () => {}, warn: () => {} },
      roomHost: async () => HOST,
      editCanvas: async () => ({ committed: true, rev: 2 }),
      // ok:false short-circuits runRunStep BEFORE awaitTerminal (which would
      // otherwise block offline), while still capturing the admitted flag/prompt.
      admitRun: async (prompt, _room, _film, options) => { admittedPrompts.push(prompt); admittedOptions.push(options ?? {}); return { ok: false, message: 'offline' } },
    })
    const reuseRoom = '!verify-reuse:localhost'
    const reuseFilm = 'f-reuse-film'
    memory.writePlan(reuseRoom, reuseFilm, makeRecord({ goal: 'reuse the run', mode: 'auto', state: 'failed', gateState: null, stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'failed' }] }))
    reusePosts.length = 0
    await reuseExecutor.retryFailed(reuseRoom, reuseFilm)
    check('reviving a run step with cached outputs opens the reuse gate', reuseExecutor.pendingGate(reuseRoom, reuseFilm) === 'awaiting-reuse', JSON.stringify(reuseExecutor.pendingGate(reuseRoom, reuseFilm)))
    check('the reuse checkpoint reports the cached counts + @-mentions the host', reusePosts.some((p): boolean => p.mentions.includes(HOST) && p.body.includes('Found 2 cached frame(s) and 2 cached clip(s)')), JSON.stringify(reusePosts.map((p): string => p.body)))
    check('the reuse gate suspends the plan', memory.readPlan(reuseRoom, reuseFilm)?.state === 'suspended')
    reusePosts.length = 0; admittedOptions.length = 0; admittedPrompts.length = 0
    await reuseExecutor.onGateDecision(reuseRoom, reuseFilm, HOST, { action: 'approve', reuse: true })
    check('the reuse acknowledgement is posted', reusePosts.some((p): boolean => p.body.includes('Reusing the cached frames and clips')))
    check('reuse admits WITH the reuseCache flag', admittedOptions[0]?.reuseCache === true, JSON.stringify(admittedOptions))
    check('reuse admits the RESIDUAL graph (Storyboard dropped, VideoGenerator kept)', admittedPrompts[0]?.['3'] === undefined && admittedPrompts[0]?.['5'] !== undefined, JSON.stringify(Object.keys(admittedPrompts[0] ?? {})))
    check('the reuse verdict persists on the record', memory.readPlan(reuseRoom, reuseFilm)?.reuseCache === true)
    const regenRoom = '!verify-regen:localhost'
    const regenFilm = 'f-regen-film'
    memory.writePlan(regenRoom, regenFilm, makeRecord({ goal: 'regen the run', mode: 'auto', state: 'failed', gateState: null, stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'failed' }] }))
    reusePosts.length = 0
    await reuseExecutor.retryFailed(regenRoom, regenFilm)
    check('a cached run revived for regenerate also opens the reuse gate', reuseExecutor.pendingGate(regenRoom, regenFilm) === 'awaiting-reuse')
    reusePosts.length = 0; admittedOptions.length = 0; admittedPrompts.length = 0
    await reuseExecutor.onGateDecision(regenRoom, regenFilm, HOST, { action: 'approve', reuse: false })
    check('the regenerate acknowledgement is posted', reusePosts.some((p): boolean => p.body.includes('Regenerating the run from scratch')))
    check('regenerate admits WITHOUT the reuseCache flag', admittedOptions[0]?.reuseCache === false, JSON.stringify(admittedOptions))
    check('regenerate admits the FULL graph (Storyboard kept)', admittedPrompts[0]?.['3'] !== undefined, JSON.stringify(Object.keys(admittedPrompts[0] ?? {})))
    reusePosts.length = 0; admittedOptions.length = 0
    memory.writePlan(emptyCacheRoom, reuseFilm, makeRecord({ goal: 'no cache run', mode: 'auto', state: 'failed', gateState: null, stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'failed' }] }))
    await reuseExecutor.retryFailed(emptyCacheRoom, reuseFilm)
    check('a revived run with EMPTY caches opens NO reuse gate', reuseExecutor.pendingGate(emptyCacheRoom, reuseFilm) === null)
    check('no reuse checkpoint is posted when nothing is cached', !reusePosts.some((p): boolean => p.body.includes('cached frame(s)')))
    check('the empty-cache run admits without the reuse flag', admittedOptions[0]?.reuseCache === false, JSON.stringify(admittedOptions))
    reuseExecutor.dispose()

    // Interrupted-run resume: the failure-point diagnosis (stage + item index).
    process.stdout.write('\n— interrupted-run resume: failure-point diagnosis —\n')
    const diagPosts: { body: string; mentions: string[] }[] = []
    const diagFrameRoom = '!verify-diag-frame:localhost'
    const diagClipRoom = '!verify-diag-clip:localhost'
    const diagClipLegacyRoom = '!verify-diag-clip-legacy:localhost'
    const diagAsmRoom = '!verify-diag-asm:localhost'
    const diagPreRoom = '!verify-diag-pre:localhost'
    const diagNoneRoom = '!verify-diag-none:localhost'
    const diagFilm = 'f-diag-film'
    const diagExecutor = new PlanExecutor({
      memory,
      notifier: {
        notifyModelUnavailable: async () => {},
        echoArtifact: async () => {},
        echoHuman: async () => {},
        echoMediaFile: async () => undefined,
        flushMediaEcho: async () => {},
        narrateTxn: async () => {},
        postText: async (_roomId, body) => { diagPosts.push({ body, mentions: [] }) },
        postThinking: async (_roomId, compact) => { diagPosts.push({ body: compact, mentions: [] }) },
        postMention: async (_roomId, body, mxids) => { diagPosts.push({ body, mentions: [...mxids] }) },
      },
      store: {
        getHead: () => ({ rev: 1, graph: pipeline }),
        getCacheCards: (room: string, nodeId: string): CacheCard[] => {
          if (nodeId === '4') {
            if (room === diagPreRoom) return []
            if (room === diagFrameRoom) return [frameCard(1)]
            return [frameCard(1), frameCard(2), frameCard(3)]
          }
          if (nodeId === '6') {
            if (room === diagClipRoom || room === diagClipLegacyRoom) return [clipCard(1)]
            if (room === diagAsmRoom) return [clipCard(1), clipCard(2), clipCard(3)]
            return []
          }
          return []
        },
        getShotPlan: (room: string): string[] => (room === diagPreRoom || room === diagClipLegacyRoom ? [] : ['shot A', 'shot B', 'shot C']),
      } as unknown as WorkspaceStore,
      canvasAgent: undefined,
      logger: { info: () => {}, warn: () => {} },
      roomHost: async () => HOST,
      editCanvas: async () => ({ committed: true, rev: 2 }),
      admitRun: async () => ({ ok: false, message: 'offline' }),
    })
    const parkRunning = (room: string): void => { memory.writePlan(room, diagFilm, makeRecord({ goal: 'crashed run', mode: 'auto', state: 'active', gateState: null, stepIndex: 0, steps: [{ kind: 'run', param: 'Render', status: 'running' }] })) }
    parkRunning(diagFrameRoom)
    const dFrame = diagExecutor.diagnoseInterrupted(diagFrameRoom, diagFilm)
    check('a mid-storyboard crash is diagnosed as the frame stage (index 2 of 3)', dFrame?.stage === 'frame' && dFrame.failedIndex === 2 && dFrame.total === 3, JSON.stringify(dFrame))
    check('the diagnosis parks the zombie as failed WITHOUT a welcome-back notice', memory.readPlan(diagFrameRoom, diagFilm)?.state === 'failed' && diagPosts.every((p): boolean => !p.body.includes('Welcome back')), JSON.stringify(diagPosts.map((p): string => p.body)))
    parkRunning(diagClipRoom)
    const dClip = diagExecutor.diagnoseInterrupted(diagClipRoom, diagFilm)
    check('a mid-reel crash (all frames, partial clips) is the clip stage (index 2 of 3)', dClip?.stage === 'clip' && dClip.failedIndex === 2 && dClip.total === 3, JSON.stringify(dClip))
    parkRunning(diagClipLegacyRoom)
    const dClipLegacy = diagExecutor.diagnoseInterrupted(diagClipLegacyRoom, diagFilm)
    check('a clip-stage crash with an EMPTY shot plan still reports the frame count as the total', dClipLegacy?.stage === 'clip' && dClipLegacy.total === 3 && dClipLegacy.failedIndex === 2, JSON.stringify(dClipLegacy))
    parkRunning(diagAsmRoom)
    const dAsm = diagExecutor.diagnoseInterrupted(diagAsmRoom, diagFilm)
    check('a crash with all frames + clips is the assembly stage', dAsm?.stage === 'assembly', JSON.stringify(dAsm))
    parkRunning(diagPreRoom)
    const dPre = diagExecutor.diagnoseInterrupted(diagPreRoom, diagFilm)
    check('a crash before any media is the pre stage (no failed index)', dPre?.stage === 'pre' && dPre.failedIndex === 0, JSON.stringify(dPre))
    const question = diagExecutor.prepareReuseGate(diagFrameRoom, diagFilm, 'RESUME?')
    check('prepareReuseGate returns the question and opens the awaiting-reuse gate', question === 'RESUME?' && diagExecutor.pendingGate(diagFrameRoom, diagFilm) === 'awaiting-reuse', JSON.stringify(question))
    check('prepareReuseGate resets the failed run step to pending', memory.readPlan(diagFrameRoom, diagFilm)?.steps[0]?.status === 'pending')
    memory.writePlan(diagNoneRoom, diagFilm, makeRecord({ goal: 'no run', mode: 'auto', state: 'active', gateState: null, stepIndex: 0, steps: [{ kind: 'edit', param: 'x', status: 'pending' }] }))
    check('a plan with no interrupted run step diagnoses as null', diagExecutor.diagnoseInterrupted(diagNoneRoom, diagFilm) === null)
    diagExecutor.dispose()

    executor.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(envRoot, { recursive: true, force: true })
  }

  process.stdout.write(failures === 0 ? '\nALL DIRECTOR CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

main()
