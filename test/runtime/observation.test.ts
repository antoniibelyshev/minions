// Observations (docs/design/multi-project.md part 5): `/observe` builds a redacted evidence bundle, cut to 8 KB in the
// order log, notes, leases, and stores it as an `observation` change request listed like upgrade and publish.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../src/backlog/types.js';
import { formatRequests, listChangeRequests, recordRequest } from '../../src/runtime/change-requests.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { writeHolds } from '../../src/runtime/dispatch-state.js';
import { GATEWAY_COMMANDS, OBSERVE_USAGE, routeInbound, type GatewayDeps } from '../../src/runtime/gateway.js';
import { goalsStatePath } from '../../src/runtime/goals.js';
import {
  observationSections, OBSERVATION_MAX_BYTES, parseObserveCommand, PROJECT_OBSERVATION_TEXT, projectObservationSections, recordObservation, recordObservationRequest,
  renderObservation, repliedOutbox, resolveObservationTask, TASK_OBSERVATION_TEXT, type ObservationSections,
} from '../../src/runtime/observation.js';
import { setBudget } from '../../src/runtime/spend.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { recordSent } from '../../src/runtime/router.js';
import { pendingInbox } from '../../src/runtime/session-store.js';
import { PRIMARY_COMMANDS } from '../../src/surface.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

let db: RuntimeDb;
let state: string;
beforeEach(() => { state = tmp('minions-observe-'); db = new RuntimeDb(join(state, 'minions.db')); });
afterEach(() => db.close());

const NOW = new Date('2026-11-19T10:00:00.000Z');
const HOME = '/Users/owner';
const TOKEN = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const task = (notes: string | null = null): Task => ({
  id: 'task-7', locator: 'backlogmd:task-7', title: 'Fix the stuck hold', description: '', acceptanceCriteria: [], status: 'in-progress' as Task['status'],
  priority: null, dependencies: [], parent: null, externalLinks: [], labels: ['bug', 'dispatch'], authorized: true, branch: null, commits: [],
  provenance: {} as Task['provenance'], version: 'v', notes,
});
const empty = (): ObservationSections => ({ head: ['Observation: x'], task: [], notes: [], outcome: [], leases: [], holds: [], spend: [], log: [] });

describe('observation: command and task resolution', () => {
  it('parses /observe with and without --task; other text is not the command', () => {
    expect(parseObserveCommand('/observe the hold is stuck')).toEqual({ text: 'the hold is stuck', task: null });
    expect(parseObserveCommand('/observe@minions_bot --task TASK-9 wasted attempt')).toEqual({ text: 'wasted attempt', task: 'task-9' });
    expect(parseObserveCommand('/observe wasted attempt --task task-9')).toEqual({ text: 'wasted attempt', task: 'task-9' });
    expect(parseObserveCommand('observe: the hold is stuck')).toBeNull();
    expect(parseObserveCommand('/observer x')).toBeNull();
  });

  it('rejects a --task value that is not a task id', () => {
    expect(parseObserveCommand('/observe --task ../x saw it')).toEqual({ text: 'saw it', task: null, badTask: true });
    expect(parseObserveCommand('/observe saw it --task task-1;rm')).toMatchObject({ task: null, badTask: true });
    expect(resolveObservationTask({ explicit: '../x', replied: null, text: 'see task-5' })).toBe('task-5');
  });

  it('resolves the task from --task, else the replied message outbox row, else a task-N in the text', () => {
    enqueue(db, { key: 'blocker:task-3', kind: 'blocker', taskId: 'task-3', text: 'task-3 is held' }, () => NOW);
    recordSent(db, { messageId: 900, keys: ['blocker:task-3'], now: NOW });
    const replied = repliedOutbox(db, 900);
    expect(replied).toEqual({ kind: 'blocker', taskId: 'task-3' });
    expect(resolveObservationTask({ explicit: 'task-1', replied, text: 'see task-5' })).toBe('task-1');
    expect(resolveObservationTask({ explicit: null, replied, text: 'see task-5' })).toBe('task-3');
    expect(resolveObservationTask({ explicit: null, replied: null, text: 'see Task-5.2 again' })).toBe('task-5.2');
    expect(resolveObservationTask({ explicit: null, replied: repliedOutbox(db, 901), text: 'nothing' })).toBeNull();
  });
});

