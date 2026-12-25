// The Telegram gateway (docs/design/autonomy.md Decision 7): owner messages routed without a model, due items sent as
// threaded replies and polls, the sessions index, topics and handovers.
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Task, TaskStatus } from '../../src/backlog/types.js';
import type { MinionsConfig } from '../../src/config/schema.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { hostHardeningFromEnv, isGatewayLaunch } from '../../src/runtime/coordinator.js';
import { BUDGET_USAGE, DASHBOARD_USAGE, deliverDue, formatSessionsIndex, GATEWAY_COMMANDS, handoverSession, parseBudgetCommand, parseDashboardCommand, routeInbound, sessionsIndex, setSessionTopic, writeSessionsIndex, type GatewayDeps } from '../../src/runtime/gateway.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { GENERAL_SESSION_NOTE, THREAD_SESSION_NOTE, withSessionKey } from '../../src/runtime/router-prompt.js';
import { buildSessionCommand, TASK_SESSION_NOTE } from '../../src/runtime/sessions.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { getSession, pendingInbox } from '../../src/runtime/session-store.js';
import { readJournal, withControl } from '../../src/runtime/control.js';
import { outboundChunks } from '../../packages/telegram-channel/src/index.js';
import { defaults } from '../helpers.js';
import { tmp } from './fixtures.js';

let db: RuntimeDb;
let state: string;
beforeEach(() => { state = tmp('minions-gateway-'); db = new RuntimeDb(join(state, 'minions.db')); });
afterEach(() => db.close());

const cfg = (): MinionsConfig => defaults();
const T0 = new Date('2026-10-31T10:00:00.000Z');
const at = (min: number) => new Date(T0.getTime() + min * 60_000);

function gateway(now = T0, o: { failSend?: boolean; failPoll?: boolean; config?: () => MinionsConfig } = {}) {
  const sent: { kind: 'text' | 'poll'; text: string; replyTo: number | null | undefined; options?: string[]; multiple?: boolean }[] = [];
  let next = 500;
  const d: GatewayDeps = {
    db, state, config: async () => (o.config ?? cfg)(), knownTasks: async () => ['task-7'], log: () => undefined, now: () => now,
    sender: {
      send: async ({ text, replyTo }) => { if (o.failSend) throw new Error('network down'); sent.push({ kind: 'text', text, replyTo }); return next++; },
      sendPoll: async ({ question, options, multiple, replyTo }) => { if (o.failPoll) throw new Error('poll refused'); sent.push({ kind: 'poll', text: question, replyTo, options, ...(multiple !== undefined ? { multiple } : {}) }); return { messageId: next++, pollId: 'p1' }; },
    },
  };
  return { d, sent };
}
const msg = (text: string, meta: Record<string, string>) => ({ content: text, meta: { chat_id: '1', ...meta } });

describe('gateway: inbound', () => {
  it('a top-level message opens a thread session; a reply to its answer stays there; a task id goes to the task session', async () => {
    const { d } = gateway();
    expect(await routeInbound(d, msg('set up docs', { message_id: '100' }))).toEqual({ key: 'thread:100', rule: 'thread' });
    expect(getSession(db, 'thread:100')).toMatchObject({ status: 'open' });
    enqueue(db, { key: 'status:thread:100:1', kind: 'status', text: 'On it.', session: 'thread:100' }, () => at(1));
    const out = gateway(at(1));
    await deliverDue(out.d);
    expect(out.sent).toEqual([{ kind: 'text', text: 'On it.', replyTo: 100 }]);
    expect(await routeInbound(d, msg('use mkdocs', { message_id: '102', reply_to_message_id: '500', reply_to_text: 'On it.' }))).toEqual({ key: 'thread:100', rule: 'reply' });
    expect(pendingInbox(db, 'thread:100').map((m) => m.text)).toEqual(['set up docs', '(in reply to: "On it.")\nuse mkdocs']);
    expect(await routeInbound(d, msg('how is task-7?', { message_id: '103' }))).toEqual({ key: 'task:task-7', rule: 'task' });
  });

  it('a downloaded owner photo reaches the session as its saved path, then the caption (task-176)', async () => {
    const { d } = gateway();
    const content = '(photo saved: /home/node/.claude/channels/telegram/inbox/300-photo.jpg)\nwhat is this error?';
    expect(await routeInbound(d, msg(content, { message_id: '300', attachment_kind: 'photo', attachment_file_id: 'F' }))).toEqual({ key: 'thread:300', rule: 'thread' });
    expect(pendingInbox(db, 'thread:300').map((m) => m.text)).toEqual([content]);
  });

  it('a question with options goes out as a poll in its thread; the vote routes back and answers it', async () => {
    const { d } = gateway();
    await routeInbound(d, msg('which host?', { message_id: '200' }));
    enqueue(db, { key: 'question:thread:200:1', kind: 'question', text: 'Where should the docs live?', session: 'thread:200', options: ['Pages', 'Netlify'] }, () => at(1));
    const out = gateway(at(1));
    await deliverDue(out.d);
    expect(out.sent).toEqual([{ kind: 'poll', text: 'Where should the docs live?', replyTo: 200, options: ['Pages', 'Netlify', 'Other'] }]);
    expect(await routeInbound(d, msg('[poll answer] Where should the docs live?: Netlify', { poll_id: 'p1', message_id: '500', reply_to_message_id: '500' }))).toEqual({ key: 'thread:200', rule: 'reply' });
    expect(db.get<{ answered_at: string | null }>("SELECT answered_at FROM outbox WHERE dedup_key = 'question:thread:200:1'")?.answered_at).not.toBeNull();
    expect(getSession(db, 'thread:500')).toBeNull();
  });

  it('/sessions answers with the index, and a failed send stops the round for a retry', async () => {
    const { d, sent } = gateway();
    await routeInbound(d, msg('first topic', { message_id: '300' }));
    expect(await routeInbound(d, msg('/sessions', { message_id: '301' }))).toEqual({ command: 'sessions' });
    expect(sent[0]!.text).toContain('thread:300 [open] "first topic"');
    enqueue(db, { key: 'status:thread:300:1', kind: 'status', text: 'x', session: 'thread:300' }, () => at(1));
    const down = gateway(at(1), { failSend: true });
    expect(await deliverDue(down.d)).toEqual({ sent: [], failed: 'status:thread:300:1' });
    expect(db.get<{ attempts: number }>("SELECT attempts FROM outbox WHERE dedup_key = 'status:thread:300:1'")?.attempts).toBe(1);
  });
});

