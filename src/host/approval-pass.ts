// The host service's merge approval pass (docs/design/autonomy.md Decision 27): asks the owner in the publisher bot about
// each integration that waits for a signed merge approval; the owner's tap signs it here and queues the integration again.
//
// The question, its state and the press are in PublisherCore (publisher.ts), next to the publish prompts whose owner check
// and nonce they share. What the runtime reports (task, head, reason) is a claim: the ids are validated before they are
// used as arguments, the reason is only shown, and the token covers exactly the task and head the owner was shown. The
// signing key stays in the host credential store; the runtime gets the token and verifies it, as with `work approve`.
import { displayText } from '../core/control-chars.js';
import { MinionsError } from '../core/errors.js';
import { redact } from '../core/output.js';
import type { StatusReport } from '../runtime/commands.js';
import { oneLine } from '../../packages/telegram-channel/src/index.js';
import { issueApproval } from './approvals.js';
import { loadProjectJson } from './project.js';
import { runtimeHandle, type ProjectPass, type PublisherProject, type RuntimeHandle } from './publisher.js';
import { readRuntime, type TickReads } from './tick-reads.js';
import { parseEnvelope } from './transfer.js';

export interface ApprovalDeps {
  /** Signs with the project's host-held key. */
  issue: (projectId: string, f: { taskId: string; head: string; by: string }) => Promise<{ token: string }>;
  /** The project's runtime; null when it is not prepared. */
  handle(p: PublisherProject): Promise<Pick<RuntimeHandle, 'exec'> | null>;
}

export function realApprovalDeps(): ApprovalDeps {
  return { issue: issueApproval, handle: async (p) => runtimeHandle(p.project ?? await loadProjectJson(p.projectId)) };
}

export interface WaitingApproval { taskId: string; head: string; title?: string | null; detail: string | null }

/** The integrations of the project that wait for a merge approval, or null when the runtime cannot be reached. */
export async function waitingApprovals(d: ApprovalDeps, p: PublisherProject, reads?: TickReads): Promise<WaitingApproval[] | null> {
  const h = await d.handle(p);
  if (!h) return null;
  const s = parseEnvelope<Partial<StatusReport>>(await readRuntime(reads, p, 'status', h.exec), 'status');
  return (s.integration?.awaitingApproval ?? []).filter((w) => /^[A-Za-z0-9][\w.-]*$/.test(w.taskId) && /^[0-9a-f]{40}$/.test(w.head));
}

export function approvalText(p: PublisherProject, w: WaitingApproval): string {
  const title = w.title ? ` (${oneLine(w.title, 120)})` : '';
  return [
    `Approve merging ${w.taskId}${title} at ${w.head.slice(0, 7)} into ${p.baseBranch}?`,
    '',
    `Project: ${displayText(p.name)}`,
    `Commit: ${w.head}`,
    ...(w.detail ? [`Why: ${oneLine(w.detail, 600)}`] : []),
  ].join('\n');
}

/** Signs, records the approval in the runtime (throws when that fails) and queues the integration; returns why it was not queued, or null. */
export async function signAndQueue(d: ApprovalDeps, p: PublisherProject, a: { taskId: string; head: string }): Promise<string | null> {
  const h = await d.handle(p);
  if (!h) throw new MinionsError('PRECONDITION', 'the runtime is not reachable');
  const { token } = await d.issue(p.projectId, { taskId: a.taskId, head: a.head, by: 'telegram' });
  parseEnvelope(await h.exec(['minions', 'work', 'approve', a.taskId, '--head', a.head, '--by', 'telegram', '--signature', token, '--json']), 'work approve');
  try {
    parseEnvelope(await h.exec(['minions', 'work', 'publish', a.taskId, '--json']), 'work publish');
    return null;
  } catch (e) { return redact((e as Error)?.message ?? String(e)).slice(0, 600); }
}

/** Off (the host command is the only way to approve) until `minions auth publisher` is done. */
export function approvalPass(): ProjectPass {
  return { name: 'approvals', run: async (project, ctx) => { if (ctx.publisher) await ctx.publisher.scanApprovals(project, ctx.reads); } };
}
