// Merge approvals from Telegram (docs/design/autonomy.md Decision 27), with a fake bot, runtime and signer.
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publisherPaths } from '../../src/core/paths.js';
import { approvalPass } from '../../src/host/approval-pass.js';
import { callbackData, fileStateStore, PROJECT_PASSES, PROMPT_TTL_MS, PublisherCore, type PublisherOps, type PublisherProject, type PublisherState, type StateStore } from '../../src/host/publisher.js';
import type { TelegramUpdate } from '../../packages/telegram-channel/src/index.js';
import { withHome } from './fixtures.js';

const OWNER = 4242;
const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const project: PublisherProject = { projectId: '11111111-1111-4111-8111-111111111111', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main' };
const waits = (head = HEAD, taskId = 'task-7') => ({ taskId, head, title: 'Tidy the rules', detail: `sensitive paths need a signed merge approval of ${head}: CLAUDE.md` });
const nonce = (n: number) => n.toString(16).padStart(24, '0');

function harness(initial: ReturnType<typeof waits>[] = [waits()]) {
  // As written before Decision 27: no `approvals`.
  let st: PublisherState = { version: 1, prompts: [], handled: [] };
  const state: StateStore = { load: async () => structuredClone(st), save: async (s) => { st = structuredClone(s); } };
  const h = {
    waiting: initial, up: true, now: Date.parse('2026-12-23T10:00:00Z'), fail: '' as '' | 'approve' | 'publish' | 'send',
    sent: [] as { text: string; keyboard?: unknown }[], edits: [] as string[], answers: [] as string[], signed: [] as unknown[], calls: [] as string[],
    statusAtSign: undefined as string | undefined,
    state: () => st, setState: (s: PublisherState) => { st = s; },
    scan: () => approvalPass().run(project, { publisher: core, log: () => undefined }),
    press: (action: 'apr' | 'nap', n = 1, from = OWNER, chat = OWNER) => core.handleUpdate({ update_id: 1, callback_query: { id: 'cb', data: callbackData(action, nonce(n)), from: { id: from }, message: { message_id: 1, chat: { id: chat } } } } as TelegramUpdate),
  };
  const exec = async (args: string[]) => {
    const cmd = args.slice(1).join(' ');
    if (args[1] === 'status') return { code: 0, stdout: JSON.stringify({ ok: true, data: { integration: { awaitingApproval: h.waiting } } }), stderr: '' };
    h.calls.push(cmd);
    const failed = h.fail === args[2];
    return { code: failed ? 1 : 0, stdout: JSON.stringify(failed ? { ok: false, error: { code: 'CONFLICT', message: 'the head moved' } } : { ok: true, data: {} }), stderr: '' };
  };
  let n = 0;
  const core: PublisherCore = new PublisherCore({
    ownerId: OWNER, state, nonce: () => nonce(++n), now: () => new Date(h.now), ops: { projects: async () => [project] } as unknown as PublisherOps,
    approvals: {
      handle: async () => (h.up ? { exec } : null),
      issue: async (projectId, f) => { h.signed.push({ projectId, ...f }); h.statusAtSign = st.approvals?.[0]?.status; return { token: 'signed-token' }; },
    },
    bot: {
      sendMessage: async (_c, text, o = {}) => { if (h.fail === 'send') throw new Error('telegram is down'); h.sent.push({ text, keyboard: o.keyboard }); return h.sent.length; },
      editMessageText: async (_c, _id, text) => { h.edits.push(text); },
      answerCallbackQuery: async (_id, text) => { h.answers.push(text); },
    },
  });
  return h;
}
const nothingDone = (h: ReturnType<typeof harness>) => { expect(h.signed).toEqual([]); expect(h.calls).toEqual([]); };

describe('merge approvals: asking', () => {
  it('asks once per (task, head); a new head retires the old question and is asked', async () => {
    const h = harness();
    await h.scan();
    await h.scan();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.text.split('\n')[0]).toBe('Approve merging task-7 (Tidy the rules) at aaaaaaa into main?');
    expect(h.sent[0]!.text).toContain(`Commit: ${HEAD}`);
    expect(h.sent[0]!.text).toMatch(/Why: sensitive paths .*: CLAUDE\.md/);
    expect(h.sent[0]!.keyboard).toEqual([[{ text: 'Approve merge', callback_data: `apr:${nonce(1)}` }, { text: 'Not now', callback_data: `nap:${nonce(1)}` }]]);
    h.waiting = [waits(NEXT)];
    await h.scan();
    expect(h.edits.at(-1)).toMatch(/task-7 no longer waits for an approval at aaaaaaa/);
    expect(h.sent).toHaveLength(2);
    expect(h.state().approvals).toMatchObject([{ head: NEXT, status: 'asked' }]);
    await h.press('apr', 1);
    expect(h.answers).toEqual([expect.stringMatching(/expired or was superseded/)]);
    nothingDone(h);
  });

  it('asks nothing while publishing is off, and keeps the questions while the runtime is down', async () => {
    expect(PROJECT_PASSES.map((p) => p.name)).toContain('approvals');
    const h = harness();
    await approvalPass().run(project, { publisher: null, log: () => undefined });
    expect(h.sent).toEqual([]);
    await h.scan();
    h.up = false;
    await h.scan();
    expect(h.state().approvals).toHaveLength(1);
  });

  it('asks again when the message could not be sent, and never about ids that are not a task and a full head', async () => {
    const h = harness();
    h.fail = 'send';
    await expect(h.scan()).rejects.toThrow('telegram is down');
    h.fail = '';
    h.waiting = [waits(), waits(HEAD, '--help'), waits('main')];
    await h.scan();
    expect(h.sent).toHaveLength(1);
  });
});