describe('gateway: multi-choice polls and split texts (task-175)', () => {
  it('a question enqueued with multiple goes out with multiple: true; without it the poll is sent as before', async () => {
    enqueue(db, { key: 'question:general:m', kind: 'question', session: 'general', text: 'Which audits?', options: ['a', 'b', 'c'], multiple: true }, () => at(1));
    enqueue(db, { key: 'question:general:s', kind: 'question', session: 'general', text: 'Which host?', options: ['x', 'y'] }, () => at(2));
    const out = gateway(at(3));
    await deliverDue(out.d);
    expect(out.sent).toEqual([
      { kind: 'poll', text: 'Which audits?', replyTo: null, options: ['a', 'b', 'c', 'Other'], multiple: true },
      { kind: 'poll', text: 'Which host?', replyTo: 500, options: ['x', 'y', 'Other'] },
    ]);
  });

  it('a several-answer vote reaches the asking session as one "[poll answer] q: a; b" message', async () => {
    const { d } = gateway();
    await routeInbound(d, msg('audit please', { message_id: '200' }));
    enqueue(db, { key: 'question:thread:200:m', kind: 'question', session: 'thread:200', text: 'Which audits?', options: ['a', 'b', 'c'], multiple: true }, () => at(1));
    await deliverDue(gateway(at(1)).d);
    expect(await routeInbound(d, msg('[poll answer] Which audits?: a; c', { poll_id: 'p1', option_ids: '0,2', message_id: '500', reply_to_message_id: '500' }))).toEqual({ key: 'thread:200', rule: 'reply' });
    expect(pendingInbox(db, 'thread:200').at(-1)!.text).toContain('[poll answer] Which audits?: a; c');
  });

  it('a sender that split a text records every chunk, so a reply to an earlier chunk routes back; the thread goes on under the last', async () => {
    const { d } = gateway();
    await routeInbound(d, msg('long report please', { message_id: '100' }));
    enqueue(db, { key: 'status:thread:100:long', kind: 'status', text: 'part one\n\npart two', session: 'thread:100' }, () => at(1));
    const out = gateway(at(1));
    const chunks: { replyTo: number | null | undefined }[] = [];
    out.d.sender.sendChunks = async ({ replyTo }) => { chunks.push({ replyTo }); return [700, 701]; };
    expect(await deliverDue(out.d)).toEqual({ sent: ['status:thread:100:long'], failed: null });
    expect(chunks).toEqual([{ replyTo: 100 }]);
    expect(db.all<{ message_id: number }>("SELECT message_id FROM tg_messages WHERE outbox_key = 'status:thread:100:long' ORDER BY id").map((r) => r.message_id)).toEqual([700, 701]);
    enqueue(db, { key: 'status:thread:100:next', kind: 'status', text: 'next', session: 'thread:100' }, () => at(2));
    const after = gateway(at(2));
    await deliverDue(after.d);
    expect(after.sent).toEqual([{ kind: 'text', text: 'next', replyTo: 701 }]);
    expect(await routeInbound(d, msg('about part one', { message_id: '102', reply_to_message_id: '700' }))).toEqual({ key: 'thread:100', rule: 'reply' });
  });
});