describe('observation: bundle', () => {
  it('holds the task facts and masks a planted token and the home path in notes and log', () => {
    mkdirSync(join(state, 'logs'));
    writeFileSync(join(state, 'logs', 'dispatcher.log'), [
      'tick: task-70 claimed', `task-7: worker env token=${TOKEN} in ${HOME}/proj/worktrees/x`, 'task-8 held', 'task-7 held: no-result',
    ].join('\n'));
    db.exec("INSERT INTO leases (id, task_id, role, attempt, config_revision, started_at, ended_at, status, result_json) VALUES ('lease-a', 'task-7', 'engineer', 1, 1, '2026-11-19T08:00:00.000Z', '2026-11-19T09:00:00.000Z', 'completed', ?)",
      JSON.stringify({ status: 'partial', summary: 'half done' }));
    db.addEvent('dispatch-decision', 'task-7', { kind: 'no-result', message: 'worker ended without a result' }, '2026-11-19T09:01:00.000Z');
    const sections = observationSections({
      db, state, config: defaults(), text: 'stuck again', taskId: 'task-7', reply: { text: 'task-7 is held', kind: 'blocker' }, now: NOW,
      task: task(`tried ${HOME}/.config/thing\nsecret: ${TOKEN}`), projectName: 'demo',
    });
    const out = renderObservation(sections, { home: HOME });
    expect(out).toContain('Observation: stuck again');
    expect(out).toContain("In reply to the bot's blocker: task-7 is held");
    expect(out).toMatch(/Project: demo \([0-9a-f-]{36}\), minions \S+, runtime \S+, mode \S+/);
    expect(out).toContain('Task task-7: Fix the stuck hold [in-progress] labels: bug, dispatch');
    expect(out).toContain('none recorded yet: 1 leases, 0 repairs, 1 holds, 0 questions');
    expect(out).toContain('lease-a engineer #1 completed');
    expect(out).toContain('partial: half done');
    expect(out).toContain('no-result');
    expect(out).toMatch(/## Spend today\nday: 0 tokens \(cap off\)/);
    // The log section has the task's lines only (not task-70 or task-8).
    expect(out).toContain('task-7 held: no-result');
    expect(out).not.toContain('task-70 claimed');
    expect(out).not.toContain('task-8 held');
    // Redaction: no token, no home path, in either notes or log.
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(HOME);
    expect(out).toContain('~/.config/thing');
    expect(out).toContain('~/proj/worktrees/x');
    expect(out.match(/REDACTED/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('masks a multi-line private key in the notes and a token straddling the notes cut', () => {
    const body = 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV20mWiv';
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body.split('').reverse().join('')}\n-----END RSA PRIVATE KEY-----`;
    // The token sits so the 2 KB notes tail starts inside it, after its ghp_ prefix.
    const notes = `${key}\n${'n'.repeat(3000)}\nsecret ${TOKEN}${'z'.repeat(2048 - TOKEN.length + 10)}`;
    const out = renderObservation(observationSections({ db, state, config: defaults(), text: 'x', taskId: 'task-7', reply: null, now: NOW, task: task(notes), home: HOME }), { home: HOME });
    expect(out).not.toContain(body);
    expect(out).not.toContain(body.split('').reverse().join(''));
    for (let i = 0; i + 20 <= TOKEN.length; i++) expect(out).not.toContain(TOKEN.slice(i, i + 20));
    // A key planted directly in a rendered section is masked whole too.
    const direct = renderObservation({ ...empty(), notes: key.split('\n') }, { home: HOME });
    expect(direct).not.toContain(body);
    expect(direct).toContain('[REDACTED_PRIVATE_KEY]');
  });

  it('cuts oversize sections tail-first in the order log, notes, leases and states the cut', () => {
    const big = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} ${String(i).padStart(3, '0')} ${'x'.repeat(190)}`);
    // Log alone is enough to cut: only log lines go, oldest first.
    let s = { ...empty(), log: big('log', 40), notes: big('note', 5), leases: big('lease', 3) };
    let out = renderObservation(s, { home: HOME });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);
    expect(out).toContain('log 039');
    expect(out).not.toContain('log 000');
    expect(out).toContain('note 000');
    expect(out).toMatch(/\(cut to fit 8 KB: \d+ earlier log line\(s\) dropped\)/);
    // Oversize notes too: the log is emptied first, then notes lose their oldest lines; leases stay.
    s = { ...empty(), log: big('log', 40), notes: big('note', 60), leases: big('lease', 3) };
    out = renderObservation(s, { home: HOME });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);
    expect(out).not.toContain('log 039');
    expect(out).toContain('note 059');
    expect(out).not.toContain('note 000');
    expect(out).toContain('lease 000');
    expect(out).toMatch(/40 earlier log line\(s\), \d+ earlier notes line\(s\) dropped/);
    // Leases go last, after log and notes are gone.
    s = { ...empty(), head: ['h'.repeat(7600)], log: big('log', 5), notes: big('note', 5), leases: big('lease', 3) };
    out = renderObservation(s, { home: HOME });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);
    expect(out).toMatch(/5 earlier log line\(s\), 5 earlier notes line\(s\), \d earlier leases line\(s\) dropped/);
    expect(out).toContain('lease 002');
  });

  it('a bundle without a task has the head and spend only', () => {
    const out = renderObservation(observationSections({ db, state, config: defaults(), text: 'odd message', taskId: null, reply: null, task: null, now: NOW }), { home: HOME });
    expect(out).toContain('Observation: odd message');
    expect(out).not.toContain('## Last leases');
    expect(out).toContain('## Spend today');
  });
});

