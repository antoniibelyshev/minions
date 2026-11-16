// Blocked planning (docs/design/autonomy.md Decision 18.2): a blocked goal is never reported exhausted, the compute
// poll is asked once with Run now / Schedule overnight / Skip, a skip is remembered, an answer creates the job task
// once, the block lapse rules, the plan reason, the digest lines and the gateway applying a vote. Fake clock, temp
// state, an in-memory backlog; no subprocess.
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CreateTaskInput, Task } from '../../src/backlog/types.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { composeDigest, digestGoalBlocks, type DigestInput } from '../../src/runtime/digest.js';
import { routeInbound, type GatewayDeps } from '../../src/runtime/gateway.js';
import {
  answerCompute, blockContext, choiceOfVote, computePollText, nextOvernightStart, parseComputeKey, recordBlocked, type BlockDeps,
} from '../../src/runtime/goal-blocks.js';
import { activeJobOf, jobsOfTask, queueJob } from '../../src/runtime/jobs.js';
import { goalHashOf, goalsView, humanGoals, readGoalsState, writeGoalsState, type ComputeChoice, type GoalsState } from '../../src/runtime/goals.js';
import { pending } from '../../src/runtime/outbox.js';
import { planReason } from '../../src/runtime/routine.js';
import { defaults } from '../helpers.js';
import { FakeBacklog, tmp } from './fixtures.js';

const T0 = new Date('2026-11-14T14:00:00.000Z'); // 15:00 in Berlin
const later = (h: number) => new Date(T0.getTime() + h * 3600_000);
const GOALS = '## Elo gain\nMeasure: +20 Elo\n\n## Faster search\nMeasure: 2M nps\n\n## Docs\nStatus: done\n';
const SPEC = { command: 'scripts/sprt.sh --games 20000', ref: 'base', wallMinutes: 240, exclusive: true, resultFile: 'sprt.json' };

/** FakeBacklog with idempotent creates (as Backlog.md). */
class KeyedBacklog extends FakeBacklog {
  keys = new Map<string, string>();
  creates: CreateTaskInput[] = [];
  override async createTask(input: CreateTaskInput) {
    this.creates.push(input);
    const known = this.keys.get(input.idempotencyKey);
    if (known) return { task: structuredClone(this.tasks.get(known)!), created: false };
    const r = await super.createTask(input);
    this.keys.set(input.idempotencyKey, r.task.id);
    return r;
  }
}

let db: RuntimeDb;
let state: string;
let backlog: KeyedBacklog;
let cfg: MinionsConfig;
beforeEach(() => {
  state = tmp('minions-goal-blocks-');
  db = new RuntimeDb(join(state, 'minions.db'));
  backlog = new KeyedBacklog();
  cfg = defaults();
  cfg.routine = { enabled: true, timezone: 'Europe/Berlin' };
});
afterEach(() => db.close());

const deps = (text = GOALS, now = T0): BlockDeps & { backlog: () => Promise<KeyedBacklog> } => ({ db, cfg, state, text, now, backlog: async () => backlog });
const view = (text = GOALS, tasks: Task[] | null = null, now = T0) => goalsView(text, readGoalsState(state), tasks, blockContext(db, cfg, now));
const compute = (goalId = 'elo-gain', job: unknown = SPEC, text = GOALS) =>
  recordBlocked(deps(text), { goalId, reason: 'compute', detail: 'needs a 4 h SPRT', job, jobTitle: 'SPRT of the new eval' });
const questions = () => pending(db, { includeWaiting: true }, () => later(48)).filter((i) => i.kind === 'question');