describe('gateway: every question is a poll (task-185)', () => {
  const routineCfg = (): MinionsConfig => ({ ...cfg(), routine: { enabled: true, timezone: 'UTC' } });
  const row = (key: string) => db.get<{ delivered_at: string | null; attempts: number; answered_at: string | null }>('SELECT delivered_at, attempts, answered_at FROM outbox WHERE dedup_key = ?', key)!;
  const recorded = (key: string) => db.all<{ message_id: number }>('SELECT message_id FROM tg_messages WHERE outbox_key = ?', key).map((r) => r.message_id);
  const seed = () => {
    enqueue(db, { key: 'question:task:task-7:1', kind: 'question', taskId: 'task-7', session: 'task:task-7', text: 'Which schema?', options: ['Postgres', 'SQLite'] }, () => at(-60));
    enqueue(db, { key: 'question:thread:200:1', kind: 'question', session: 'thread:200', text: 'Where should the docs live?\n1. Pages (recommended)\n2. Netlify' }, () => at(-50));
    enqueue(db, { key: 'feature:x', kind: 'feature', text: 'Shipped the login form' }, () => at(-40));
  };

  it('with the routine on, every item goes out on the next round, oldest first, each question as a poll; the vote routes back', async () => {
    seed();
    const { d, sent } = gateway(T0, { config: routineCfg });
    expect(await deliverDue(d)).toEqual({ sent: ['question:task:task-7:1', 'question:thread:200:1', 'feature:x'], failed: null });
    expect(sent).toEqual([
      { kind: 'poll', text: 'Which schema?', replyTo: null, options: ['Postgres', 'SQLite', 'Other'] },
      { kind: 'poll', text: 'Where should the docs live?', replyTo: null, options: ['Pages (recommended)', 'Netlify', 'Other'] },
      { kind: 'text', text: 'Shipped the login form', replyTo: null },
    ]);
    expect(recorded('question:thread:200:1')).toEqual([501]);
    // Voting "Other" on the second poll reaches its session as a poll answer and answers that question.
    expect(await routeInbound(d, msg('[poll answer] Where should the docs live?: Other', { poll_id: 'p1', message_id: '501', reply_to_message_id: '501' }))).toEqual({ key: 'thread:200', rule: 'reply' });
    expect(row('question:thread:200:1').answered_at).not.toBeNull();
    expect(row('question:task:task-7:1').answered_at).toBeNull();
    // Nothing is sent twice or added on a later round, a day on included.
    for (const later of [at(1), at(24 * 60)]) expect(await deliverDue(gateway(later, { config: routineCfg }).d)).toEqual({ sent: [], failed: null });
  });

  it('a failed poll leaves its question pending and stops the round; the next one sends the rest', async () => {
    seed();
    expect(await deliverDue(gateway(T0, { failPoll: true }).d)).toEqual({ sent: [], failed: 'question:task:task-7:1' });
    expect(row('question:task:task-7:1')).toMatchObject({ delivered_at: null, attempts: 1 });
    expect(row('question:thread:200:1')).toMatchObject({ delivered_at: null, attempts: 0 });
    expect(await deliverDue(gateway(at(5)).d)).toEqual({ sent: ['question:task:task-7:1', 'question:thread:200:1', 'feature:x'], failed: null });
  });

  it('the compute poll keeps its three choices and applies a vote without a model turn; a bare number answers it too', async () => {
    const compute = (key: string) => enqueue(db, { key, kind: 'question', session: 'general', text: 'Goal Speed: run Benchmark (~3 h)?', options: ['Run now', 'Schedule overnight', 'Skip'] }, () => at(-30));
    compute('compute:g1:abc.12345678');
    const { d, sent } = gateway(T0, { config: routineCfg });
    const applied: [string, string][] = [];
    d.computeAnswer = async (key, choice) => { applied.push([key, choice]); };
    await deliverDue(d);
    expect(sent).toEqual([{ kind: 'poll', text: 'Goal Speed: run Benchmark (~3 h)?', replyTo: null, options: ['Run now', 'Schedule overnight', 'Skip'] }]);
    const pollId = String(recorded('compute:g1:abc.12345678')[0]!);
    await routeInbound(d, msg('[poll answer] Goal Speed: run Benchmark (~3 h)?: Schedule overnight', { poll_id: 'p1', option_ids: '1', message_id: pollId, reply_to_message_id: pollId }));
    expect(applied).toEqual([['compute:g1:abc.12345678', 'overnight']]);
    compute('compute:g2:abc.12345678');
    await deliverDue(d);
    expect(await routeInbound(d, msg('3', { message_id: '900' }))).toEqual({ key: 'general', rule: 'question' });
    expect(applied.at(-1)).toEqual(['compute:g2:abc.12345678', 'skip']);
  });

  it('a text-only question with option lines goes out as a poll; one without options as text', async () => {
    enqueue(db, { key: 'question:thread:300:1', kind: 'question', session: 'thread:300', text: 'Deploy now?\n- Yes (recommended)\n- No' }, () => at(-1));
    enqueue(db, { key: 'question:thread:300:2', kind: 'question', session: 'thread:300', text: 'What should the docs site be called?' }, () => at(-1));
    const { d, sent } = gateway();
    await deliverDue(d);
    expect(sent).toEqual([
      { kind: 'poll', text: 'Deploy now?', replyTo: null, options: ['Yes (recommended)', 'No', 'Other'] },
      { kind: 'text', text: 'What should the docs site be called?', replyTo: 500 }, // the thread's first message
    ]);
  });
});

