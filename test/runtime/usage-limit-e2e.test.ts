// The incident of 2026-12-23 end to end (docs/design/autonomy.md Decision 30): a worker and a decision session hit the
// Claude usage limit, and both tasks finish after the reset without the owner. Real dispatcher, supervisor and worker
// launch, each process the fake claude (test/fixtures/fake-claude-session.mjs), an injected clock, everything in a temp
// dir. `npm run demo:usage-limit` runs this file and prints the story; it never touches a live session.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { launchWorker } from '../../src/runtime/dispatch-launch.js';
import { Dispatcher, clearHold, readHolds } from '../../src/runtime/dispatcher.js';
import { submitResult } from '../../src/runtime/handoff.js';
import { pending } from '../../src/runtime/outbox.js';
import { runtimePaths } from '../../src/runtime/paths.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { enqueueInbox, getSession, openSession, pendingInbox } from '../../src/runtime/session-store.js';
import { sessionConfigDir } from '../../src/runtime/sessions.js';
import { runSupervisor } from '../../src/runtime/supervisor.js';
import { usageLimitPause, usageLimitText } from '../../src/runtime/usage-limit.js';
import { commitFile, makeDefaultEnv, result } from './fixtures.js';

const NOTICE = "You've hit your 5-hour limit · resets 6pm (Europe/Oslo)";
const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const s of stops.splice(0)) await s(); });

async function until(what: string, cond: () => boolean, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (cond()) return;
  throw new Error(`timed out waiting for: ${what}`);
}