describe('a blocked goal is never exhausted', () => {
  it('the exhausted record never covers a blocked goal, even one recorded before the block (legacy record without a goal list)', async () => {
    const v0 = view();
    const s: GoalsState = readGoalsState(state);
    s.exhausted = { hash: v0.hash!, at: T0.toISOString(), reason: 'nothing left' };
    await writeGoalsState(state, s);
    expect(view().exhaustedGoals).toEqual(['elo-gain', 'faster-search']);

    await recordBlocked(deps(), { goalId: 'elo-gain', reason: 'owner', detail: 'which opening book?' });
    const v = view();
    expect(v.blocked.map((b) => [b.goalId, b.reason])).toEqual([['elo-gain', 'owner']]);
    expect(v.exhaustedGoals).toEqual(['faster-search']);
    expect(humanGoals(v)).toBe(`goals: 2 open, 1 done, 0 paused; 1 blocked (owner 1); planning found nothing worthwhile left (${T0.toISOString()})`);

    await recordBlocked(deps(), { goalId: 'faster-search', reason: 'other', detail: 'the bench host is down' });
    const all = view();
    expect(all.exhausted).toBeNull(); // every open goal is blocked: none is reported exhausted
    expect(all.exhaustedGoals).toEqual([]);
  });

  it('recording blocked removes the goal from an existing exhausted list; only open goals can be blocked', async () => {
    const s = readGoalsState(state);
    s.exhausted = { hash: view().hash!, at: T0.toISOString(), reason: 'x', goals: ['elo-gain', 'faster-search'] };
    await writeGoalsState(state, s);
    await compute();
    expect(readGoalsState(state).exhausted?.goals).toEqual(['faster-search']);
    await expect(recordBlocked(deps(), { goalId: 'docs', reason: 'other', detail: 'x' })).rejects.toThrow(/is done, not open/);
    await expect(recordBlocked(deps(), { goalId: 'nope', reason: 'other', detail: 'x' })).rejects.toThrow(/No goal "nope"/);
  });

  it('plan reason: blocked goals are not plannable; all blocked or exhausted means no plan wake, and says why', async () => {
    const base = { queued: 0, ideas: 0, intakePaused: false, sessionBusy: null };
    await compute();
    const one = view();
    expect(planReason({ ...base, goals: one })).toMatchObject({ why: 'plan due', reason: { detail: expect.stringMatching(/1 goal\(s\) are open \(1 blocked not counted\)/) } });
    await recordBlocked(deps(), { goalId: 'faster-search', reason: 'owner', detail: 'which hardware?' });
    expect(planReason({ ...base, goals: view() })).toEqual({ reason: null, why: 'all open goals are blocked (compute 1, owner 1)' });
  });
});

describe('block lapses', () => {
  it('a goal edit, the job task ending, an answered owner question and the recheck hours each lift a block', async () => {
    await compute();
    expect(view().blocked).toHaveLength(1);
    expect(view(GOALS.replace('+20 Elo', '+30 Elo')).blocked).toEqual([]); // the goal's text changed

    const r = await answerCompute(deps(), 'elo-gain', 'run-now');
    const task = backlog.tasks.get(r.task!.id)!;
    expect(view(GOALS, [task]).blocked).toHaveLength(1);
    expect(view(GOALS, [{ ...task, status: 'done' }]).blocked).toEqual([]);
    expect(view(GOALS, [{ ...task, status: 'blocked' }]).blocked).toEqual([]);

    await recordBlocked(deps(), { goalId: 'faster-search', reason: 'owner', detail: 'which hardware?', question: 'question:hw:1' });
    expect(view().blocked.map((b) => b.goalId)).toContain('faster-search');
    db.exec("INSERT INTO outbox (dedup_key, kind, text, created_at, attempts, answered_at) VALUES ('question:hw:1', 'question', 'Which hardware?', ?, 0, ?)", T0.toISOString(), T0.toISOString());
    expect(view().blocked.map((b) => b.goalId)).not.toContain('faster-search');

    await recordBlocked(deps(), { goalId: 'faster-search', reason: 'other', detail: 'bench host down' });
    expect(view(GOALS, null, later(23)).blocked.map((b) => b.goalId)).toContain('faster-search');
    expect(view(GOALS, null, later(24)).blocked.map((b) => b.goalId)).not.toContain('faster-search'); // routine.blockedRecheckHours default 24
  });
});