describe('gateway: /budget', () => {
  it('parses show, day and task with an amount or off; anything else is usage', () => {
    expect(parseBudgetCommand('/budget')).toEqual({ kind: 'show' });
    expect(parseBudgetCommand(' /budget@minions_bot ')).toEqual({ kind: 'show' });
    expect(parseBudgetCommand('/budget day 25')).toEqual({ kind: 'set', key: 'dailyUsd', usd: 25 });
    expect(parseBudgetCommand('/budget daily $7.5')).toEqual({ kind: 'set', key: 'dailyUsd', usd: 7.5 });
    expect(parseBudgetCommand('/budget task off')).toEqual({ kind: 'off', which: 'task' });
    expect(parseBudgetCommand('/budget day 20M')).toEqual({ kind: 'set-tokens', key: 'dailyTokens', tokens: 20_000_000 });
    expect(parseBudgetCommand('/budget day 1.5m tokens')).toEqual({ kind: 'set-tokens', key: 'dailyTokens', tokens: 1_500_000 });
    expect(parseBudgetCommand('/budget task 500k')).toEqual({ kind: 'set-tokens', key: 'taskTokens', tokens: 500_000 });
    expect(parseBudgetCommand('/budget task 4000000 tokens')).toEqual({ kind: 'set-tokens', key: 'taskTokens', tokens: 4_000_000 });
    expect(parseBudgetCommand('/budget task 0 tokens')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget task 5 dollars')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget day 1 2 3')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget task 0')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget task -3')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget week 5')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budget day')).toMatchObject({ kind: 'usage' });
    expect(parseBudgetCommand('/budgets')).toBeNull();
    expect(parseBudgetCommand('raise the /budget day 50')).toBeNull();
    expect(parseBudgetCommand('(edited) /budget day 50')).toBeNull();
  });

  const budgetGateway = (owner: string | null) => {
    const g = gateway();
    g.d.controlBase = async () => cfg();
    g.d.billing = 'api-key';
    if (owner !== null) g.d.isOwner = async (id) => id === owner;
    return g;
  };

  it('the paired owner changes a cap: written to the control overlay as the owner, confirmed, never routed to a session', async () => {
    const { d, sent } = budgetGateway('42');
    expect(await routeInbound(d, msg('/budget day 20', { message_id: '700', user_id: '42' }))).toEqual({ command: 'budget' });
    expect(sent[0]).toMatchObject({ kind: 'text', replyTo: 700 });
    expect(sent[0]!.text).toMatch(/^Daily cap set to \$20 \(control revision 1; applies to the next claim\)\.\nToday \(Europe\/Berlin\): ~\$0\.00 est\. \(0 tok\) of daily cap \$20\.\nPer-task cap: off\./);
    expect(withControl(cfg(), state).budgets).toEqual({ dailyUsd: 20, taskUsd: null });
    expect(readJournal(state)[0]).toMatchObject({ actor: 'owner (telegram)', keys: ['budgets.dailyUsd'] });
    expect(getSession(db, 'thread:700')).toBeNull();
    await routeInbound(d, msg('/budget day off', { message_id: '701', user_id: '42' }));
    expect(withControl(cfg(), state).budgets.dailyUsd).toBeNull();
    await routeInbound(d, msg('/budget', { message_id: '702', user_id: '42' }));
    expect(sent[2]!.text).toContain('of daily cap off');
  });

  it('token caps: the owner sets them in tokens on a subscription, the summary says they are enforced, off clears both', async () => {
    const { d, sent } = budgetGateway('42');
    d.billing = 'subscription';
    await routeInbound(d, msg('/budget day 20M', { message_id: '720', user_id: '42' }));
    expect(sent[0]!.text).toMatch(/^Daily token cap set to 20M tokens \(control revision 1; applies to the next claim\)\.\nToday \(Europe\/Berlin\): ~\$0\.00 est\. \(0 tok\) of daily caps 20M tokens, off\.\nPer-task caps: off, off\.\nToken caps are enforced; USD caps are not/);
    await routeInbound(d, msg('/budget task 4M', { message_id: '721', user_id: '42' }));
    expect(withControl(cfg(), state).budgets).toEqual({ dailyUsd: null, taskUsd: null, dailyTokens: 20_000_000, taskTokens: 4_000_000 });
    expect(readJournal(state).map((e) => e.keys)).toEqual([['budgets.dailyTokens'], ['budgets.taskTokens']]);
    await routeInbound(d, msg('/budget task off', { message_id: '723', user_id: '42' }));
    expect(sent[2]!.text).toMatch(/^Per-task caps set to off/);
    expect(withControl(cfg(), state).budgets).toMatchObject({ taskUsd: null, taskTokens: null, dailyTokens: 20_000_000 });
    // No token cap on a subscription: the summary points at token caps.
    await routeInbound(d, msg('/budget day off', { message_id: '724', user_id: '42' }));
    await routeInbound(d, msg('/budget', { message_id: '725', user_id: '42' }));
    expect(sent.at(-1)!.text).toContain('Not enforced: this runtime uses a Claude subscription');
    expect(sent.at(-1)!.text).toContain('Set token caps instead, e.g. /budget day 20M.');
  });

  it('a bare or $ amount on a subscription changes nothing and names the token form; with API-key billing it is USD', async () => {
    const { d, sent } = budgetGateway('42');
    d.billing = 'subscription';
    const ask = async (text: string) => { await routeInbound(d, msg(text, { message_id: '730', user_id: '42' })); return sent.at(-1)!.text; };
    expect(await ask('/budget day 50')).toBe(`Nothing changed. Did you mean /budget day 50M (tokens)? USD caps are not enforced on a subscription. ${BUDGET_USAGE}`);
    expect(await ask('/budget task $4')).toContain('Did you mean /budget task 4M (tokens)?');
    expect(await ask('/budget task 4000000')).toContain('Did you mean /budget task 4000000 tokens?');
    expect(readJournal(state)).toEqual([]);
    expect(await ask('/budget day 50M')).toMatch(/^Daily token cap set to 50M tokens/);
    expect(withControl(cfg(), state).budgets).toMatchObject({ dailyUsd: null, dailyTokens: 50_000_000 });
    d.billing = 'api-key';
    expect(await ask('/budget day $50')).toMatch(/^Daily cap set to \$50 /);
    expect(withControl(cfg(), state).budgets).toMatchObject({ dailyUsd: 50, dailyTokens: 50_000_000 });
  });

  it('refuses a change from anyone but the paired owner (or without an owner check), and a poll vote is never a command', async () => {
    for (const [owner, user] of [['42', '43'], [null, '42']] as const) {
      const { d, sent } = budgetGateway(owner);
      expect(await routeInbound(d, msg('/budget task 1', { message_id: '710', user_id: user }))).toEqual({ command: 'budget' });
      expect(sent[0]!.text).toBe('Only the paired owner changes the budget.');
      expect(readJournal(state)).toEqual([]);
    }
    const { d, sent } = budgetGateway('42');
    await routeInbound(d, msg('/budget week 3', { message_id: '711', user_id: '42' }));
    expect(sent[0]!.text).toBe(`unknown cap "week". ${BUDGET_USAGE}`);
    expect(await routeInbound(d, msg('/budget day 999', { poll_id: 'p9', message_id: '712', user_id: '42' }))).not.toEqual({ command: 'budget' });
    expect(readJournal(state)).toEqual([]);
  });
});

