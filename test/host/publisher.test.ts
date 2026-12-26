// The host publisher's decisions (docs/design/autonomy.md Decision 17), with a fake bot, fake per-project operations and
// an in-memory state: who may press, what a press is bound to, and what the owner is told. The git side
// (planPublish / publishCommit) is test/host/publish-git.test.ts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ChangeRequestView } from '../../src/runtime/change-requests.js';
import type { PublishMode, PublishPlan, PublishResult } from '../../src/host/publish.js';
import {
  applyFromTerminal, callbackData, fileStateStore, parseCallback, promptText, PROJECT_PASSES, publishPass, PublisherCore, runProjectPasses, type ProjectPass, type PublisherOps, type PublisherProject, type PublisherState, type StateStore,
} from '../../src/host/publisher.js';
import type { TelegramUpdate } from '../../packages/telegram-channel/src/index.js';

const OWNER = 4242;
const SHA = '1'.repeat(40);
const OTHER = '2'.repeat(40);
const project: PublisherProject = { projectId: '11111111-1111-4111-8111-111111111111', name: 'shop', repoPath: '/repo/shop', baseBranch: 'main' };

const request = (over: Partial<ChangeRequestView> & { sha?: string } = {}): ChangeRequestView => ({
  id: 'cr_0000000a', kind: 'publish', payload: { base: 'main', sha: over.sha ?? SHA, tasks: ['task-1', 'task-2'] }, reason: 'Checkout flow and fixes',
  createdAt: '2026-11-14T10:00:00Z', status: 'proposed', updatedAt: '2026-11-14T10:00:00Z', detail: null, summary: 'publish', ...over,
});
const plan = (over: Partial<PublishPlan> = {}): PublishPlan => ({
  base: 'main', sha: SHA, remote: 'origin', remoteUrl: 'git@github.com:o/shop.git', from: '0'.repeat(40), commits: 3, subjects: ['Add checkout', 'Fix cart'], files: 4, hits: [], refusal: null, ...over,
});

function harness(o: { requests?: ChangeRequestView[] | null; plan?: (sha: string | null) => PublishPlan | null; mode?: () => PublishMode } = {}) {
  let st: PublisherState = { version: 1, prompts: [], handled: [] };
  const state: StateStore = { load: async () => structuredClone(st), save: async (s) => { st = structuredClone(s); } };
  const sent: { text: string; keyboard?: unknown }[] = [];
  const edits: { id: number; text: string }[] = [];
  const answers: string[] = [];
  const marks: [string, string, string][] = [];
  const published: { sha: string; mode: PublishMode }[] = [];
  const prepared: (string | null)[] = [];
  let requests = o.requests === undefined ? [request()] : o.requests;
  let msg = 100;
  const ops: PublisherOps = {
    projects: async () => [project],
    requests: async () => requests,
    mark: async (_p, id, status, detail) => {
      marks.push([id, status, detail]);
      if (requests) requests = requests.map((r) => (r.id === id ? { ...r, status } : r));
    },
    prepare: async (_p, sha) => { prepared.push(sha); const p = o.plan ? o.plan(sha) : plan({ sha: sha ?? SHA }); return { plan: p, tasks: ['task-7'] }; },
    mode: async () => o.mode?.() ?? 'direct',
    publish: async (_p, pl, mode): Promise<PublishResult> => {
      published.push({ sha: pl.sha, mode });
      return { mode, base: 'main', sha: pl.sha, ref: mode === 'direct' ? 'refs/heads/main' : `refs/heads/minions/publish-${pl.sha.slice(0, 12)}`, prUrl: mode === 'direct' ? null : 'https://github.com/o/shop/pull/9',
        checkout: mode === 'direct' ? { action: 'fast-forward', reason: 'ok', base: 'main', from: null, to: pl.sha, applied: true } : null,
        ...(mode === 'direct' ? {} : { note: 'still open and not updated: https://github.com/o/shop/pull/8' }) };
    },
  };
  const bot = {
    sendMessage: async (chatId: number, text: string, opt: { keyboard?: unknown } = {}) => { expect(chatId).toBe(OWNER); sent.push({ text, keyboard: opt.keyboard }); return ++msg; },
    editMessageText: async (_c: number, id: number, text: string) => { edits.push({ id, text }); },
    answerCallbackQuery: async (_id: string, text: string) => { answers.push(text); },
  };
  let n = 0;
  const core = new PublisherCore({ bot, ownerId: OWNER, ops, state, nonce: () => (++n).toString(16).padStart(24, '0') });
  return {
    core, bot, sent, edits, answers, marks, published, prepared,
    state: () => st,
    setRequests: (r: ChangeRequestView[] | null) => { requests = r; },
  };
}

