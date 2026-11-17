import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hookLog, MAX_LOG_BYTES, preAgentHook, preTelegramHook, PROMPT_NOTICES_MAX, promptNoticesHook, runHook, stopHook } from '../../src/runtime/hooks.js';
import { enqueue, pending } from '../../src/runtime/outbox.js';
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

  it('allows the stop with runnable work and no hold: the dispatcher runs it', async () => {
    const env = makeEnv();
    env.backlog.add({ id: 'task-1' });
    env.backlog.add({ id: 'task-2', status: 'testing' });
    expect((await stopHook({}, loader(env))).stdout).toBeUndefined();
    expect(env.db.guard().last_reason).toBe('sessions-on');
  });

  it('allows the stop with a hold (it goes to its task session), for a headless worker, and on unavailable state', async () => {
    const env = makeEnv();
    writeHolds(env.db, { 'task-1': hold('task-1') });
    expect((await stopHook({}, loader(env))).stdout).toBeUndefined();
    expect(env.db.guard().last_reason).toBe('sessions-on');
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
  const call = (extra: Record<string, unknown>) => ({ hook_event_name: 'PreToolUse', tool_name: 'mcp__minions-telegram__reply', tool_input: { chat_id: '1', text: 'hi' }, ...extra });
  const permission = (o: { stdout?: string }) => decision(o)?.hookSpecificOutput?.permissionDecision;

  it('allows the coordinator main thread', () => {
    const r = preTelegramHook(call({}));
    expect(r.stdout).toBeUndefined();
    expect(r.reason).toMatch(/^allow: mcp__minions-telegram__reply from the coordinator/);
  });

  it('denies the built-in general-purpose subagent and every other subagent type', () => {
    for (const agent_type of ['general-purpose', 'Explore', 'Plan', 'some-plugin:helper', 'minions:engineer']) {
      const r = preTelegramHook(call({ agent_id: 'a1b2', agent_type }));
      expect(permission(r), agent_type).toBe('deny');
      expect(decision(r).hookSpecificOutput.permissionDecisionReason).toMatch(new RegExp(`coordinator-only; subagents \\(${agent_type}\\)`));
    }
    // Either field alone marks a subagent call.
    expect(permission(preTelegramHook(call({ agent_id: 'x' })))).toBe('deny');
    expect(permission(preTelegramHook(call({ agent_type: 'general-purpose' })))).toBe('deny');
  });

  it('runHook fails closed on unreadable input', async () => {
    const env = makeEnv();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(permission(await runHook('pre-telegram', loader(env), 'not json'))).toBe('deny');
    expect(permission(await runHook('pre-telegram', loader(env), JSON.stringify(call({ agent_id: 'z', agent_type: 'general-purpose' }))))).toBe('deny');
    expect((await runHook('pre-telegram', loader(env), JSON.stringify(call({})))).stdout).toBeUndefined();
  });
});

describe('pre-telegram hook fails closed on input it cannot decide', () => {
  const permission = (o: { stdout?: string }) => decision(o)?.hookSpecificOutput?.permissionDecision;
  const reply = 'mcp__minions-telegram__reply';

  it('denies a missing, non-string or non-Telegram tool_name', () => {
    for (const tool_name of [undefined, null, 42, {}, '', 'Bash', 'Agent', 'mcp__other__reply', 'mcp__minions-telegram__', 'xmcp__minions-telegram__reply']) {
      const r = preTelegramHook({ hook_event_name: 'PreToolUse', tool_name, tool_input: {} });
      expect(permission(r), String(tool_name)).toBe('deny');
      expect(decision(r).hookSpecificOutput.permissionDecisionReason).toMatch(/minions pre-telegram hook got (no tool_name|a non-Telegram tool_name)/);
    }
  });

  it('denies non-object input', () => {
    for (const input of [null, undefined, 'x', 1, [], [{ tool_name: reply }]]) {
      expect(permission(preTelegramHook(input)), JSON.stringify(input)).toBe('deny');
    }
  });

  it('treats any set agent_id / agent_type (non-string or empty included) as a subagent', () => {
    for (const v of ['', 0, 1, false, true, {}, [], 'a1']) {
      expect(permission(preTelegramHook({ tool_name: reply, agent_id: v })), `agent_id=${JSON.stringify(v)}`).toBe('deny');
      expect(permission(preTelegramHook({ tool_name: reply, agent_type: v })), `agent_type=${JSON.stringify(v)}`).toBe('deny');
    }
    const r = preTelegramHook({ tool_name: reply, agent_id: 7, agent_type: '' });
    expect(decision(r).hookSpecificOutput.permissionDecisionReason).toMatch(/subagents \(unknown type\)/);
  });

  it('main-thread Telegram calls still pass (absent or null agent fields), with no explicit allow', () => {
    for (const extra of [{}, { agent_id: null }, { agent_type: null }, { agent_id: undefined, agent_type: undefined }]) {
      const r = preTelegramHook({ hook_event_name: 'PreToolUse', tool_name: reply, tool_input: { chat_id: '1', text: 'hi' }, session_id: 's', ...extra });
      expect(r.stdout, JSON.stringify(extra)).toBeUndefined();
      expect(r.reason).toBe(`allow: ${reply} from the coordinator`);
    }
  });

  it('runHook denies empty stdin and JSON that is not an object', async () => {
    const env = makeEnv();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    for (const text of ['', '   ', 'null', '[]', '"x"', '42', '{"tool_name":']) {
      expect(permission(await runHook('pre-telegram', loader(env), text)), text).toBe('deny');
    }
    expect((await runHook('pre-telegram', loader(env), JSON.stringify({ tool_name: reply }))).stdout).toBeUndefined();
  });
});