describe('merge approvals: the press', () => {
  it('"Approve merge" signs for the shown head, records the approval, then queues the integration', async () => {
    const h = harness();
    await h.scan();
    h.waiting = [waits(NEXT)]; // the runtime's report is a claim: it cannot change what the tap signs
    await h.press('apr');
    expect(h.signed).toEqual([{ projectId: project.projectId, taskId: 'task-7', head: HEAD, by: 'telegram' }]);
    expect(h.statusAtSign).toBe('approving');
    expect(h.calls).toEqual([`work approve task-7 --head ${HEAD} --by telegram --signature signed-token --json`, 'work publish task-7 --json']);
    expect(h.edits.at(-1)).toBe('shop: task-7 at aaaaaaa: approved, integration queued.');
    h.waiting = [waits()];
    await h.scan();
    expect(h.sent).toHaveLength(1);
  });

  it('reports a refused approval (nothing queued) and an approval that was not queued, with the host command', async () => {
    const h = harness();
    await h.scan();
    h.fail = 'approve';
    await h.press('apr');
    expect(h.calls).toHaveLength(1);
    expect(h.edits.at(-1)).toMatch(new RegExp(`NOT approved: .*the head moved[^]*minions work approve task-7 --head ${HEAD}`));
    const q = harness();
    await q.scan();
    q.fail = 'publish';
    await q.press('apr');
    expect(q.edits.at(-1)).toMatch(/approved, but the integration was NOT queued: .*the head moved[^]*minions work publish task-7/);
  });

  it('"Not now" signs nothing and the head is not asked about again', async () => {
    const h = harness();
    await h.scan();
    await h.press('nap');
    await h.scan();
    nothingDone(h);
    expect(h.edits.at(-1)).toMatch(/not approved; the task keeps waiting/);
    expect(h.sent).toHaveLength(1);
  });

  it('ignores presses from another user or chat; an unknown or expired nonce answers "expired"', async () => {
    const h = harness();
    await h.scan();
    await h.press('apr', 1, 777);
    await h.press('apr', 1, OWNER, -100);
    expect(h.answers).toEqual([]);
    await h.press('apr', 9);
    h.now += PROMPT_TTL_MS + 1;
    await h.press('apr');
    expect(h.answers).toEqual([expect.stringMatching(/expired/), expect.stringMatching(/expired/)]);
    await h.scan();
    expect(h.edits.at(-1)).toMatch(/this question expired; nothing was approved/);
    expect(h.sent).toHaveLength(1);
    nothingDone(h);
  });

  it('a press interrupted by a crash is not signed again; the next pass tells the owner', async () => {
    const h = harness();
    await h.scan();
    h.setState({ ...h.state(), approvals: h.state().approvals!.map((a) => ({ ...a, status: 'approving' as const })) });
    await h.press('apr');
    expect(h.answers).toEqual(['Already being handled.']);
    await h.scan();
    expect(h.edits.at(-1)).toMatch(/the approval was interrupted; it may not be recorded/);
    expect(h.sent).toHaveLength(1);
    nothingDone(h);
  });
});

describe('merge approvals: state.json', () => {
  let env: ReturnType<typeof withHome>;
  beforeEach(() => { env = withHome(); });
  afterEach(() => env.cleanup());

  it('keeps the publish prompts of a file written before merge approvals, and round-trips the new questions', async () => {
    const old = { version: 1, handled: ['p/cr_1'], prompts: [{ nonce: nonce(5), projectId: randomUUID(), requestId: null, base: 'main', sha: HEAD, mode: 'direct', commits: 1, tasks: [], summary: null, messageId: 3, askedAt: '2026-12-23T10:00:00Z', status: 'asked' }] };
    mkdirSync(publisherPaths().dir, { recursive: true });
    writeFileSync(publisherPaths().stateJson, JSON.stringify(old));
    const st = await fileStateStore.load();
    expect(st).toEqual(old);
    st.approvals = [{ nonce: nonce(6), projectId: project.projectId, taskId: 'task-7', head: HEAD, messageId: null, askedAt: '2026-12-23T10:00:00Z', status: 'asked' }];
    await fileStateStore.save(st);
    expect(await fileStateStore.load()).toEqual(st);
  });
});