let uid = 1;
const press = (data: string, from = OWNER, chat = OWNER): TelegramUpdate => ({ update_id: uid++, callback_query: { id: `cb${uid}`, data, from: { id: from }, message: { message_id: 101, chat: { id: chat } } } });
const message = (text: string, o: { from?: number; chat?: number; type?: string; forwarded?: boolean } = {}): TelegramUpdate =>
  ({ update_id: uid++, message: { message_id: 5, text, from: { id: o.from ?? OWNER }, chat: { id: o.chat ?? OWNER, type: o.type ?? 'private' }, ...(o.forwarded ? { forward_date: 1 } : {}) } });

describe('publisher: asking', () => {
  it('asks the owner once per new request, with the facts from git and the coordinator\'s words quoted', async () => {
    const h = harness();
    await h.core.scan();
    await h.core.scan();
    expect(h.sent).toHaveLength(1);
    const { text, keyboard } = h.sent[0]!;
    expect(text.split('\n')[0]).toBe(`Publish 3 commits (tasks task-1, task-2) to main at ${SHA.slice(0, 7)}?`);
    expect(text).toContain('Coordinator\'s summary: "Checkout flow and fixes"');
    expect(text).toContain(`Commit: ${SHA}`);
    expect(keyboard).toEqual([[{ text: 'Publish', callback_data: callbackData('pub', '1'.padStart(24, '0')) }, { text: 'Not now', callback_data: callbackData('not', '1'.padStart(24, '0')) }]]);
    expect(h.state().prompts).toMatchObject([{ requestId: 'cr_0000000a', sha: SHA, commits: 3, mode: 'direct', status: 'asked' }]);
    expect(h.prepared).toEqual([SHA]);
  });

  it('refuses a request whose range has a secret, tells the owner, and never asks', async () => {
    const h = harness({ plan: () => plan({ hits: [{ kind: 'secret-file', path: '.env', detail: 'x' }], refusal: { code: 'scan', message: 'the outgoing range has 1 finding(s): .env: x' } }) });
    await h.core.scan();
    expect(h.marks).toEqual([['cr_0000000a', 'rejected', 'the outgoing range has 1 finding(s): .env: x']]);
    expect(h.sent.map((s) => s.text)).toEqual([expect.stringMatching(/^shop: not asking about publish request cr_0000000a: the outgoing range has 1 finding/)]);
    expect(h.sent[0]!.keyboard).toBeUndefined();
    await h.core.scan();
    expect(h.marks).toHaveLength(1);
  });

  it('marks a request rejected without a remote (publishing unavailable) and retries a failed fetch later', async () => {
    const none = harness({ plan: () => plan({ refusal: { code: 'no-remote', message: 'publishing is unavailable: the checkout has no git remote "origin"' } }) });
    await none.core.scan();
    expect(none.marks[0]).toEqual(['cr_0000000a', 'rejected', expect.stringMatching(/publishing is unavailable/)]);
    expect(none.sent).toHaveLength(0);
    const flaky = harness({ plan: () => plan({ refusal: { code: 'fetch-failed', message: 'git fetch origin main failed: timeout' } }) });
    await flaky.core.scan();
    expect(flaky.marks).toHaveLength(0);
    expect(flaky.core.lastErrors.get(project.projectId)).toMatch(/fetch origin main failed/);
  });

  it('rejects a request for another base branch or a malformed one', async () => {
    const h = harness({ requests: [request({ payload: { base: 'release', sha: SHA } }), request({ id: 'cr_0000000b', payload: { base: 'main', sha: 'HEAD' } })] });
    await h.core.scan();
    expect(h.marks.map((m) => m[0])).toEqual(['cr_0000000a', 'cr_0000000b']);
    expect(h.sent).toHaveLength(0);
  });

  it('a superseded request loses its buttons', async () => {
    const h = harness();
    await h.core.scan();
    h.setRequests([]);
    await h.core.scan();
    expect(h.edits.at(-1)!.text).toMatch(/was superseded or closed; nothing was pushed/);
    await h.core.handleUpdate(press(callbackData('pub', '1'.padStart(24, '0'))));
    expect(h.answers).toEqual([expect.stringMatching(/expired or was superseded/)]);
    expect(h.published).toEqual([]);
  });
});

