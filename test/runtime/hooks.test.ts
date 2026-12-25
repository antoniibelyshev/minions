import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hookLog, MAX_LOG_BYTES, preAgentHook, preTelegramHook, PROMPT_NOTICES_MAX, promptNoticesHook, runHook, stopHook } from '../../src/runtime/hooks.js';
import { enqueue, fail, pending } from '../../src/runtime/outbox.js';
import { writeHolds, type DispatchHold } from '../../src/runtime/dispatch-state.js';
import { commitFile, makeEnv, result, tmp, type Env } from './fixtures.js';
// Unit tier: git runs on the in-memory fake (./fake-git.ts).
vi.mock('../../src/core/exec.js', async (orig) => (await import('./fake-git.js')).mockExec(await orig()));

let stateDir: string;
beforeAll(() => { stateDir = tmp('minions-hooks-'); process.env.MINIONS_STATE_DIR = stateDir; });
afterEach(() => vi.restoreAllMocks());

const loader = (env: Env) => () => ({ db: env.db, backlog: env.backlog, config: env.config });
const decision = (o: { stdout?: string }) => (o.stdout ? JSON.parse(o.stdout) : null);

const hold = (taskId: string, at = '2026-10-31T00:00:00.000Z'): DispatchHold => ({ taskId, kind: 'blocked', message: `${taskId} is blocked`, leaseId: null, at, status: 'blocked' });

describe('stop hook (autonomy Decision 10: held decisions go to their task sessions)', () => {

  it('allows the stop with runnable work, with a hold (it goes to its task session), for a headless worker, and on unavailable state', async () => {
    const env = makeEnv();
    env.backlog.add({ id: 'task-1' });
    env.backlog.add({ id: 'task-2', status: 'testing' });
    expect(await stopHook({}, loader(env))).toEqual({ reason: 'allow: no coordinator session (holds go to their task sessions)' });
    writeHolds(env.db, { 'task-1': hold('task-1') });
    expect((await stopHook({}, loader(env))).stdout).toBeUndefined();
    expect((await stopHook({}, loader(env), { MINIONS_WORKER_LEASE: 'lease-abc' })).reason).toMatch(/headless worker lease-abc/);
    const r = await stopHook({}, () => { throw new Error('db locked'); });
    expect(r.stdout).toBeUndefined();
    expect(r.reason).toMatch(/db locked/);
  });
});

describe('pre-agent hook', () => {
  const agent = (subagent_type: string, prompt: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type, prompt, description: 'x' } });

  it('denies every minions worker type, even under an active lease, and passes other agent types', async () => {
    const env = makeEnv();
    env.backlog.add({ id: 'task-1' });
    const brief = await env.sched.claim('task-1', 'engineer');
    for (const t of ['minions:engineer', 'minions:engineer-deep', 'minions:reviewer', 'minions:nope']) {
      const d = decision(preAgentHook(agent(t, brief.briefMarker)));
      expect(d, t).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } });
      expect(d.hookSpecificOutput.permissionDecisionReason).toMatch(/workers run only under the autopilot dispatcher/);
    }
    expect(preAgentHook(agent('general-purpose', 'anything')).stdout).toBeUndefined();
  });
});

describe('runHook', () => {
  it('prints the exact Claude Code formats and logs redacted lines', async () => {
    const env = makeEnv();
    writeHolds(env.db, { 'task-1': hold('task-1') });
    const writes: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((s: string | Uint8Array) => { writes.push(String(s)); return true; });
    await runHook('stop', loader(env), '{"hook_event_name":"Stop"}');
    expect(writes).toEqual([]);
    await runHook('pre-agent', loader(env), 'not json sk-ant-api03-abcdefghijklmnop');
    expect(JSON.parse(writes.join('')).hookSpecificOutput.permissionDecision).toBe('deny');
    writes.length = 0;
    await runHook('stop', loader(env), 'garbage');
    expect(writes).toEqual([]);
    const log = readFileSync(join(stateDir, 'logs', 'hooks.log'), 'utf8');
    expect(log).toMatch(/stop allow: unreadable/);
    expect(log).not.toMatch(/sk-ant-api03-abcdefghijklmnop/);
  });

  it('rotates the hook log at ~1MB', () => {
    const path = join(tmp(), 'logs', 'hooks.log');
    hookLog('first', path);
    writeFileSync(path, 'x'.repeat(MAX_LOG_BYTES + 10));
    hookLog('after rotation', path);
    expect(existsSync(`${path}.1`)).toBe(true);
    expect(statSync(path).size).toBeLessThan(1000);
  });
});