describe('gateway: /dashboard', () => {
  const task = (id: number, status: TaskStatus, title = `Title of ${id}`) => ({ id: `task-${id}`, title, status }) as Task;
  /** A finished lease per task; a higher id ended later. */
  const lease = (id: number) => db.exec(`INSERT INTO leases (id, task_id, role, attempt, holder, config_revision, started_at, ended_at, status)
    VALUES (?, ?, 'engineer', 1, 'dispatcher', 1, ?, ?, 'completed')`, `lease-${id}`, `task-${id}`, at(-200 + id).toISOString(), at(-190 + id).toISOString());
  const ask = async (text: string, tasks: Task[] | null, deps: Partial<GatewayDeps> = {}) => {
    const { d, sent } = gateway();
    expect(await routeInbound({ ...d, tasks: async () => tasks, ...deps }, msg(text, { message_id: '800' }))).toEqual({ command: 'dashboard' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ kind: 'text', replyTo: 800 });
    return sent[0]!.text;
  };
  /** The lines inside the reply's only fenced block. */
  const blockLines = (text: string) => {
    const lines = text.split('\n');
    expect([lines[0], lines.at(-1)]).toEqual(['```', '```']);
    const inner = lines.slice(1, -1);
    for (const l of inner) expect(l).toMatch(/^[\x20-\x5f\x61-\x7e]{0,40}$/); // printable ASCII, no backtick
    return inner;
  };
  const shown = (lines: string[]) => lines.filter((l) => /^task-\d+ /.test(l)).map((l) => l.split(' ')[0]);

  it('parses the bot suffix and the recent-task count, capped at 20', () => {
    expect(parseDashboardCommand('/dashboard')).toEqual({ recent: 5 });
    expect(parseDashboardCommand('/dashboard 3')).toEqual({ recent: 3 });
    expect(parseDashboardCommand(' /dashboard@minions_bot ')).toEqual({ recent: 5 });
    expect(parseDashboardCommand('/dashboard@minions_bot 500')).toEqual({ recent: 20 });
    expect(parseDashboardCommand('/dashboard all')).toEqual({ recent: null });
    expect(parseDashboardCommand('/dashboards')).toBeNull();
    expect(parseDashboardCommand('show the /dashboard')).toBeNull();
    expect(GATEWAY_COMMANDS.map((c) => c.command)).toContain('dashboard');
  });

  it('replies in the thread with one fenced ASCII block of at most 40 columns; N sets the finished tasks; no session is opened', async () => {
    const tasks = [task(1, 'reviewing', 'Дашборд ▶ with ```fences``` and a title well past any column'), ...[2, 3, 4, 5, 6, 7, 8].map((i) => task(i, 'done'))];
    for (const t of tasks) lease(Number(t.id.slice(5)));
    expect(shown(blockLines(await ask('/dashboard', tasks)))).toEqual(['task-1', 'task-8', 'task-7', 'task-6', 'task-5', 'task-4']);
    const two = await ask('/dashboard 2', tasks);
    expect(shown(blockLines(two))).toEqual(['task-1', 'task-8', 'task-7']);
    expect(two).not.toContain('(cut:');
    expect(db.all('SELECT key FROM sessions')).toEqual([]);
  });

  it('drops the oldest finished tasks, never one in flight, until the block fits one message, and says how many', async () => {
    const title = '&<>'.repeat(20); // longer once escaped for Telegram's HTML
    const tasks = Array.from({ length: 28 }, (_, i) => task(i + 1, i < 8 ? 'reviewing' : 'done', title));
    for (let i = 1; i <= 28; i++) lease(i);
    const text = await ask('/dashboard 20', tasks);
    const lines = blockLines(text);
    const ids = shown(lines);
    const kept = ids.length - 8;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(20);
    expect(ids).toEqual([8, 7, 6, 5, 4, 3, 2, 1, ...Array.from({ length: kept }, (_, i) => 28 - i)].map((i) => `task-${i}`));
    expect(lines.at(-1)).toBe(`(cut: ${20 - kept} recent tasks not shown)`);
    expect(lines.join('\n')).toContain(`shown: ${8 + kept} tasks`);
    const chunks = outboundChunks(text, null, true, true);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.html!.length).toBeLessThanOrEqual(4096);
  });

  it('when the tasks in flight alone are too long, all of them stay and the sender splits the block', async () => {
    const tasks = Array.from({ length: 50 }, (_, i) => task(i + 1, i < 45 ? 'reviewing' : 'done'));
    for (let i = 1; i <= 50; i++) lease(i);
    const text = await ask('/dashboard', tasks);
    const lines = blockLines(text);
    expect(shown(lines)).toHaveLength(45);
    expect(lines.at(-1)).toBe('(cut: 5 recent tasks not shown)');
    for (const c of outboundChunks(text, null, true, true)) expect(c.html!.length).toBeLessThanOrEqual(4096);
  });

  it('masks secret values, also one the column would cut, and credential shapes', async () => {
    const secret = 'plain-owner-value-longer-than-one-column-of-the-block';
    const text = await ask('/dashboard', [task(1, 'reviewing', `Use ${secret}`), task(2, 'reviewing', 'password: hunter2')], { secretValues: async () => [secret] });
    expect(text).toContain('Use [REDACTED]');
    expect(text).not.toContain('plain-owner');
    expect(text).not.toContain('hunter2');
  });

  it('answers a bad count with the usage and an unreadable backlog with a note', async () => {
    expect(await ask('/dashboard all', [])).toBe(DASHBOARD_USAGE);
    expect(await ask('/dashboard', null)).toBe('The dashboard is unavailable: the backlog cannot be read.');
  });
});