describe('observation: request kind and the gateway', () => {
  function gateway() {
    const sent: { text: string; replyTo: number | null | undefined }[] = [];
    const d: GatewayDeps = {
      db, state, config: async () => defaults(), knownTasks: async () => ['task-7'], log: () => undefined, now: () => NOW,
      task: async (id) => (id === 'task-7' ? task('n1') : null), tasks: async () => [{ ...task(), notes: undefined }],
      sender: { send: async ({ text, replyTo }) => { sent.push({ text, replyTo }); return 1; }, sendPoll: async () => ({ messageId: 2, pollId: 'p' }) },
    };
    return { d, sent };
  }

  it('/observe as a reply stores an observation request with the bundle and acks in the thread; no session gets it', async () => {
    enqueue(db, { key: 'blocker:task-7', kind: 'blocker', taskId: 'task-7', text: 'task-7 is held' }, () => NOW);
    recordSent(db, { messageId: 800, keys: ['blocker:task-7'], now: NOW });
    const { d, sent } = gateway();
    const r = await routeInbound(d, { content: `/observe held twice, token=${TOKEN}`, meta: { chat_id: '1', message_id: '801', reply_to_message_id: '800', reply_to_text: 'task-7 is held' } });
    expect(r).toEqual({ command: 'observe' });
    const [req] = listChangeRequests(db);
    expect(req).toMatchObject({ kind: 'observation', status: 'proposed', payload: { taskId: 'task-7' } });
    expect(req!.reason).not.toContain(TOKEN);
    const bundle = req!.payload.bundle as string;
    expect(bundle).toContain("In reply to the bot's blocker: task-7 is held");
    expect(bundle).toContain('Task task-7: Fix the stuck hold');
    expect(bundle).not.toContain(TOKEN);
    expect(sent).toEqual([{ text: `Observation queued as ${req!.id} (task-7); the host files it into the intake project.`, replyTo: 801 }]);
    expect(db.all('SELECT key FROM sessions')).toEqual([]);
  });

  it('the usage answers only a bad --task; free text without the slash goes to a coordinator as before', async () => {
    const { d, sent } = gateway();
    expect(await routeInbound(d, { content: '/observe --task ../x it broke', meta: { chat_id: '1', message_id: '702' } })).toEqual({ command: 'observe' });
    expect(sent[0]!.text).toBe(OBSERVE_USAGE);
    await routeInbound(d, { content: '/observe --task ../x', meta: { chat_id: '1', message_id: '703' } });
    expect(sent[1]!.text).toBe(OBSERVE_USAGE);
    expect(await routeInbound(d, { content: 'observe: task-7 looks stuck', meta: { chat_id: '1', message_id: '701' } })).toEqual({ key: 'task:task-7', rule: 'task' });
    expect(pendingInbox(db, 'task:task-7').map((m) => m.text)).toContain('observe: task-7 looks stuck');
    expect(listChangeRequests(db, { all: true })).toEqual([]);
    // A bare /observe and --task without text are not the usage.
    await routeInbound(d, { content: '/observe', meta: { chat_id: '1', message_id: '704' } });
    await routeInbound(d, { content: '/observe --task task-7', meta: { chat_id: '1', message_id: '705' } });
    expect(sent.slice(2).map((m) => m.text)).not.toContain(OBSERVE_USAGE);
    expect(listChangeRequests(db)).toHaveLength(2);
  });

  it('/observe --task task-N without text files the task bundle with the "task observation" text', async () => {
    const { d, sent } = gateway();
    await routeInbound(d, { content: '/observe --task task-7', meta: { chat_id: '1', message_id: '710' } });
    const [req] = listChangeRequests(db);
    expect(req).toMatchObject({ kind: 'observation', payload: { taskId: 'task-7' }, reason: TASK_OBSERVATION_TEXT });
    const bundle = req!.payload.bundle as string;
    expect(bundle).toContain(`Observation: ${TASK_OBSERVATION_TEXT}`);
    expect(bundle).toContain('Task task-7: Fix the stuck hold');
    expect(bundle).not.toContain('## Tasks that need attention');
    expect(sent[0]!.text).toBe(`Observation queued as ${req!.id} (task-7); the host files it into the intake project.`);
  });

  it('observation requests are listed with the other kinds and never supersede each other', () => {
    recordRequest(db, { kind: 'upgrade', reason: 'new version' });
    const a = recordObservationRequest(db, { text: 'first', taskId: 'task-7', bundle: 'x'.repeat(3000), home: HOME });
    const b = recordObservationRequest(db, { text: 'second', taskId: null, bundle: 'y', home: HOME });
    const list = listChangeRequests(db);
    // Same-millisecond rows order by their random id, so compare without order.
    expect(list.map((v) => `${v.kind} ${v.status}`).sort()).toEqual(['observation proposed', 'observation proposed', 'upgrade proposed']);
    expect(a.summary).toBe('observation on task-7 (3 KB bundle)');
    expect(b.summary).toBe('observation (1 KB bundle)');
    const text = formatRequests(list);
    expect(text).toContain(`${a.id}  proposed`);
    expect(text).toContain('observation on task-7 (3 KB bundle)  reason: "first"');
  });

  it('adds /observe to the gateway menu, not to the primary CLI commands', () => {
    expect(GATEWAY_COMMANDS.map((c) => c.command)).toContain('observe');
    expect(PRIMARY_COMMANDS).toEqual(['setup', 'start', 'status', 'settings', 'upgrade', 'down', 'uninstall']);
  });
});