describe('pre-telegram hook', () => {
  const reply = 'mcp__minions-telegram__reply';
  const call = (extra: Record<string, unknown>) => ({ hook_event_name: 'PreToolUse', tool_name: reply, tool_input: { chat_id: '1', text: 'hi' }, session_id: 's', ...extra });
  const permission = (o: { stdout?: string }) => decision(o)?.hookSpecificOutput?.permissionDecision;
  const reason = (o: { stdout?: string }) => decision(o).hookSpecificOutput.permissionDecisionReason;

  it('passes the coordinator main thread (agent fields absent or null), with no explicit allow, so download_attachment still prompts', () => {
    for (const extra of [{}, { agent_id: null }, { agent_type: null }, { agent_id: undefined, agent_type: undefined }]) {
      expect(preTelegramHook(call(extra)), JSON.stringify(extra)).toEqual({ reason: `allow: ${reply} from the coordinator` });
    }
    for (const tool of ['react', 'edit_message', 'download_attachment']) expect(preTelegramHook(call({ tool_name: `mcp__minions-telegram__${tool}` })).stdout, tool).toBeUndefined();
  });

  it('denies every subagent call, naming the tool and the type; either field alone, set to anything, marks one', () => {
    for (const agent_type of ['general-purpose', 'Explore', 'Plan', 'some-plugin:helper', 'minions:engineer']) {
      const r = preTelegramHook(call({ agent_id: 'a1b2', agent_type }));
      expect(permission(r), agent_type).toBe('deny');
      expect(reason(r)).toMatch(new RegExp(`coordinator-only; subagents \\(${agent_type}\\)`));
    }
    for (const v of ['', 0, 1, false, true, {}, [], 'a1']) {
      expect(permission(preTelegramHook(call({ agent_id: v }))), `agent_id=${JSON.stringify(v)}`).toBe('deny');
      expect(permission(preTelegramHook(call({ agent_type: v }))), `agent_type=${JSON.stringify(v)}`).toBe('deny');
    }
    expect(reason(preTelegramHook(call({ agent_id: 7, agent_type: '' })))).toMatch(/subagents \(unknown type\)/);
    expect(reason(preTelegramHook(call({ tool_name: 'mcp__minions-telegram__download_attachment', agent_id: 'a' })))).toMatch(/^mcp__minions-telegram__download_attachment is coordinator-only/);
  });

  it('denies input it cannot decide: a missing, non-string or non-Telegram tool_name, or no object', () => {
    for (const tool_name of [undefined, null, 42, {}, '', 'Bash', 'Agent', 'mcp__other__reply', 'mcp__minions-telegram__', 'xmcp__minions-telegram__reply']) {
      const r = preTelegramHook(call({ tool_name }));
      expect(permission(r), String(tool_name)).toBe('deny');
      expect(reason(r)).toMatch(/minions pre-telegram hook got (no tool_name|a non-Telegram tool_name)/);
    }
    for (const input of [null, undefined, 'x', 1, [], [{ tool_name: reply }]]) expect(permission(preTelegramHook(input)), JSON.stringify(input)).toBe('deny');
  });

  it('runHook fails closed on unreadable input, logs a deny to hooks.log and passes the main thread', async () => {
    const env = makeEnv();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    for (const text of ['not json', '', '   ', 'null', '[]', '"x"', '42', '{"tool_name":', JSON.stringify(call({ agent_id: 'z', agent_type: 'general-purpose' }))]) {
      expect(permission(await runHook('pre-telegram', loader(env), text)), text).toBe('deny');
    }
    expect((await runHook('pre-telegram', loader(env), JSON.stringify(call({})))).stdout).toBeUndefined();
    expect(readFileSync(join(stateDir, 'logs', 'hooks.log'), 'utf8')).toMatch(/pre-telegram deny/);
  });
});

describe('prompt hook (UserPromptSubmit of the terminal session without Telegram)', () => {
  const notices = (env: Env) => async () => ({ db: env.db, config: env.config });

  it('shows the due notifications to the owner and to claude, then acks them via terminal; a failed send waits for its retry', async () => {
    const env = makeEnv();
    enqueue(env.db, { key: 'n1', kind: 'blocker', taskId: 'task-1', text: 'task-1 is blocked on a decision' });
    enqueue(env.db, { key: 'n2', kind: 'status', text: 'line one\nline two' });
    enqueue(env.db, { key: 'retry', kind: 'status', text: 'failed before' });
    fail(env.db, 'retry', 'network down');
    const r = await promptNoticesHook(notices(env));
    const out = JSON.parse(r.stdout!) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.systemMessage).toBe('minions notifications (2):\n- [blocker task-1] task-1 is blocked on a decision\n- [status] line one\nline two');
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'UserPromptSubmit', additionalContext: `Shown to the owner at this prompt:\n${out.systemMessage}` });
    expect(r.reason).toBe('context: 2 notification(s) shown (n1, n2)');
    const via = (key: string) => env.db.get<{ delivered_via: string | null }>('SELECT delivered_via FROM outbox WHERE dedup_key = ?', key)?.delivered_via;
    expect([via('n1'), via('n2'), via('retry')]).toEqual(['terminal', 'terminal', null]);
    // Shown once: the next prompt has nothing to add.
    expect(await promptNoticesHook(notices(env))).toEqual({ reason: 'allow: no due notifications' });
  });

  it('shows at most PROMPT_NOTICES_MAX per prompt, the rest at the next one', async () => {
    const env = makeEnv();
    for (let i = 0; i < PROMPT_NOTICES_MAX + 2; i++) enqueue(env.db, { key: `k${i}`, kind: 'status', text: `item ${i}` });
    expect((await promptNoticesHook(notices(env))).reason).toMatch(new RegExp(`^context: ${PROMPT_NOTICES_MAX} notification`));
    expect(pending(env.db)).toHaveLength(2);
  });

  it('runHook prompt fails open: an unreadable state prints nothing', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const r = await runHook('prompt', async () => { throw new Error('db locked'); }, '{}');
    expect(r).toEqual({ reason: 'allow: internal error (db locked)' });
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });
});