describe('publisher: who may press, and what a press publishes', () => {
  const nonce = '1'.padStart(24, '0');

  it('drops presses from anyone but the owner, or outside the owner\'s private chat, without a reply', async () => {
    const h = harness();
    await h.core.scan();
    await h.core.handleUpdate(press(callbackData('pub', nonce), 777));
    await h.core.handleUpdate(press(callbackData('pub', nonce), OWNER, -100123));
    await h.core.handleUpdate(press('pub:not-a-nonce'));
    expect(h.answers).toEqual([]);
    expect(h.published).toEqual([]);
    expect(h.marks).toEqual([]);
  });

  it('publishes exactly the SHA the owner was shown, even if the request row changed after the prompt', async () => {
    const h = harness();
    await h.core.scan();
    // The runtime row is agent-writable: point it at another commit after the prompt went out.
    h.setRequests([request({ sha: OTHER, status: 'proposed' })]);
    await h.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(h.prepared).toEqual([SHA, SHA]);
    expect(h.published).toEqual([{ sha: SHA, mode: 'direct' }]);
    expect(h.marks.map((m) => m[1])).toEqual(['confirmed', 'applied']);
    expect(h.marks[1]![2]).toBe(`pushed ${SHA} to origin/main`);
    expect(h.edits.at(-1)!.text).toMatch(/^shop: published\. pushed .* Your checkout was fast-forwarded/);
    expect(h.state().prompts).toEqual([]);
    expect(h.state().handled).toContain(`${project.projectId}/cr_0000000a`);
  });

  it('binds the mode shown at the prompt: a later config change does not turn a PR into a direct push', async () => {
    let mode: PublishMode = 'pull-request';
    const h = harness({ mode: () => mode });
    await h.core.scan();
    mode = 'direct';
    await h.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(h.published).toEqual([{ sha: SHA, mode: 'pull-request' }]);
    expect(h.marks.at(-1)![2]).toMatch(/pull request https:\/\/github.com\/o\/shop\/pull\/9; still open and not updated/);
    expect(h.edits.at(-1)!.text).toMatch(/pull\/9; still open and not updated: .*pull\/8/);
  });

  it('a second press while publishing does nothing; "Not now" rejects the request', async () => {
    const h = harness();
    await h.core.scan();
    const st = h.state();
    st.prompts[0]!.status = 'publishing';
    await (h.core as unknown as { state: StateStore }).state.save(st);
    await h.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(h.answers).toEqual(['Already being handled.']);
    expect(h.published).toEqual([]);

    const n = harness();
    await n.core.scan();
    await n.core.handleUpdate(press(callbackData('not', nonce)));
    expect(n.marks).toEqual([['cr_0000000a', 'rejected', 'the owner chose "Not now" in Telegram']]);
    expect(n.published).toEqual([]);
    expect(n.edits.at(-1)!.text).toMatch(/not published/);
  });

  it('re-checks at the press: origin moved, so nothing is pushed and the request fails', async () => {
    let calls = 0;
    const h = harness({ plan: (sha) => (++calls === 1 ? plan({ sha: sha! }) : plan({ sha: sha!, refusal: { code: 'diverged', message: 'origin/main moved' } })) });
    await h.core.scan();
    await h.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(h.published).toEqual([]);
    expect(h.marks.map((m) => m[1])).toEqual(['confirmed', 'failed']);
    expect(h.edits.at(-1)!.text).toMatch(/NOT published .*origin\/main moved/);
  });

  it('refuses a press when the request was closed in the meantime', async () => {
    const h = harness();
    await h.core.scan();
    h.setRequests([request({ status: 'expired' })]);
    await h.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(h.published).toEqual([]);
    expect(h.marks).toEqual([['cr_0000000a', 'rejected', 'the request was superseded or closed before the press']]);
  });
});