/** The first limited session turn: a normal message, or an error result after which the process exits 1. */
it.each(['message', 'error-exit'])('a worker and a decision session hit the limit (%s); both tasks finish after the reset, over a restart', { timeout: 60_000 }, async (how) => {
  const env = makeDefaultEnv((c) => { c.execution.maxActiveTasks = 2; c.execution.maxEngineers = 2; });
  const { db, backlog } = env;
  const paths = runtimePaths({ MINIONS_STATE_DIR: join(env.root, 'state'), MINIONS_WORKSPACE: join(env.root, 'workspace'), MINIONS_SECRETS_DIR: join(env.root, 'secrets'), MINIONS_CONFIG: join(env.root, 'config.json') });
  const fakeLog = join(env.root, 'fake.log');
  const turns = join(env.root, 'turns');
  const reset = join(env.root, 'both-running');
  const claudeBin = join(env.root, 'fake-claude.mjs');
  copyFileSync(join(import.meta.dirname, '..', 'fixtures', 'fake-claude-session.mjs'), claudeBin);
  chmodSync(claudeBin, 0o755);
  mkdirSync(turns);
  const script = (who: string, list: unknown[]) => writeFileSync(join(turns, `${who}.json`), JSON.stringify(list));
  env.config.env = { FAKE_LOG: fakeLog, FAKE_LIMIT_DIR: turns };

  let now = new Date('2026-12-23T16:54:00Z'); // 17:54 in Oslo
  const clock = () => now;
  const show = (line: string) => { if (process.env.MINIONS_TEST_SHOW) console.log(`${now.toLocaleTimeString('en-GB', { timeZone: 'Europe/Oslo' })}  ${line}`); };
  const fakeTurns = (who: string): string[] => (existsSync(fakeLog) ? readFileSync(fakeLog, 'utf8').trim().split('\n') : [])
    .map((l) => JSON.parse(l) as { ev: string; id?: string; how: string }).filter((e) => e.ev === 'turn' && e.id!.startsWith(who)).map((e) => e.how);
  const status = () => { const p = usageLimitPause(db, now); return p ? usageLimitText(p, now) : 'no usage limit'; };

  const launch = launchWorker(db, { paths, env: { PATH: process.env.PATH }, method: 'login', readText: async () => `sk-ant-oat01-${'t'.repeat(40)}`, host: null, hostRuntime: false, pluginDir: async () => env.root, claudeBin });
  const dispatcher = () => new Dispatcher({
    db, paths, config: async () => structuredClone(env.config), now: clock, log: show,
    scheduler: async (cfg) => new Scheduler({ db, backlog, config: cfg, layout: env.layout, handoff: paths, now: clock }),
    // The fake does no work: when its turn was a normal one, commit and submit what the role would.
    launch: async (i) => {
      const h = await launch(i);
      const { claim } = i;
      return { ...h, done: h.done.then(async (exit) => {
        if (fakeTurns(basename(claim.worktree)).at(-1) !== 'ok') return exit;
        const head = claim.role === 'engineer' ? commitFile(claim.worktree, `${claim.leaseId}.txt`, 'work') : claim.expectedHead;
        await submitResult(db, paths, claim.leaseId, JSON.stringify(result({ branch: claim.branch, headSha: head, ...(claim.role === 'reviewer' ? { verdict: 'approve' } : {}) })), { role: claim.role, cwd: claim.worktree });
        return exit;
      }) };
    },
    taskStatus: async (_s, id) => backlog.status(id),
    notify: (h) => {
      openSession(db, `task:${h.taskId}`, { configDir: sessionConfigDir(paths, `task:${h.taskId}`) });
      enqueueInbox(db, `task:${h.taskId}`, 'dispatcher', `${h.taskId} needs your decision (${h.kind})`);
    },
  });
  const drive = async (d: Dispatcher) => { for (;;) { const r = await d.pass(); await d.settled(); if (!r.started.length) return r; } };
  const supervisor = () => {
    const ac = new AbortController();
    const done = runSupervisor({
      db, state: paths.state, config: async () => env.config, now: clock, signal: ac.signal, log: show, lockAlive: () => false,
      timing: { tickMs: 25, pollMs: 25, interruptGraceMs: 200, killGraceMs: 500, reapGraceMs: 300 },
      launch: async (_c, key, o) => ({ command: claudeBin, args: ['--input-format', 'stream-json', ...(o.resume ? ['--resume', o.resume] : [])], cwd: env.root, env: { PATH: process.env.PATH!, MINIONS_SESSION: key, FAKE_LOG: fakeLog, FAKE_LIMIT_DIR: turns } }),
    });
    const stop = async () => { ac.abort(); return done; };
    stops.push(stop);
    return stop;
  };

  // task-1's engineer crashes: a decision for its session. task-2's engineer and that session then run at the same time
  // and both hit the limit; after the reset task-2's engineer hits it once more, with the old notice.
  script('task-1', [{ how: 'crash' }]);
  script('task-2', [{ how: 'error', text: NOTICE, after: reset }, { how: 'error', text: NOTICE }]);
  script('task:task-1', [{ how, text: NOTICE, after: reset }]);
  backlog.add({ id: 'task-1' });
  let d = dispatcher();
  await drive(d);
  expect(readHolds(db)['task-1']?.kind).toBe('no-result');
  backlog.add({ id: 'task-2' });
  await d.pass();
  let stop = supervisor();
  await until('the decision is with the session', () => !pendingInbox(db, 'task:task-1').length);
  writeFileSync(reset, '');
  await d.settled();
  await until('the decision is back in the inbox', () => pendingInbox(db, 'task:task-1').length === 1);
  show(`minions status: ${status()}`);
  expect(status()).toBe('usage limit, resumes at 18:01 (Europe/Oslo)');
  expect((await drive(d)).blocked).toMatch(/usage limit/);
  expect(Object.keys(readHolds(db))).toEqual(['task-1']); // task-2 waits for nobody

  // A restart while waiting: a new dispatcher and supervisor on the same state start nothing before the reset.
  show('--- the dispatcher and the supervisor restart ---');
  await stop();
  stop = supervisor();
  d = dispatcher();
  now = new Date('2026-12-23T17:00:30Z');
  expect((await drive(d)).started).toEqual([]);
  await new Promise((r) => setTimeout(r, 200));
  expect(fakeTurns('task:task-1')).toEqual([how]);

  now = new Date('2026-12-23T17:01:05Z');
  show('--- the clock passes the reset ---');
  await until('the session answers', () => fakeTurns('task:task-1').includes('ok'));
  clearHold(db, 'task-1', 'the session decided: run it again'); // what the session's `work autopilot resume` does
  await drive(d);
  show(`minions status: ${status()}`);
  expect(status()).toBe('usage limit, resumes at 18:31 (Europe/Oslo)'); // the second limit, its reset time just passed: 30 min
  now = new Date('2026-12-23T17:32:00Z');
  show('--- the clock passes the backoff ---');
  await drive(d);

  expect([backlog.status('task-1'), backlog.status('task-2')]).toEqual(['delivered', 'delivered']);
  expect(fakeTurns('task-2')).toEqual(['error', 'error', 'ok', 'ok']);
  expect(db.leases({ taskId: 'task-2', all: true }).map((l) => [l.role, l.attempt])).toEqual([['engineer', 1], ['engineer', 1], ['engineer', 1], ['reviewer', 1]]);
  expect(db.repairCycles('task-2')).toBe(0);
  expect(getSession(db, 'task:task-1')).toMatchObject({ status: 'open', resumes: 0 });
  const messages = pending(db, { includeWaiting: true });
  for (const m of messages) show(`Telegram to the owner: ${m.text}`);
  expect(messages.map((m) => m.kind)).toEqual(['status']);
  show('task-1 and task-2 are delivered; the owner did nothing');
});