describe('observation: a bare /observe files the whole project', () => {
  const t = (id: string, status: string, title: string, notes: string | null = null): Task => ({ ...task(notes), id, locator: `backlogmd:${id}`, status: status as Task['status'], title });
  const backlog = (): Task[] => [
    t('task-1', 'ready', 'Next up'), t('task-2', 'blocked', 'Waiting on a key'), t('task-3', 'awaiting-human', 'Approve the merge'),
    t('task-4', 'changes-requested', 'Fix the review'), t('task-5', 'done', 'Shipped'),
  ];
  const notes: Record<string, string> = {
    'task-2': `first note\nlast: the key ${TOKEN} expired in ${HOME}/keys`,
    'task-3': 'please approve task-3',
  };
  const getTask = async (id: string) => { const x = backlog().find((b) => b.id === id); return x ? { ...x, notes: notes[id] ?? null } : null; };

  function seed() {
    mkdirSync(join(state, 'logs'), { recursive: true });
    writeFileSync(join(state, 'logs', 'dispatcher.log'), ['tick ok', `task-2 error: auth failed token=${TOKEN}`, `warning: slow disk ${HOME}/state`, 'tick ok'].join('\n'));
    writeFileSync(join(state, 'logs', 'telegram-gateway.log'), ['sent 3', 'minions gateway: send failed: 429 Too Many Requests', 'sent 4'].join('\n'));
    writeFileSync(goalsStatePath(state), JSON.stringify({ retro: { at: '2026-11-18T00:00:00.000Z', done: 1, summary: 's' } }));
    for (const [id, o, at] of [['task-5', 'landed', '2026-11-19T09:00:00.000Z'], ['task-9', 'cancelled', '2026-11-17T09:00:00.000Z']] as const) {
      db.exec(`INSERT INTO task_outcomes (task_id, outcome, recorded_at, started_at, ended_at, wall_ms, tokens, attempts, repair_cycles, holds, questions, integration_retries, model, data_json)
        VALUES (?, ?, ?, ?, ?, 1800000, 45000, 1, 2, 0, 0, 0, 'sonnet', '{}')`, id, o, at, at, at);
    }
    writeHolds(db, { 'task-4': { taskId: 'task-4', kind: 'no-result', message: 'worker ended without a result', leaseId: null, at: '2026-11-19T09:30:00.000Z', status: 'changes-requested' } });
    db.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at, ended_at, outcome, detail) VALUES ('task-5', 'b5', 'abc', 'done', '2026-11-19T08:00:00.000Z', '2026-11-19T08:10:00.000Z', 'landed', 'fast-forwarded main')");
    db.exec("INSERT INTO integrations (task_id, branch, head_sha, phase, queued_at) VALUES ('task-6', 'b6', 'def', 'queued', '2026-11-19T09:50:00.000Z')");
    enqueue(db, { key: 'question:task-3:merge', kind: 'question', taskId: 'task-3', text: 'merge?' }, () => NOW);
    setBudget({ db, config: defaults(), now: NOW }, '5M tokens', 'owner');
  }

  it('has every section, and no planted secret in a note or a log line', async () => {
    seed();
    const { request: r, project } = await recordObservation({ db, state, config: defaults(), now: NOW, text: '', task: null, replied: null,
      reply: { text: 'state of the day', kind: 'status' }, tasks: async () => backlog(), getTask, home: HOME, projectName: 'demo' });
    expect(project).toBe(true);
    expect(r).toMatchObject({ kind: 'observation', payload: { taskId: null }, reason: PROJECT_OBSERVATION_TEXT });
    const out = r.payload.bundle as string;
    // Header
    expect(out).toContain(`Observation: ${PROJECT_OBSERVATION_TEXT}`);
    expect(out).toContain("In reply to the bot's status: state of the day");
    expect(out).toMatch(/Project: demo \([0-9a-f-]{36}\), minions \S+, runtime \S+, mode \S+/);
    // Outcomes since the retro (task-9 is older) and the last records
    expect(out).toMatch(/## Outcomes since the last retrospective\nsince 2026-11-18T00:00:00.000Z: 1 landed, median 45k tokens, median 0h30m/);
    expect(out).toContain('## Last outcome records\ntask-5 landed: 45k tokens, 30 min, 2 repairs\ntask-9 cancelled');
    // Tasks needing attention with their last note line; ready and done ones are not listed
    expect(out).toContain('## Tasks that need attention');
    expect(out).toMatch(/task-2 \[blocked\] Waiting on a key \| last note: last: the key \S*REDACTED\S* expired in ~\/keys/);
    expect(out).toContain('task-3 [awaiting-human] Approve the merge | last note: please approve task-3');
    expect(out).toContain('task-4 [changes-requested] Fix the review');
    expect(out).not.toContain('task-1 [ready]');
    expect(out).toContain('## Open dispatcher holds\ntask-4 no-result since 2026-11-19T09:30:00.000Z: worker ended without a result');
    // Spend against the caps, attempts, the owner budget
    expect(out).toMatch(/## Spend today\nday: 0 tokens \(cap off\).*\nday cap not reached; attempts today: 0\nowner budget: .*\d+% used/);
    // Integration and the queue
    expect(out).toContain('queue: ready=1 blocked=1 awaiting-human=1 changes-requested=1 done=1');
    expect(out).toContain('integration queue: task-6 (queued)');
    expect(out).toContain('last integration: task-5 landed at 2026-11-19T08:10:00.000Z: fast-forwarded main');
    expect(out).toContain('## Open owner questions\n1 open: question:task-3:merge');
    // Logs: error and warning lines only, redacted
    expect(out).toContain('## Dispatcher log errors and warnings (logs/dispatcher.log)\ntask-2 error: auth failed');
    expect(out).toContain('warning: slow disk ~/state');
    expect(out).not.toContain('tick ok');
    expect(out).toContain('## Gateway log errors and warnings (logs/telegram-gateway.log)\nminions gateway: send failed: 429');
    expect(out).not.toContain('sent 3');
    expect(out).not.toContain(TOKEN);
    expect(out).not.toContain(HOME);
  });

  it('cuts the logs first, then the task lists, and keeps the header and the spend', () => {
    seed();
    const long = Array.from({ length: 20 }, (_, i) => `error ${String(i).padStart(2, '0')} ${'x'.repeat(300)}`).join('\n');
    writeFileSync(join(state, 'logs', 'dispatcher.log'), long);
    writeFileSync(join(state, 'logs', 'telegram-gateway.log'), long);
    const many = Array.from({ length: 20 }, (_, i) => t(`task-${100 + i}`, 'blocked', `blocked ${'y'.repeat(150)}`));
    const out = renderObservation(projectObservationSections({ db, state, config: defaults(), reply: null, tasks: many, now: NOW, home: HOME }), { home: HOME });
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);
    expect(out).toContain(`Observation: ${PROJECT_OBSERVATION_TEXT}`);
    expect(out).toMatch(/Project: .*minions \S+, runtime/);
    expect(out).toMatch(/## Spend today\nday: /);
    expect(out).toContain('## Open owner questions');
    // The logs go first (oldest lines first); the task list stays whole.
    expect(out).toMatch(/\(cut to fit 8 KB: 20 earlier dispatcher log line\(s\), \d+ earlier gateway log line\(s\) dropped\)/);
    expect(out).toContain('error 19');
    expect(out).toContain('task-100 [blocked]');
    // Logs gone and still too big: the task lists go next, then the rest; header and spend stay.
    const big = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `${tag} ${String(i).padStart(3, '0')} ${'x'.repeat(190)}`);
    const sections: ObservationSections = { ...empty(), head: ['Observation: project', 'h'.repeat(6000)], spend: ['day: 1k tokens'],
      dispatcherLog: big('dlog', 5), gatewayLog: big('glog', 5), attention: big('att', 10), openHolds: big('hold', 5), recent: big('rec', 5),
      questions: ['1 open'], integration: big('integ', 10), outcomes: ['since x'] };
    const cut = renderObservation(sections, { home: HOME });
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(OBSERVATION_MAX_BYTES);
    expect(cut).toMatch(/5 earlier dispatcher log line\(s\), 5 earlier gateway log line\(s\), 10 earlier attention line\(s\), 5 earlier holds line\(s\), 5 earlier outcome record line\(s\), 1 earlier questions line\(s\), \d+ earlier integration line\(s\) dropped/);
    expect(cut).toContain('h'.repeat(6000));
    expect(cut).toContain('## Spend today\nday: 1k tokens');
    expect(cut).toContain('since x');
  });

  it('the terminal form records the same project bundle as the gateway', async () => {
    seed();
    const { d, sent } = (() => {
      const sent: string[] = [];
      const d: GatewayDeps = {
        db, state, config: async () => defaults(), knownTasks: async () => null, log: () => undefined, now: () => NOW, task: getTask, tasks: async () => backlog(),
        sender: { send: async ({ text }) => { sent.push(text); return 1; }, sendPoll: async () => ({ messageId: 2, pollId: 'p' }) },
      };
      return { d, sent };
    })();
    await routeInbound(d, { content: '/observe', meta: { chat_id: '1', message_id: '720' } });
    const viaChat = listChangeRequests(db)[0]!;
    expect(sent).toEqual([`Project observation queued as ${viaChat.id}; the host files it into the intake project.`]);
    const viaTerminal = await recordObservation({ db, state, config: defaults(), now: NOW, text: '  \n', task: null, replied: null, reply: null, tasks: async () => backlog(), getTask, via: 'terminal' });
    expect(viaTerminal.project).toBe(true);
    expect(viaTerminal.request.payload).toMatchObject({ taskId: null, via: 'terminal' });
    expect(viaTerminal.request.reason).toBe(viaChat.reason);
    expect(viaTerminal.request.payload.bundle).toBe(viaChat.payload.bundle);
  });

  it('an unreadable backlog is stated, not fatal', () => {
    const out = renderObservation(projectObservationSections({ db, state, config: defaults(), reply: null, tasks: null, now: NOW, home: HOME }), { home: HOME });
    expect(out).toContain('## Tasks that need attention\n(backlog unreadable)');
    expect(out).toContain('## Outcomes since the last retrospective\nsince the start: none recorded');
    expect(out).toContain('## Open owner questions\n0 open');
    expect(out).not.toContain('## Dispatcher log errors');
  });
});
