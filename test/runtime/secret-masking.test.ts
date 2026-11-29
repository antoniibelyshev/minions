// Value masking (docs/design/security-gaps.md C, task-205): a planted secret value, in any encoded form, never reaches
// the submission file, the DB, the worker tail or the outbound Telegram text. Canaries are random per run and never
// appear in a test name or a message.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { maskJsonText, maskValues } from '../../src/core/redact.js';
import { exitTail, summarizeWorkerLog } from '../../src/runtime/dispatch-launch.js';
import { Dispatcher, type LaunchInput, type WorkerExit, type WorkerHandle } from '../../src/runtime/dispatcher.js';
import { deliverDue, type GatewayDeps } from '../../src/runtime/gateway.js';
import { claimWithBrief, submissionPath, submitResult, type HandoffPaths } from '../../src/runtime/handoff.js';
import { RuntimeDb } from '../../src/runtime/db.js';
import { enqueue } from '../../src/runtime/outbox.js';
import { redactSecrets } from '../../src/runtime/runner/run.js';
import { Scheduler } from '../../src/runtime/scheduler.js';
import { grantedEnvValues, knownSecretValues } from '../../src/runtime/secrets.js';
import { defaults } from '../helpers.js';
import { commitFile, makeDefaultEnv, result, tmp, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

/** A random canary; `quote` adds characters that JSON and percent-encoding escape. */
const canary = (quote = false) => `cnry${quote ? '"q\\' : ''}${randomBytes(12).toString('hex')}`;
const b64 = (v: string) => Buffer.from(v).toString('base64');
/** Every encoded form a value is masked in. */
const forms = (v: string) => {
  const s = b64(v), u = s.replace(/\+/g, '-').replace(/\//g, '_');
  return [v, JSON.stringify(v).slice(1, -1), s, s.replace(/=+$/, ''), u, u.replace(/=+$/, ''), encodeURIComponent(v)];
};
const holdsAny = (text: string, values: string[]) => values.some((v) => forms(v).some((f) => text.includes(f)));

describe('maskValues', () => {
  it('masks a known value in every encoded form, counts it, and keeps the pattern scrub', () => {
    const v = canary(true);
    const gh = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const text = forms(v).map((f, i) => `form${i}: ${f}`).join('\n') + `\nsaw ${gh}`;
    const r = maskValues(text, [v]);
    expect(holdsAny(r.text, [v])).toBe(false);
    expect(r.masked).toBe(forms(v).length); // one line per form
    expect(r.text).toContain('form0: [REDACTED]');
    expect(r.text).toContain('gh*_[REDACTED]');
    expect(r.text).not.toContain(gh);
  });

  it('never masks a value under 8 UTF-8 bytes', () => {
    expect(maskValues('a short abc123 word', ['abc123'])).toEqual({ text: 'a short abc123 word', masked: 0 });
    // 4 characters, 8 bytes: masked by byte length.
    expect(maskValues('x ééé! y', ['ééé!']).masked).toBe(0);
    expect(maskValues('x éééé y', ['éééé'])).toEqual({ text: 'x [REDACTED] y', masked: 1 });
  });

  it('keeps JSON valid when a value needing escapes sits inside a string; redactSecrets uses it', () => {
    const v = canary(true);
    const doc = { summary: `used ${v}`, findings: ['token: abc', `b64 ${b64(v)}`] };
    const r = maskJsonText(JSON.stringify(doc), [v]);
    expect(r.masked).toBe(2);
    expect(JSON.parse(r.text)).toEqual({ summary: 'used [REDACTED]', findings: ['token: [REDACTED]', 'b64 [REDACTED]'] });
    expect(redactSecrets(JSON.stringify(doc), [v])).toBe(r.text);
  });
});

describe('known and granted values', () => {
  it('knownSecretValues reads owner secrets and the token files, skips missing ones and short values', async () => {
    const dir = tmp('minions-secrets-');
    const owner = canary(), key = canary(), outside = canary();
    mkdirSync(join(dir, 'env'), { recursive: true });
    writeFileSync(join(dir, 'env', 'NPM_TOKEN'), owner);
    writeFileSync(join(dir, 'env', 'SHORT'), 'abc123');
    writeFileSync(join(dir, 'anthropic-api-key'), key + '\n');
    const other = join(tmp('minions-elsewhere-'), 'token');
    writeFileSync(other, outside);
    const got = await knownSecretValues({ secretsDir: dir, apiKeyFile: join(dir, 'anthropic-api-key'), telegramTokenFile: join(dir, 'missing'), claudeHeadlessTokenFile: other });
    expect(got.sort()).toEqual([owner, key, outside].sort());
    expect(await knownSecretValues({ secretsDir: join(dir, 'nope') })).toEqual([]);
  });

  it('grantedEnvValues takes the role\'s names from the manifest and the values from the env', () => {
    const file = join(tmp('minions-manifest-'), 'secrets.json');
    const grant = (roles: string[]) => ({ roles, bytes: 1, setAt: '2026-11-28T00:00:00Z' });
    writeFileSync(file, JSON.stringify({ secrets: { MINE: grant(['engineer']), THEIRS: grant(['reviewer']), TINY: grant(['engineer']) } }));
    const mine = canary(), theirs = canary();
    expect(grantedEnvValues(file, 'engineer', { MINE: mine, THEIRS: theirs, TINY: 'abc' })).toEqual([mine]);
    expect(grantedEnvValues(join(file, 'missing'), 'engineer', { MINE: mine })).toEqual([]);
  });
});

const paths = (env: Env): HandoffPaths & { state: string } => ({ briefs: join(env.root, 'state', 'briefs'), results: join(env.root, 'state', 'results'), state: join(env.root, 'state') });
const exit = (over: Partial<WorkerExit> = {}): WorkerExit => ({ code: 0, signal: null, stopped: null, tokens: 1000, model: 'sonnet', sessionId: 'sess-1', stderrTail: '', spawnError: null, ...over });

describe('submission masking: worker side and dispatcher side', () => {
  it('a planted value never reaches the submission file or the DB; the masked-count finding appears', async () => {
    const env = makeDefaultEnv((c) => { c.workflows = { default: ['engineer', 'reviewer'] }; });
    const granted = canary(true);   // in the worker's env: masked by `work submit`
    const known = canary();         // only on disk: masked by the dispatcher
    const manifest = join(env.root, 'secrets.json');
    writeFileSync(manifest, JSON.stringify({ secrets: { MY_TOKEN: { roles: ['engineer'], bytes: 1, setAt: '2026-11-28T00:00:00Z' } } }));
    const workerEnv = { MY_TOKEN: granted };
    const submitted: string[] = [];
    const launch = async (i: LaunchInput): Promise<WorkerHandle> => {
      if (i.claim.role === 'engineer') {
        const head = commitFile(i.claim.worktree, 'a.txt', 'work');
        const raw = JSON.stringify(result({
          branch: i.claim.branch, headSha: head,
          summary: `Used ${granted} and ${known}.`,
          findings: [`b64 ${b64(granted)}`, `pct ${encodeURIComponent(granted)}`, `known b64 ${b64(known).replace(/=+$/, '')}`, 'password: hunter2'],
          checks: [{ command: 'npm test', outcome: 'pass', details: `env had ${JSON.stringify(granted).slice(1, -1)}` }],
        }));
        await submitResult(env.db, paths(env), i.claim.leaseId, raw, { role: i.claim.role, cwd: i.claim.worktree }, { secretValues: grantedEnvValues(manifest, i.claim.role, workerEnv) });
        submitted.push(readFileSync(submissionPath(paths(env), i.claim.leaseId), 'utf8'));
      }
      return { done: Promise.resolve(exit()), pid: () => 4242, sessionId: () => 'sess-1' };
    };
    const disp = new Dispatcher({
      db: env.db, paths: paths(env), config: async () => structuredClone(env.config),
      scheduler: async (cfg) => new Scheduler({ db: env.db, backlog: env.backlog, config: cfg, layout: env.layout, handoff: paths(env) }), launch,
      taskStatus: async (_s, id) => (await env.backlog.getTask(id)).status, notify: () => undefined,
      secretValues: async () => [granted, known],
    });
    env.backlog.add({ id: 'task-1' });
    await disp.pass(); await disp.settled();
    // The submission file as `work submit` wrote it: the granted value is masked in every form, the other not yet.
    expect(submitted).toHaveLength(1);
    expect(holdsAny(submitted[0]!, [granted])).toBe(false);
    expect(JSON.parse(submitted[0]!).findings).toContain('runtime: masked 4 secret value(s)');
    // The DB after the dispatcher's re-mask: no value in any form, one summed finding, the pattern scrub applied.
    const lease = env.db.all<{ result_json: string }>('SELECT result_json FROM leases WHERE result_json IS NOT NULL')[0]!;
    const rec = JSON.parse(lease.result_json) as { summary: string; findings: string[]; checks: { details: string }[] };
    expect(rec.summary).toBe('Used [REDACTED] and [REDACTED].');
    expect(rec.checks[0]!.details).toBe('env had [REDACTED]');
    expect(rec.findings).toEqual(['b64 [REDACTED]', 'pct [REDACTED]', 'known b64 [REDACTED]', 'password: [REDACTED]', 'runtime: masked 6 secret value(s)']);
    const everything = JSON.stringify([env.db.all('SELECT * FROM leases'), env.db.all('SELECT * FROM events')]);
    expect(holdsAny(everything, [granted, known])).toBe(false);
    expect((await env.backlog.getTask('task-1')).status).toBe('reviewing');
  });

  it('a submission with no value is recorded unchanged (no finding)', async () => {
    const env = makeDefaultEnv();
    env.backlog.add({ id: 'task-1' });
    const brief = await claimWithBrief(env.sched, paths(env), 'task-1', 'engineer');
    const raw = JSON.stringify(result({ branch: brief.branch, headSha: 'x', summary: 'plain' }));
    await submitResult(env.db, paths(env), brief.leaseId, raw, { role: 'engineer', cwd: brief.worktree }, { secretValues: [canary()] });
    expect(readFileSync(submissionPath(paths(env), brief.leaseId), 'utf8')).toBe(raw);
  });
});

describe('worker tail masking', () => {
  it('the stderr tail and the log tail carry no value', () => {
    const v = canary(true);
    expect(exitTail(`fatal: auth ${v}\nretry with ${b64(v)}`, '', [v])).toBe('fatal: auth [REDACTED]\nretry with [REDACTED]');
    const log = summarizeWorkerLog(`{"type":"system","model":"m"}\nboom ${encodeURIComponent(v)}\n`);
    const tail = exitTail('', log.tail, [v]);
    expect(tail).toBe('boom [REDACTED]');
    expect(holdsAny(tail, [v])).toBe(false);
  });
});

describe('gateway outbound masking', () => {
  it('outbound text and polls are masked by value before they are sent', async () => {
    const state = tmp('minions-gateway-');
    const db = new RuntimeDb(join(state, 'minions.db'));
    try {
      const v = canary(true);
      const sent: string[] = [];
      const now = new Date('2026-11-28T10:00:00.000Z');
      const d: GatewayDeps = {
        db, state, config: async () => defaults(), knownTasks: async () => [], log: () => undefined, now: () => now,
        secretValues: async () => [v],
        sender: {
          send: async ({ text }) => { sent.push(text); return 1; },
          sendPoll: async ({ question, options }) => { sent.push(question, ...options); return { messageId: 2, pollId: 'p' }; },
        },
      };
      enqueue(db, { key: 'status:general:1', kind: 'status', text: `deployed with ${v} (${b64(v)})` }, () => now);
      enqueue(db, { key: 'question:general:2', kind: 'question', text: `use ${encodeURIComponent(v)}?`, options: [`yes ${v}`, 'no'] }, () => now);
      const r = await deliverDue(d);
      expect(r.failed).toBeNull();
      expect(sent[0]).toBe('deployed with [REDACTED] ([REDACTED])');
      expect(sent.length).toBeGreaterThan(2);
      expect(holdsAny(sent.join('\n'), [v])).toBe(false);
    } finally { db.close(); }
  });
});