describe('the compute poll', () => {
  it('is enqueued once by the runtime with the three options, held for the digest by default', async () => {
    const r = await compute();
    expect(r.poll).toMatchObject({ created: true, key: expect.stringMatching(/^compute:elo-gain:[0-9a-f]{16}\.[0-9a-f]{8}$/) });
    expect(r.poll!.heldUntil).not.toBeNull();
    const again = await compute();
    expect(again.poll).toMatchObject({ created: false, key: r.poll!.key });
    expect(questions()).toHaveLength(1);
    expect(questions()[0]).toMatchObject({ key: r.poll!.key, options: ['Run now', 'Schedule overnight', 'Skip'], text: 'Goal Elo gain: the next step is SPRT of the new eval, about 4 h of machine time, exclusive (nothing else runs). Run it?' });
    expect(parseComputeKey(r.poll!.key)).toEqual({ goalId: 'elo-gain', fingerprint: r.record.job!.fingerprint });
  });

  it('a compute block needs a valid job spec', async () => {
    await expect(recordBlocked(deps(), { goalId: 'elo-gain', reason: 'compute', detail: 'x' })).rejects.toThrow(/needs the job/);
    await expect(compute('elo-gain', { ...SPEC, wallMinutes: 3000 })).rejects.toThrow(/wallMinutes/);
    await expect(compute('elo-gain', { ...SPEC, ref: 'HEAD' })).rejects.toThrow(/ref/);
    await expect(compute('elo-gain', { ...SPEC, env: { X: '1' } })).rejects.toThrow(/Invalid job spec/);
    await expect(compute('elo-gain', '{not json')).rejects.toThrow(/not valid JSON/);
    expect((await compute('elo-gain', JSON.stringify(SPEC))).record.job!.spec).toMatchObject({ wallMinutes: 240, exclusive: true });
  });

  it('skip is remembered: the same job for the unchanged goal is never asked again; an edited goal is asked again', async () => {
    await compute();
    const s = await answerCompute(deps(), 'elo-gain', 'skip');
    expect(s.task).toBeNull();
    expect(readGoalsState(state).skips).toEqual([{ goalId: 'elo-gain', fingerprint: s.record.job!.fingerprint, goalHash: s.record.goalHash, at: T0.toISOString() }]);
    // Skipped: the goal is plannable again (another step, or exhausted), shown as skipped, not blocked.
    expect(view().blocked).toEqual([]);
    expect(view().skipped.map((b) => b.goalId)).toEqual(['elo-gain']);

    const again = await compute();
    expect(again).toMatchObject({ skipped: true, poll: null, record: { skipped: true } });
    // Another size of the same command on the same kind of ref is the same job: still skipped.
    expect((await compute('elo-gain', { ...SPEC, wallMinutes: 300 })).skipped).toBe(true);
    expect(questions()).toEqual([]); // the answered poll is closed

    const edited = GOALS.replace('+20 Elo', '+30 Elo');
    const asked = await compute('elo-gain', SPEC, edited);
    expect(asked).toMatchObject({ skipped: false, poll: { created: true } });
    expect(questions().map((q) => q.key)).toEqual([asked.poll!.key]);
  });
});