describe('publisher: upgrade requests (one approval path for both kinds)', () => {
  const upgrade = (over: Partial<ChangeRequestView> = {}): ChangeRequestView => request({ id: 'cr_0000000u', kind: 'upgrade', payload: {}, reason: 'new minions release', summary: 'upgrade', ...over });
  const nonceOf = (h: ReturnType<typeof harness>, kind: string) => h.state().prompts.find((p) => (p.kind ?? 'publish') === kind)!.nonce;

  it('asks about an open upgrade request next to a publish request, with the same poll; neither replaces the other', async () => {
    const h = harness({ requests: [request(), upgrade()] });
    await h.core.scan();
    await h.core.scan();
    expect(h.sent).toHaveLength(2);
    const up = h.sent.find((s) => s.text.startsWith('Upgrade shop?'))!;
    expect(up.text).toContain('(upgrade)');
    expect(up.text).toContain('Coordinator\'s reason: "new minions release"');
    const n = nonceOf(h, 'upgrade');
    expect(up.keyboard).toEqual([[{ text: 'Approve', callback_data: callbackData('pub', n) }, { text: 'Not now', callback_data: callbackData('not', n) }]]);
    expect(h.state().prompts.map((p) => p.kind)).toEqual(['upgrade', 'publish']);
    expect(h.prepared).toEqual([SHA]); // an upgrade request plans no push
  });

  it.each([['publish', request()], ['upgrade', upgrade()]] as const)('a %s question whose send failed is asked again on the next pass, exactly once', async (kind, r) => {
    const h = harness({ requests: [r] });
    const send = vi.spyOn(h.bot, 'sendMessage').mockRejectedValueOnce(new Error('hub is down'));
    await h.core.scan();
    expect(h.state().prompts).toEqual([]);
    expect(h.core.lastErrors.get(project.projectId)).toBe('hub is down');
    for (let i = 0; i < 3; i++) await h.core.scan();
    expect(send).toHaveBeenCalledTimes(2);
    expect(h.sent).toHaveLength(1);
    expect(h.state().prompts).toMatchObject([{ kind, requestId: r.id, status: 'asked', messageId: 101 }]);
  });

  it('/publish whose re-ask failed to send leaves the question to the next pass', async () => {
    const h = harness();
    await h.core.scan();
    vi.spyOn(h.bot, 'sendMessage').mockRejectedValueOnce(new Error('hub is down'));
    await expect(h.core.handleUpdate(message('/publish shop'))).rejects.toThrow('hub is down');
    await h.core.scan();
    expect(h.sent).toHaveLength(2);
    expect(h.state().prompts).toMatchObject([{ requestId: 'cr_0000000a', status: 'asked', messageId: 102 }]);
  });

  it('approve marks the upgrade request confirmed by the owner and runs nothing else', async () => {
    const h = harness({ requests: [upgrade()] });
    await h.core.scan();
    await h.core.handleUpdate(press(callbackData('pub', nonceOf(h, 'upgrade'))));
    expect(h.marks).toEqual([['cr_0000000u', 'confirmed', expect.stringMatching(/^approved by the owner in Telegram/)]]);
    expect(h.published).toEqual([]);
    expect(h.prepared).toEqual([]);
    expect(h.edits.at(-1)!.text).toMatch(/upgrade request cr_0000000u approved\. The host service applies it once no worker runs/);
    expect(h.state().prompts).toEqual([]);
    expect(h.state().handled).toContain(`${project.projectId}/cr_0000000u`);
    await h.core.scan(); // confirmed: not asked again
    expect(h.sent).toHaveLength(1);
  });

  it('"Not now" rejects it; a request taken or superseded meanwhile loses its buttons and is not marked', async () => {
    const n = harness({ requests: [upgrade()] });
    await n.core.scan();
    await n.core.handleUpdate(press(callbackData('not', nonceOf(n, 'upgrade'))));
    expect(n.marks).toEqual([['cr_0000000u', 'rejected', 'the owner chose "Not now" in Telegram']]);

    const t = harness({ requests: [upgrade()] });
    await t.core.scan();
    const nonce = nonceOf(t, 'upgrade');
    t.setRequests([upgrade({ status: 'confirmed', detail: 'the host service is applying it' })]);
    await t.core.handleUpdate(press(callbackData('pub', nonce)));
    expect(t.marks).toEqual([]);
    expect(t.edits.at(-1)!.text).toMatch(/superseded, taken or closed before the press/);
    // The update pass applied it while the question was open: "Not now" must not claim it was cancelled.
    const late = harness({ requests: [upgrade()] });
    await late.core.scan();
    expect(late.sent[0]!.text).toContain('The host service applies it once no worker runs');
    late.setRequests([]);
    await late.core.handleUpdate(press(callbackData('not', nonceOf(late, 'upgrade'))));
    expect(late.marks).toEqual([]);
    expect(late.edits.at(-1)!.text).toMatch(/taken or closed before the press; nothing changed/);
    const r = harness({ requests: [upgrade()] });
    await r.core.scan();
    r.setRequests([upgrade({ status: 'applied' })]);
    await r.core.scan();
    expect(r.edits.at(-1)!.text).toMatch(/upgrade request cr_0000000u was superseded, taken or closed on the host/);
    expect(r.state().prompts).toEqual([]);
  });

  it('/publish re-asks only the publish prompt', async () => {
    const h = harness({ requests: [upgrade()] });
    await h.core.scan();
    await h.core.handleUpdate(message('/publish shop'));
    expect(h.prepared).toEqual([null]);
    expect(h.state().prompts.map((p) => p.kind)).toEqual(['upgrade', 'publish']);
  });

  it('a state.json saved before upgrade prompts (no kind) still loads', async () => {
    const home = mkdtempSync(join(tmpdir(), 'publisher-state-'));
    vi.stubEnv('MINIONS_HOME', home);
    try {
      const old = { nonce: '1'.padStart(24, '0'), projectId: project.projectId, requestId: 'cr_0000000a', base: 'main', sha: SHA, mode: 'direct', commits: 3, tasks: [], summary: null, messageId: 7, askedAt: '2026-11-14T10:00:00Z', status: 'asked' };
      const { publisherPaths } = await import('../../src/core/paths.js');
      mkdirSync(publisherPaths().dir, { recursive: true });
      writeFileSync(publisherPaths().stateJson, JSON.stringify({ version: 1, prompts: [old], handled: ['x/cr_00000001'] }));
      const st = await fileStateStore.load();
      expect(st.prompts).toEqual([old]);
      expect(st.handled).toEqual(['x/cr_00000001']);
    } finally { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); }
  });

  it('`settings requests apply <id>` from the terminal: an upgrade request is marked confirmed (dry run: nothing)', async () => {
    const h = harness({ requests: [upgrade()] });
    const ops = (h.core as unknown as { o: { ops: PublisherOps } }).o.ops;
    const pj = { projectId: project.projectId, repoPath: project.repoPath, baseBranch: 'main' } as Parameters<typeof applyFromTerminal>[0];
    const confirm = async () => { throw new Error('an upgrade approval asks nothing'); };
    expect(await applyFromTerminal(pj, 'cr_0000000u', { confirm, dryRun: true, ops })).toMatchObject({ kind: 'upgrade', approved: false });
    expect(h.marks).toEqual([]);
    expect(await applyFromTerminal(pj, 'cr_0000000u', { confirm, ops })).toMatchObject({ kind: 'upgrade', approved: true });
    expect(h.marks).toEqual([['cr_0000000u', 'confirmed', expect.stringMatching(/^approved by the owner in the host terminal/)]]);
    await expect(applyFromTerminal(pj, 'cr_0000000u', { confirm, ops })).rejects.toThrow(/is confirmed, not waiting for an approval/);
    await expect(applyFromTerminal(pj, 'cr_00000009', { confirm, ops })).rejects.toThrow(/No open request cr_00000009/);
  });

  it('`settings requests apply <id>` on a publish request keeps the terminal confirmation', async () => {
    const h = harness();
    const ops = (h.core as unknown as { o: { ops: PublisherOps } }).o.ops;
    const pj = { projectId: project.projectId, repoPath: project.repoPath, baseBranch: 'main' } as Parameters<typeof applyFromTerminal>[0];
    await expect(applyFromTerminal(pj, 'cr_0000000a', { confirm: async () => null, ops })).rejects.toThrow(/needs a confirmation in a terminal/);
    await expect(applyFromTerminal(pj, 'cr_0000000a', { confirm: async () => false, ops })).rejects.toThrow(/Not confirmed/);
    expect(h.published).toEqual([]);
    const r = await applyFromTerminal(pj, 'cr_0000000a', { confirm: async () => true, ops });
    expect(r).toMatchObject({ kind: 'publish', result: { sha: SHA } });
    expect(h.marks.map((m) => m[1])).toEqual(['confirmed', 'applied']);
  });
});

