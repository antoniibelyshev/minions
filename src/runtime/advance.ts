// The decision table after a recorded result (docs/design/autonomy.md Decision 1): when the autopilot dispatcher may
// move the task on by itself, and when it holds the task for the coordinator's judgement.
import type { RecordResponse, Scheduler } from './scheduler.js';

/** Why the dispatcher holds a task after a record (handled by the coordinator, see the orchestrate skill). */
export type RecordDecisionKind =
  /** The result was rejected (`correctionAllowed`: one automatic correction) or stored unvalidated after the correction. */
  | 'invalid'
  /** A drain partial: the stage stays runnable once the drain ends. */
  | 'draining'
  /** The repair-cycle limit was reached: rethink the task. */
  | 'replan'
  /** The worker reported needs_split: create the children. */
  | 'needs-split'
  /** A producer reported needs_changes: the task returned for re-planning. */
  | 'needs-changes'
  /** The task waits for the owner (e.g. a host-signed merge approval). */
  | 'awaiting-human'
  /** The local integration was queued or did not complete: report it (retry with `work publish`). */
  | 'publication'
  /** The worker reported blocked, or a reviewer waits only for evidence the worker sandbox refuses. */
  | 'blocked'
  /** A partial result (not a drain): re-dispatch with the remaining work, or split. */
  | 'partial'
  /** A QA sweep returned findings: create one backlog task per finding. */
  | 'qa-findings';

export interface RecordDecision {
  kind: RecordDecisionKind;
  /** One line on why (the record message). */
  message: string;
  taskId?: string;
  errors?: string[]; correctionAllowed?: boolean; unvalidated?: boolean;
  findings?: number;
  /** The task waits because of the worker sandbox: the line of the result that names the refused operation or the pending evidence. */
  sandboxRefusal?: string;
}

/** The worker result fields read back after a valid record. */
export interface StoredResult { status?: string; summary?: string; findings?: unknown[]; nextAction?: string }

/** How a result names an operation the worker sandbox refused (macOS Seatbelt answers EPERM). */
const SANDBOX_REFUSAL = /\bEPERM\b|operation not permitted|\bsandbox\b[^.\n]{0,40}\b(?:refuse|den(?:y|ie)|forbid|block)/i;

/** How a reviewer names the only open point of its request: evidence no sandboxed worker can produce (templates/plugin/agents/reviewer.md). */
const EVIDENCE_PENDING = /^\W*evidence pending:/i;

/**
 * The line of a result that names a sandbox refusal (`blocked`) or evidence that is pending because of one
 * (`needs_changes`, only when every finding is such a line: any other finding needs a repair), clipped; null when the
 * task waits for something else.
 */
export function sandboxRefusal(worker: StoredResult): string | null {
  const findings = worker.findings ?? [];
  let line: string | undefined;
  if (worker.status === 'blocked') {
    const lines = [worker.summary, ...findings, worker.nextAction].flatMap((t) => (typeof t === 'string' ? t.split('\n') : []));
    line = lines.find((l) => SANDBOX_REFUSAL.test(l))?.trim();
  } else if (worker.status === 'needs_changes' && findings.every((f) => typeof f === 'string' && EVIDENCE_PENDING.test(f))) {
    line = (findings[0] as string | undefined)?.trim();
  }
  if (!line) return null;
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** The hold text of a sandbox refusal: what was refused and the two ways to get the evidence. */
function sandboxRefusalMessage(r: RecordResponse, refusal: string, sweep: boolean): string {
  const again = r.to === 'changes-requested' ? 'set its status to `reviewing` so the review runs again on that head' : 'set its status back so its stage runs again';
  const spec = JSON.stringify({ command: '<the refused command>', ref: sweep ? 'base' : `task:${r.taskId}`, wallMinutes: 30 });
  return `${r.message} Sandbox refusal: the worker sandbox refused an operation, the task itself did not fail ("${refusal}"). `
    + `Another worker cannot produce this evidence either. Get it for head ${r.headSha ?? '(see the task)'} in one of two ways: `
    + `(1) a job task, which runs outside the worker sandbox: \`minions backlog create --title "<title>" --status ready --key evidence:${r.taskId}:<n> --job '${spec}' --json\`, then \`minions work job start <its id>\`; `
    + `(2) the owner runs the command on the host at that head. `
    + `Then note the command, the result and the full head SHA on ${r.taskId} (\`minions backlog note\`) and ${again}.`;
}

/** The decision a recorded result needs from the coordinator, or null when the task moves on by itself. */
export function recordDecision(sched: Scheduler, r: RecordResponse, worker: StoredResult): RecordDecision | null {
  const at = { taskId: r.taskId, message: r.message };
  if (!r.valid) {
    return { kind: 'invalid', ...at, errors: r.errors ?? [], correctionAllowed: !!r.correctionAllowed, ...(r.unvalidated ? { unvalidated: true } : {}) };
  }
  if (r.drain) return { kind: 'draining', ...at };
  if (r.replan) return { kind: 'replan', ...at };
  if (r.needsSplit) return { kind: 'needs-split', ...at };
  const pub = r.publication;
  if (pub && pub.state !== 'published') return { kind: pub.state === 'awaiting-approval' ? 'awaiting-human' : 'publication', ...at };
  const lease = sched.db.lease(r.leaseId);
  const sweep = !!lease && sched.isSweepLease(lease);
  const refusal = sandboxRefusal(worker);
  // A repair cannot produce the evidence a reviewer still waits for: the coordinator gets it, then the review runs again.
  if (r.to === 'blocked' || (r.to === 'changes-requested' && refusal)) {
    return { kind: 'blocked', ...at, ...(refusal ? { message: sandboxRefusalMessage(r, refusal, sweep), sandboxRefusal: refusal } : {}) };
  }
  if (r.to === 'awaiting-human') return { kind: 'awaiting-human', ...at };
  if (worker.status === 'partial') return { kind: 'partial', ...at };
  if (worker.status === 'needs_changes' && !sweep && r.to !== 'changes-requested') return { kind: 'needs-changes', ...at };
  if (sweep && (worker.findings?.length ?? 0) > 0) return { kind: 'qa-findings', ...at, findings: worker.findings!.length };
  return null;
}