describe('gateway: /update', () => {
  it('starts the updater for the paired owner only, answers in the thread, and never reaches a session', async () => {
    const { d, sent } = gateway();
    let starts = 0;
    d.isOwner = async (id) => id === '42';
    d.startUpdate = async () => { starts++; return 'Update started.'; };
    const ask = async (text: string, meta: Record<string, string> = {}) => { const r = await routeInbound(d, msg(text, { message_id: '800', user_id: '42', ...meta })); return { r, text: sent.at(-1)?.text }; };
    expect(await ask('/update')).toEqual({ r: { command: 'update' }, text: 'Update started.' });
    expect(await ask(' /update@minions_bot ')).toMatchObject({ text: 'Update started.' });
    expect(sent[0]).toMatchObject({ replyTo: 800 });
    expect(starts).toBe(2);
    expect(await ask('/update', { user_id: '43' })).toMatchObject({ text: 'Only the paired owner updates minions.' });
    expect(await ask('/update the readme')).toMatchObject({ r: { command: 'update' }, text: expect.stringContaining('Nothing started.') });
    expect(getSession(db, 'thread:800')).toBeNull();
    // A poll option is the coordinator's text, an edit and a mention are no command.
    for (const [text, meta] of [['/update', { poll_id: 'p' }], ['(edited) /update', {}], ['send /update', {}], ['/updates', {}]] as const) {
      expect((await ask(text, meta)).r).not.toEqual({ command: 'update' });
    }
    expect(starts).toBe(2);
    d.startUpdate = async () => { throw new Error('no space left'); };
    expect(await ask('/update')).toMatchObject({ text: 'The update did not start: no space left' });
    delete d.isOwner;
    expect(await ask('/update')).toMatchObject({ text: 'Only the paired owner updates minions.' });
    expect(GATEWAY_COMMANDS.map((c) => c.command)).toContain('update');
  });
});

describe('gateway: sessions index, topics and handover', () => {
  it('a thread session that continues another hands its messages and thread over, then closes', async () => {
    const { d } = gateway();
    await routeInbound(d, msg('build the docs site', { message_id: '400' }));
    setSessionTopic(db, 'thread:400', 'docs site with mkdocs');
    await routeInbound(d, msg('also add a dark theme to the docs', { message_id: '410' }));
    expect(formatSessionsIndex(sessionsIndex(db, at(1)))).toContain('thread:400 [open] docs site with mkdocs');

    expect(handoverSession(db, cfg(), { from: 'thread:410', to: 'thread:400', state, now: at(2) })).toEqual({ from: 'thread:410', to: 'thread:400', messages: 1 });
    expect(getSession(db, 'thread:410')).toMatchObject({ status: 'closed' });
    expect(pendingInbox(db, 'thread:400').at(-1)!.text).toMatch(/thread:410 found it continues this session\)\nalso add a dark theme/);
    // The owner's next reply in the handed-over thread reaches the session it went to.
    expect(await routeInbound(d, msg('and a logo', { message_id: '411', reply_to_message_id: '410' }))).toEqual({ key: 'thread:400', rule: 'reply' });

    expect(() => handoverSession(db, cfg(), { from: 'thread:400', to: 'thread:400', state })).toThrow(/itself/);
    expect(() => handoverSession(db, cfg(), { from: 'general', to: 'thread:400', state })).toThrow(/Only a thread/);
    expect(() => handoverSession(db, cfg(), { from: 'thread:400', to: 'thread:999', state })).toThrow(/No session/);
    const file = await writeSessionsIndex(db, state, at(3));
    expect(readFileSync(file, 'utf8')).toContain('thread:410 [closed]');
  });

  it('the index shows each session\'s tokens and estimated cost, a task session\'s workers, and a total', async () => {
    const { d } = gateway();
    await routeInbound(d, msg('cost me', { message_id: '500' }));
    const usage = (data: Record<string, unknown>, taskId: string | null = null) => db.addEvent('usage', taskId, data);
    // Two claude sessions of thread:500 (a reset): both count. Components are weighted (cache read 0.1x, write 1.25x, output 5x).
    usage({ key: 'session:s1', scope: 'session', session: 's1', sessionKey: 'thread:500', tokens: 100_000, model: 'claude-opus-5-5', source: 'transcript', components: { input: 0, cacheRead: 100_000, cacheWrite: 0, output: 0 } });
    usage({ key: 'session:s2', scope: 'session', session: 's2', sessionKey: 'thread:500', tokens: 20_000, model: 'claude-opus-5-5', source: 'transcript', components: { input: 0, cacheRead: 0, cacheWrite: 20_000, output: 0 } });
    db.exec("INSERT INTO sessions (key, kind, claude_session_id, status, model, config_dir, opened_at, resumes) VALUES ('task:task-7', 'task', NULL, 'open', NULL, '/x', ?, 0)", T0.toISOString());
    usage({ key: 'lease:l1', scope: 'lease', leaseId: 'l1', role: 'engineer', attempt: 1, tokens: 1_000_000, model: 'claude-sonnet-5-5', source: 'record' }, 'task-7');
    const idx = sessionsIndex(db, at(1), 'api-key');
    expect(idx.find((e) => e.key === 'thread:500')!.spend).toEqual({ tokens: 120_000, usd: 0.18, workerTokens: 0, workerUsd: 0 });
    expect(idx.find((e) => e.key === 'task:task-7')!.spend).toMatchObject({ tokens: 0, workerTokens: 1_000_000, workerUsd: 3 });
    const text = formatSessionsIndex(idx);
    expect(text).toContain('thread:500 [open] "cost me" · 120k tok ~$0.18');
    expect(text).toContain('+ workers 1.0M tok ~$3.00');
    expect(text).toMatch(/Total: 1\.1M tok ~\$3\.18/);
    // A subscription: tokens only.
    expect(formatSessionsIndex(sessionsIndex(db, at(1), 'subscription'))).toContain('thread:500 [open] "cost me" · 120k tok ·');
  });

  it('the gateway replaces the router only with the minions channel server', () => {
    expect(isGatewayLaunch({ enabled: true, server: 'minions' })).toBe(true);
    expect(isGatewayLaunch({ enabled: true, server: 'official' })).toBe(false);
    expect(isGatewayLaunch({ enabled: false, server: 'minions' })).toBe(false);
  });
});