describe('answers', () => {
  it('run-now creates the job task once (key, labels, provenance, job spec), queues its job due now and keeps the goal blocked until it ends', async () => {
    await compute();
    const a = await answerCompute(deps(), 'elo-gain', 'run-now');
    expect(a).toMatchObject({ choice: 'run-now', created: true, task: { status: 'ready' } });
    expect(backlog.creates[0]).toMatchObject({ labels: ['job', 'goal:elo-gain'], provenance: 'user-decision', idempotencyKey: a.record.poll!.key });
    expect(backlog.creates[0]!.description).toContain('"command": "scripts/sprt.sh --games 20000"');
    // The task is a job task: its spec is on the task, so the job runner accepts it.
    expect(backlog.tasks.get(a.task!.id)!.job).toEqual({ ...SPEC, restartable: true });
    expect(activeJobOf(db, a.task!.id)).toMatchObject({ state: 'queued', not_before: null, queued_at: T0.toISOString() });
    const b = await answerCompute(deps(), 'elo-gain', 'run-now');
    expect(b).toMatchObject({ created: false, task: { id: a.task!.id } });
    expect(backlog.tasks.size).toBe(1);
    expect(jobsOfTask(db, a.task!.id)).toHaveLength(1); // answered twice, queued once
    expect(view().blocked[0]).toMatchObject({ goalId: 'elo-gain', taskId: a.task!.id, poll: { choice: 'run-now' } });
    // Recording the same job again keeps the owner's choice: no new poll.
    expect((await compute()).poll).toBeNull();
  });

  it('overnight records the next window start; an answer for an older job or a goal that is not blocked is refused', async () => {
    await compute();
    const o = await answerCompute(deps(), 'elo-gain', 'overnight');
    expect(o.record.poll).toMatchObject({ choice: 'overnight', notBefore: '2026-11-15T00:00:00.000Z' }); // 01:00 Berlin
    // The job is queued for the window: the dispatcher starts it no earlier than the window start.
    expect(activeJobOf(db, o.task!.id)).toMatchObject({ state: 'queued', not_before: '2026-11-15T00:00:00.000Z' });
    await expect(answerCompute(deps(), 'elo-gain', 'run-now', 'f'.repeat(16))).rejects.toThrow(/earlier job/);
    await expect(answerCompute(deps(), 'faster-search', 'skip')).rejects.toThrow(/not blocked on compute/);
  });

  it('a job task from an answer is a real job task: work job start accepts it once its earlier job ended', async () => {
    await compute();
    const a = await answerCompute(deps(), 'elo-gain', 'run-now');
    const job = activeJobOf(db, a.task!.id)!;
    await expect(queueJob(db, backlog, a.task!.id)).rejects.toThrow(/already has job/);
    db.exec("UPDATE jobs SET state = 'failed' WHERE id = ?", job.id);
    await expect(queueJob(db, backlog, a.task!.id, { now: T0 })).resolves.toMatchObject({ task_id: a.task!.id, state: 'queued' });
  });

  it('changing the answer moves a queued job; a skip cancels a job that has not started', async () => {
    await compute();
    const n = await answerCompute(deps(), 'elo-gain', 'run-now');
    await answerCompute(deps(), 'elo-gain', 'overnight');
    expect(jobsOfTask(db, n.task!.id)).toMatchObject([{ state: 'queued', not_before: '2026-11-15T00:00:00.000Z' }]);
    await answerCompute(deps(), 'elo-gain', 'run-now');
    expect(jobsOfTask(db, n.task!.id)).toMatchObject([{ state: 'queued', not_before: null }]);
    await answerCompute(deps(), 'elo-gain', 'skip');
    expect(jobsOfTask(db, n.task!.id)).toMatchObject([{ state: 'cancelled' }]);
    expect(activeJobOf(db, n.task!.id)).toBeNull();
    expect(backlog.tasks.get(n.task!.id)!.status).toBe('blocked');
    // The owner changes their mind again: the job is queued anew.
    await answerCompute(deps(), 'elo-gain', 'run-now');
    expect(activeJobOf(db, n.task!.id)).toMatchObject({ state: 'queued' });
    expect(backlog.tasks.get(n.task!.id)!.status).toBe('ready');
  });

  it('the overnight window: next start, inside the window, a window across midnight, another zone', () => {
    expect(nextOvernightStart(T0, '01:00-07:00', 'Europe/Berlin').toISOString()).toBe('2026-11-15T00:00:00.000Z');
    const inside = new Date('2026-11-15T02:30:00.000Z'); // 03:30 Berlin
    expect(nextOvernightStart(inside, '01:00-07:00', 'Europe/Berlin')).toBe(inside);
    const lateEvening = new Date('2026-11-14T22:30:00.000Z'); // 23:30 Berlin
    expect(nextOvernightStart(lateEvening, '22:00-06:00', 'Europe/Berlin')).toBe(lateEvening);
    expect(nextOvernightStart(T0, '22:00-06:00', 'Europe/Berlin').toISOString()).toBe('2026-11-14T21:00:00.000Z');
    expect(nextOvernightStart(T0, '01:00-07:00', 'America/New_York').toISOString()).toBe('2026-11-15T06:00:00.000Z');
  });

  it('a vote maps to its choice by option id, label or digest number', () => {
    expect(choiceOfVote('', '0')).toBe('run-now');
    expect(choiceOfVote('', '2')).toBe('skip');
    expect(choiceOfVote('', '0,1')).toBeNull();
    expect(choiceOfVote('[poll answer] Goal Elo: the next step is X. Run it?: Schedule overnight')).toBe('overnight');
    expect(choiceOfVote('Q2 3')).toBe('skip');
    expect(choiceOfVote('Q2 4 do something else')).toBeNull();
    expect(computePollText('g'.repeat(400), 'j'.repeat(400), { wallMinutes: 90, exclusive: false }).length).toBeLessThanOrEqual(300);
  });
});