describe('publisher: commands', () => {
  it('/publish <project> asks about the agents\' current base, owner only, never forwarded', async () => {
    const h = harness({ requests: [] });
    await h.core.handleUpdate(message('/publish shop', { from: 999 }));
    await h.core.handleUpdate(message('/publish shop', { forwarded: true }));
    await h.core.handleUpdate(message('/publish shop', { chat: -5, type: 'group' }));
    expect(h.sent).toEqual([]);
    await h.core.handleUpdate(message('/publish shop'));
    expect(h.prepared).toEqual([null]);
    expect(h.sent[0]!.text.split('\n')[0]).toBe(`Publish 3 commits (task task-7) to main at ${SHA.slice(0, 7)}?`);
    expect(h.state().prompts).toMatchObject([{ requestId: null, sha: SHA }]);
    await h.core.handleUpdate(press(callbackData('pub', '1'.padStart(24, '0'))));
    expect(h.published).toEqual([{ sha: SHA, mode: 'direct' }]);
    expect(h.marks).toEqual([]);
  });

  it('/publish lists the projects; unknown text gets the help; an unknown project is named', async () => {
    const h = harness({ requests: [] });
    await h.core.handleUpdate(message('/publish'));
    await h.core.handleUpdate(message('hello'));
    await h.core.handleUpdate(message('/publish nope'));
    expect(h.sent.map((s) => s.text.split('\n')[0])).toEqual(['Projects:', expect.stringMatching(/^minions publisher/), 'No project named "nope". Send /publish for the list.']);
  });

  it('/publish with nothing new says why', async () => {
    const h = harness({ requests: [], plan: () => plan({ refusal: { code: 'up-to-date', message: `origin/main already contains ${SHA.slice(0, 12)}` } }) });
    await h.core.handleUpdate(message('/publish shop'));
    expect(h.sent[0]!.text).toMatch(/^shop: nothing to publish: origin\/main already contains/);
  });
});