describe('gateway: files after the text (task-177)', () => {
  type Sent = { kind: 'text' | 'photo' | 'document'; text: string; replyTo: number | null | undefined };
  /** A sender that records texts and files; uploads of `failUpload` names throw. */
  function filesGateway(now: Date, o: { failUpload?: string[]; config?: () => MinionsConfig; noSendFile?: boolean } = {}) {
    const sent: Sent[] = [];
    const logs: string[] = [];
    let next = 500;
    const d: GatewayDeps = {
      db, state, config: async () => (o.config ?? cfg)(), knownTasks: async () => [], log: (l) => logs.push(l), now: () => now,
      fileRoots: { allowed: [realpathSync(state)], denied: [] },
      sender: {
        send: async ({ text, replyTo }) => { sent.push({ kind: 'text', text, replyTo }); return next++; },
        sendPoll: async () => { throw new Error('no polls here'); },
        ...(o.noSendFile ? {} : {
          sendFile: async ({ path, photo, replyTo }: { path: string; photo: boolean; replyTo?: number | null }) => {
            if (o.failUpload?.includes(basename(path))) throw new Error('Telegram Bot API sendDocument returned 400: Bad Request: file is empty');
            sent.push({ kind: photo ? 'photo' : 'document', text: basename(path), replyTo }); return next++;
          },
        }),
      },
    };
    return { d, sent, logs };
  }
  const file = (name: string, bytes = 'x') => { const p = join(realpathSync(state), name); writeFileSync(p, bytes); return p; };
  const recorded = (key: string) => db.all<{ message_id: number }>('SELECT message_id FROM tg_messages WHERE outbox_key = ? ORDER BY id', key).map((r) => r.message_id);
  const row = (key: string) => db.get<{ delivered_at: string | null; attempts: number; last_error: string | null }>('SELECT delivered_at, attempts, last_error FROM outbox WHERE dedup_key = ?', key)!;

  it('sends the text first, then each file as a reply to it (an image as a photo, else a document), all recorded with the key', async () => {
    const shot = file('shot.png');
    const log = file('run.log');
    enqueue(db, { key: 'status:general:qa', kind: 'status', session: 'general', text: 'QA screenshot and the log', files: [shot, log] }, () => at(1));
    const g = filesGateway(at(1));
    expect(await deliverDue(g.d)).toEqual({ sent: ['status:general:qa'], failed: null });
    expect(g.sent).toEqual([
      { kind: 'text', text: 'QA screenshot and the log', replyTo: null },
      { kind: 'photo', text: 'shot.png', replyTo: 500 },
      { kind: 'document', text: 'run.log', replyTo: 500 },
    ]);
    expect(recorded('status:general:qa')).toEqual([500, 501, 502]);
    expect(row('status:general:qa')).toMatchObject({ attempts: 0, last_error: null });
    expect(row('status:general:qa').delivered_at).not.toBeNull();
  });

  it('an image over 10 MB goes out as a document', async () => {
    const big = file('big.jpg');
    truncateSync(big, 10 * 1024 * 1024 + 1);
    enqueue(db, { key: 'status:general:big', kind: 'status', text: 'diagram', files: [big] }, () => at(1));
    const g = filesGateway(at(1));
    await deliverDue(g.d);
    expect(g.sent.map((s) => s.kind)).toEqual(['text', 'document']);
  });

  it('a vanished file and a failed upload keep the text: one follow-up lists them, the item is acked with last_error, a retry sends nothing', async () => {
    const gone = file('gone.png');
    const bad = file('bad.log');
    const ok = file('ok.txt');
    enqueue(db, { key: 'status:general:f', kind: 'status', text: 'results', files: [gone, bad, ok] }, () => at(1));
    rmSync(gone);
    const g = filesGateway(at(1), { failUpload: ['bad.log'] });
    expect(await deliverDue(g.d)).toEqual({ sent: ['status:general:f'], failed: null });
    expect(g.sent).toEqual([
      { kind: 'text', text: 'results', replyTo: null },
      { kind: 'document', text: 'ok.txt', replyTo: 500 },
      { kind: 'text', text: '(file not sent: gone.png: no such file)\n(file not sent: bad.log: Telegram Bot API sendDocument returned 400: Bad Request: file is empty)', replyTo: 500 },
    ]);
    const r = row('status:general:f');
    expect(r.delivered_at).not.toBeNull();
    expect(r.attempts).toBe(0);
    expect(r.last_error).toContain('(file not sent: gone.png: no such file)');
    expect(g.logs.some((l) => l.includes('status:general:f') && l.includes('file not sent: bad.log'))).toBe(true);
    expect(recorded('status:general:f')).toEqual([500, 501, 502]);
    const again = filesGateway(at(60));
    expect(await deliverDue(again.d)).toEqual({ sent: [], failed: null });
    expect(again.sent).toEqual([]);
  });

  it('a file swapped for a symlink out of the roots after the enqueue is refused at send time', async () => {
    const outside = tmp('minions-outside-');
    writeFileSync(join(outside, 'secret.txt'), 'nope');
    const p = file('note.txt');
    enqueue(db, { key: 'status:general:sym', kind: 'status', text: 'note', files: [p] }, () => at(1));
    rmSync(p);
    symlinkSync(join(outside, 'secret.txt'), p);
    const g = filesGateway(at(1));
    await deliverDue(g.d);
    expect(g.sent.map((s) => s.kind)).toEqual(['text', 'text']);
    expect(g.sent[1]!.text).toBe('(file not sent: note.txt: it is outside the allowed roots)');
  });

  it('a sender without file support reports the files as not sent', async () => {
    enqueue(db, { key: 'status:general:nf', kind: 'status', text: 'x', files: [file('a.txt')] }, () => at(1));
    const g = filesGateway(at(1), { noSendFile: true });
    await deliverDue(g.d);
    expect(g.sent.at(-1)!.text).toBe('(file not sent: a.txt: this channel cannot send files)');
  });

  it('every headless session prompt tells the coordinator when and how to send files', () => {
    for (const note of [GENERAL_SESSION_NOTE, THREAD_SESSION_NOTE, TASK_SESSION_NOTE]) {
      expect(note).toContain('--file <absolute path>');
      expect(note).toContain('QA screenshot');
      expect(note).toContain('Never send secrets');
    }
  });
});