describe('tester: pre-telegram edge cases', () => {
  const permission = (o: { stdout?: string }) => decision(o)?.hookSpecificOutput?.permissionDecision;

  it('never emits an explicit allow on the main thread, so download_attachment still prompts', () => {
    for (const tool of ['reply', 'react', 'edit_message', 'download_attachment'].map((t) => `mcp__minions-telegram__${t}`)) {
      const r = preTelegramHook({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {} });
      expect(r.stdout, tool).toBeUndefined();
    }
  });

  it('denies a subagent download_attachment call and names the tool', () => {
    const r = preTelegramHook({ hook_event_name: 'PreToolUse', tool_name: 'mcp__minions-telegram__download_attachment', agent_id: 'a', agent_type: 'general-purpose' });
    expect(permission(r)).toBe('deny');
    expect(decision(r).hookSpecificOutput.permissionDecisionReason).toMatch(/^mcp__minions-telegram__download_attachment is coordinator-only/);
  });

  it('logs the deny to hooks.log so the first live run can confirm the gate', async () => {
    const env = makeEnv();
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await runHook('pre-telegram', loader(env), JSON.stringify({ tool_name: 'mcp__minions-telegram__reply', agent_id: 'a', agent_type: 'general-purpose' }));
    expect(readFileSync(join(stateDir, 'logs', 'hooks.log'), 'utf8')).toMatch(/pre-telegram deny/);
  });
});

describe('prompt hook (UserPromptSubmit of the terminal session without Telegram)', () => {
  const notices = (env: Env) => async () => ({ db: env.db, config: env.config });

  it('shows the due notifications to the owner and to claude, then acks them via terminal; held ones wait (routine on)', async () => {
    const env = makeEnv();
    env.config.routine = { ...env.config.routine, enabled: true };
    enqueue(env.db, { key: 'n1', kind: 'blocker', taskId: 'task-1', text: 'task-1 is blocked on a decision' });
    enqueue(env.db, { key: 'n2', kind: 'status', text: 'line one\nline two' });
    enqueue(env.db, { key: 'held', kind: 'status', text: 'for the digest', holdUntil: '2999-01-01T00:00:00.000Z' });
    const r = await promptNoticesHook(notices(env));
    const out = JSON.parse(r.stdout!) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(out.systemMessage).toBe('minions notifications (2):\n- [blocker task-1] task-1 is blocked on a decision\n- [status] line one\nline two');
    expect(out.hookSpecificOutput).toEqual({ hookEventName: 'UserPromptSubmit', additionalContext: `Shown to the owner at this prompt:\n${out.systemMessage}` });
    expect(r.reason).toBe('context: 2 notification(s) shown (n1, n2)');
    const via = (key: string) => env.db.get<{ delivered_via: string | null }>('SELECT delivered_via FROM outbox WHERE dedup_key = ?', key)?.delivered_via;
    expect([via('n1'), via('n2'), via('held')]).toEqual(['terminal', 'terminal', null]);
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