describe('publisher: wire formats', () => {
  it('callback data carries only a nonce', () => {
    expect(parseCallback(callbackData('pub', 'ab'.repeat(12)))).toEqual({ action: 'pub', nonce: 'ab'.repeat(12) });
    for (const bad of ['pub:', 'pub:XYZ', `merge:${'a'.repeat(24)}`, `pub:${'a'.repeat(24)}:${SHA}`, 7, null]) expect(parseCallback(bad)).toBeNull();
  });

  it('the question names commits, tasks, base and short SHA; control characters in the summary are stripped', () => {
    const t = promptText({ project: 'p', base: 'main', sha: SHA, commits: 1, tasks: [], mode: 'pull-request', summary: 'evil\u001b[31m', subjects: [], remoteUrl: null });
    expect(t.split('\n')[0]).toBe(`Publish 1 commit to main at ${SHA.slice(0, 7)}?`);
    expect(t).toContain('How: push a branch and open a pull request');
    expect(t).not.toContain('\u001b');
  });
});

describe('host service: per-project passes', () => {
  const other: PublisherProject = { ...project, projectId: '33333333-3333-4333-8333-333333333333', name: 'blog' };

  it('runs every pass for every project in order; a pass that throws is logged and never stops the others', async () => {
    const ran: string[] = [];
    const logs: string[] = [];
    const pass = (name: string, fail = false): ProjectPass => ({ name, run: async (p) => { ran.push(`${name}:${p.name}`); if (fail) throw new Error(`${name} broke`); } });
    await runProjectPasses([project, other], [pass('a'), pass('b', true), pass('c')], { publisher: null, log: (l) => logs.push(l) });
    expect(ran).toEqual(['a:shop', 'b:shop', 'c:shop', 'a:blog', 'b:blog', 'c:blog']);
    expect(logs).toEqual(['host service: shop: b pass failed: b broke', 'host service: blog: b pass failed: b broke']);
  });

  it('publishing is the first pass; it does nothing while publishing is off and asks as before when on', async () => {
    expect(PROJECT_PASSES[0]).toBe(publishPass);
    const h = harness();
    await runProjectPasses([project], PROJECT_PASSES, { publisher: null, log: () => undefined });
    expect(h.sent).toEqual([]);
    await runProjectPasses([project], PROJECT_PASSES, { publisher: h.core, log: () => undefined });
    expect(h.sent).toHaveLength(1);
    expect(h.state().prompts).toHaveLength(1);
  });
});