// Headless sessions share one cached prompt prefix (task-290.1): two of a kind differ only in their config dir and key.
it.each([['task:task-57', 'task:task-290.1', TASK_SESSION_NOTE], ['thread:100', 'thread:2000000000417', THREAD_SESSION_NOTE]])('%s and %s get the same prompt and settings', async (a, b, note) => {
  const root = tmp('minions-session-prefix-');
  for (const d of ['bin', 'plugin', 'secrets', 'scratch']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'bin', 'claude'), '', { mode: 0o755 }); // looked up, never started
  writeFileSync(join(root, 'plugin', 'coordinator.md'), 'session prompt\n');
  const env = { PATH: join(root, 'bin'), HOME: join(root, 'home'), MINIONS_PLUGIN_DIR: join(root, 'plugin'), MINIONS_STATE_DIR: join(root, 'state'),
    MINIONS_WORKSPACE: join(root, 'ws'), MINIONS_SECRETS_DIR: join(root, 'secrets'), MINIONS_SCRATCH_DIR: join(root, 'scratch') };
  const paths = runtimePaths(env);
  writeFileSync(paths.claudeHeadlessTokenFile, `sk-ant-oat01-${'A'.repeat(80)}`, { mode: 0o600 });
  const build = (key: string) => buildSessionCommand(defaults(), key, { method: 'login', paths, env, hostRuntime: true, host: hostHardeningFromEnv(env, paths) });
  const [x, y] = [await build(a), await build(b)];
  expect(x.args[x.args.indexOf('--append-system-prompt') + 1]!.endsWith(note)).toBe(true);
  expect(x.flagSettings).toHaveProperty('sandbox');
  expect(y.args).toEqual(x.args); // the prompt and --settings included
  expect([y.flagSettings, y.userSettings]).toEqual([x.flagSettings, x.userSettings]);
  expect(y.env).toEqual({ ...x.env, CLAUDE_CONFIG_DIR: y.configDir, MINIONS_SESSION: b, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
  // The key travels in the messages instead; a task's kickoff names the task itself.
  expect(withSessionKey(a, 'hello')).toBe(`hello\n\n(this session: ${a})`);
  expect(withSessionKey('task:task-7', '/minions:task task-7\n\nx')).toBe('/minions:task task-7\n\nx');
});
