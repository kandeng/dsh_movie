/**
 * Conversational-director verifier (slice 2): OFFLINE and key-free.
 *
 * Proves the two new pure/deterministic seams the director is built on, without
 * a live gateway, Synapse, subagents, or a Bailian key:
 *
 *  - the file-backed per-room SESSION MEMORY store (`workspace-memory.ts`):
 *    append/readWindow/countEntries, state merge, summary, conclusions, the
 *    artifact manifest, open-question lifecycle, on-disk persistence across a
 *    fresh store instance, and the bounded priority-ordered `assemble` blob;
 *  - the 4-way ROUTER reply parser (`parseDirectorRouterReply`): every action,
 *    code fences + surrounding prose, and every malformed / missing-payload
 *    case degrading to `silent`;
 *  - the router PROMPT builder embeds the memory context + message;
 *  - the `MOVIE_DIRECTOR` env switch (`directorEnabled`) defaults OFF.
 *
 * Run from the `server/` directory:
 *   npx tsx scripts/verify-director.ts
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWorkspaceMemory } from '../plugins/dsh-movie-gateway/src/movie-executor/workspace-memory.ts'
import {
  buildDirectorRouterPrompt,
  parseDirectorRouterReply,
  type DirectorDecision,
} from '../plugins/dsh-movie-gateway/src/movie-executor/llm-text.ts'
import { directorEnabled } from '../plugins/dsh-movie-gateway/src/index.ts'

let failures = 0
function check(label: string, ok: boolean, detail = ''): void {
  process.stdout.write(`[${ok ? 'PASS' : 'FAIL'}] ${label}${detail === '' ? '' : ` — ${detail}`}\n`)
  if (!ok) failures += 1
}

/** The `action` tag of a decision, for concise assertions. */
function actionOf(decision: DirectorDecision): string {
  return decision.action
}

function main(): void {
  const root = mkdtempSync(join(tmpdir(), 'dsh-director-verify-'))
  // A throwaway "server root" with NO .env, so directorEnabled reads only the
  // live process.env we manipulate below.
  const envRoot = mkdtempSync(join(tmpdir(), 'dsh-director-env-'))
  const room = '!verify-director:localhost'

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
    check('a fresh artifact manifest is empty', memory.getArtifacts(room).length === 0)
    const indexed = memory.indexArtifact(room, { stage: 'Storyboard', intent: 'build a 3-shot drama', rev: 7, ref: 'artifacts/storyboard-001.png' })
    check('indexArtifact stamps `at` and echoes the ref', indexed.at > 0 && indexed.ref === 'artifacts/storyboard-001.png' && indexed.rev === 7, JSON.stringify(indexed))
    memory.indexArtifact(room, { stage: 'VideoGenerator', intent: 'render shot 1', rev: 8, ref: 'artifacts/shot-001.mp4' })
    const artifacts = memory.getArtifacts(room)
    check('getArtifacts returns the manifest oldest-first', artifacts.length === 2 && artifacts[1]?.ref === 'artifacts/shot-001.mp4', artifacts.map((a): string => a.ref).join('|'))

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
    const blob = memory.assemble(room, 4000)
    check('assemble leads with PROJECT STATE', blob.startsWith('PROJECT STATE'), blob.slice(0, 40))
    check('assemble carries the story + style', blob.includes('a lonely lighthouse keeper') && blob.includes('noir'))
    check('assemble carries the summary', blob.includes('SUMMARY') && blob.includes('lighthouse keeper'))
    check('assemble carries conclusions', blob.includes('CONCLUSIONS') && blob.includes('script stage done at rev 7'))
    check('assemble carries artifact refs', blob.includes('ARTIFACTS') && blob.includes('artifacts/storyboard-001.png'))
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
    check('artifacts persist across store instances', reread.getArtifacts(room).length === 2)
    check('open questions persist across store instances', reread.getOpenQuestions(room).length === 1)
    // Rooms are isolated by sanitizeRoom: a different room id sees nothing.
    check('rooms are isolated', reread.countEntries('!other-room:localhost') === 0 && reread.getState('!other-room:localhost').story === '')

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

    process.stdout.write('\n— MOVIE_DIRECTOR env switch —\n')
    const saved = process.env['MOVIE_DIRECTOR']
    try {
      delete process.env['MOVIE_DIRECTOR']
      check('director is OFF by default', directorEnabled(envRoot) === false)
      process.env['MOVIE_DIRECTOR'] = '1'
      check('MOVIE_DIRECTOR=1 arms it', directorEnabled(envRoot) === true)
      process.env['MOVIE_DIRECTOR'] = 'on'
      check('MOVIE_DIRECTOR=on arms it', directorEnabled(envRoot) === true)
      process.env['MOVIE_DIRECTOR'] = '0'
      check('MOVIE_DIRECTOR=0 keeps it off', directorEnabled(envRoot) === false)
      process.env['MOVIE_DIRECTOR'] = 'off'
      check('MOVIE_DIRECTOR=off keeps it off', directorEnabled(envRoot) === false)
    } finally {
      if (saved === undefined) delete process.env['MOVIE_DIRECTOR']
      else process.env['MOVIE_DIRECTOR'] = saved
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(envRoot, { recursive: true, force: true })
  }

  process.stdout.write(failures === 0 ? '\nALL DIRECTOR CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`)
  process.exit(failures === 0 ? 0 : 1)
}

main()