describe('digest and gateway', () => {
  const dInput = (goalBlocks: DigestInput['goalBlocks']): DigestInput => ({
    now: T0, timezone: 'Europe/Berlin', key: 'digest:x', since: T0.toISOString(), items: [], tasks: [], merged: [], approvals: [], spend: null, runnable: [], goalBlocks,
  });

  it('the digest lists goals blocked on compute with the poll state, and owner/other blocks under Waiting for you', async () => {
    await compute();
    await recordBlocked(deps(), { goalId: 'faster-search', reason: 'owner', detail: 'which hardware?' });
    const text = composeDigest(dInput(digestGoalBlocks(view()))).text;
    expect(text).toContain('Waiting for you:\n- goal Faster search: blocked until you decide - which hardware?');
    expect(text).toContain('Blocked on compute:\n- goal Elo gain: SPRT of the new eval, ~4 h, exclusive - asked: Run now / Schedule overnight / Skip');

    await answerCompute(deps(), 'elo-gain', 'overnight');
    expect(composeDigest(dInput(digestGoalBlocks(view()))).text).toMatch(/- goal Elo gain: SPRT of the new eval, ~4 h, exclusive - scheduled for Sun 15 Nov 01:00 \(task-1\)/);
    await answerCompute(deps(), 'elo-gain', 'skip');
    expect(composeDigest(dInput(digestGoalBlocks(view()))).text).toContain('- goal Elo gain: SPRT of the new eval, ~4 h, exclusive - skipped by you');
  });

  it('an answer marks the held compute question answered: the digest no longer asks it, and it is never sent', async () => {
    const r = await compute();
    // An unrelated question and another goal's compute poll stay open.
    db.exec("INSERT INTO outbox (dedup_key, kind, text, created_at, attempts) VALUES ('question:x:1', 'question', 'Pages or Netlify?', ?, 0)", T0.toISOString());
    const other = await compute('faster-search');
    const asked = () => composeDigest({ ...dInput([]), items: questions() }).text;
    expect(asked()).toContain('Run it?');
    for (const choice of ['overnight', 'skip'] as const) {
      await compute();
      await answerCompute(deps(), 'elo-gain', choice);
      const row = db.get<{ answered_at: string | null; delivered_at: string | null }>('SELECT answered_at, delivered_at FROM outbox WHERE dedup_key = ?', r.poll!.key);
      expect(row).toEqual({ answered_at: T0.toISOString(), delivered_at: T0.toISOString() });
      expect(questions().map((q) => q.key)).toEqual(['question:x:1', other.poll!.key]);
      expect(pending(db, {}, () => later(48)).map((q) => q.key)).not.toContain(r.poll!.key);
    }
    expect(asked()).toContain('Goal Faster search');
    expect(asked()).not.toContain('Goal Elo gain');
  });

  it('the gateway applies a vote on a compute poll before forwarding it; other polls are untouched', async () => {
    cfg.coordinator = { ...cfg.coordinator, sessions: { enabled: true } };
    const r = await compute();
    db.exec("INSERT INTO tg_messages (message_id, outbox_key, session, sent_at) VALUES (700, ?, NULL, ?)", r.poll!.key, T0.toISOString());
    const applied: [string, ComputeChoice][] = [];
    const g: GatewayDeps = {
      db, state, config: async () => cfg, knownTasks: async () => [], log: () => undefined, now: () => T0,
      sender: { send: async () => 1, sendPoll: async () => ({ messageId: 2, pollId: 'p' }) },
      computeAnswer: async (key, choice) => { applied.push([key, choice]); },
    };
    await routeInbound(g, { content: '[poll answer] Goal Elo gain …: Schedule overnight', meta: { chat_id: '1', poll_id: 'p1', option_ids: '1', message_id: '700', reply_to_message_id: '700' } });
    expect(applied).toEqual([[r.poll!.key, 'overnight']]);
    db.exec("INSERT INTO outbox (dedup_key, kind, text, created_at, attempts, options_json) VALUES ('question:x:1', 'question', 'Pages or Netlify?', ?, 0, '[\"Pages\",\"Netlify\"]')", T0.toISOString());
    db.exec("INSERT INTO tg_messages (message_id, outbox_key, session, sent_at) VALUES (701, 'question:x:1', NULL, ?)", T0.toISOString());
    await routeInbound(g, { content: '[poll answer] Pages or Netlify?: Pages', meta: { chat_id: '1', poll_id: 'p2', option_ids: '0', message_id: '701', reply_to_message_id: '701' } });
    expect(applied).toHaveLength(1);
  });
});

it('goalHashOf changes with the goal text and status', () => {
  const g = { id: 'a', title: 'A', status: 'open' as const, body: 'x' };
  expect(goalHashOf(g)).not.toBe(goalHashOf({ ...g, body: 'y' }));
  expect(goalHashOf(g)).not.toBe(goalHashOf({ ...g, status: 'paused' }));
});
