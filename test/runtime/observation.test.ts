// Observations (docs/design/multi-project.md part 5): `/observe` builds a redacted evidence bundle, cut to 8 KB in the
// order log, notes, leases, and stores it as an `observation` change request listed like upgrade and publish.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task } from '../../src/backlog/types.js';
import { formatRequests, listChangeRequests, recordRequest } from '../../src/runtime/change-requests.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { GATEWAY_COMMANDS, routeInbound, type GatewayDeps } from '../../src/runtime/gateway.js';
import { observationSections, OBSERVATION_MAX_BYTES, parseObserveCommand, recordObservationRequest, renderObservation, repliedOutbox, resolveObservationTask, type ObservationSections } from '../../src/runtime/observation.js';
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
      task: async (id) => (id === 'task-7' ? task('n1') : null),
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

  it('/observe without text answers the usage; free text without the slash goes to a coordinator as before', async () => {
    const { d, sent } = gateway();
    expect(await routeInbound(d, { content: '/observe', meta: { chat_id: '1', message_id: '700' } })).toEqual({ command: 'observe' });
    expect(sent[0]!.text).toMatch(/^Usage: \/observe/);
    await routeInbound(d, { content: '/observe --task ../x it broke', meta: { chat_id: '1', message_id: '702' } });
    expect(sent[1]!.text).toMatch(/^Usage: \/observe/);
    expect(await routeInbound(d, { content: 'observe: task-7 looks stuck', meta: { chat_id: '1', message_id: '701' } })).toEqual({ key: 'task:task-7', rule: 'task' });
    expect(pendingInbox(db, 'task:task-7').map((m) => m.text)).toContain('observe: task-7 looks stuck');
    expect(listChangeRequests(db, { all: true })).toEqual([]);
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
