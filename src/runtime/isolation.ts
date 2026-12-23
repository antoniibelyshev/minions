// The isolation line of `minions status` and `minions doctor` (docs/design/security-gaps.md, package 3): whether the
// per-lease read fences and the sandbox hold for every agent command, or which owner setting opens a way around them.
import type { MinionsConfig } from '../config/schema.js';

export interface IsolationStatus {
  /** on: every agent Bash call runs in the sandbox with its lease's read fences; off: see `causes`. */
  state: 'on' | 'off';
  /** The owner settings that turn it off (empty when on). */
  causes: string[];
}

const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;

export function isolationStatus(cfg: Pick<MinionsConfig, 'coordinator'>): IsolationStatus {
  const c = cfg.coordinator;
  const causes: string[] = [];
  if (c?.sandbox === false) causes.push('coordinator.sandbox is false: agent commands run unsandboxed as your user');
  if (c?.unsandboxedCommands?.length) causes.push(`coordinator.unsandboxedCommands is set (${n(c.unsandboxedCommands.length, 'pattern')} run outside the sandbox)`);
  if (c?.sshHosts?.length) causes.push(`coordinator.sshHosts is set (ssh/scp/rsync to ${n(c.sshHosts.length, 'host')} run outside the sandbox)`);
  return { state: causes.length ? 'off' : 'on', causes };
}

/** One line; red when off and `color` is set (a terminal without NO_COLOR). */
export function humanIsolation(i: IsolationStatus, color = false): string {
  if (i.state === 'on') return 'isolation: on (sandbox with per-lease read fences; known secret values masked in results)';
  const line = `isolation: OFF: ${i.causes.join('; ')}`;
  return color ? `\x1b[31m${line}\x1b[0m` : line;
}

export const ISOLATION_FIX = 'Set coordinator.sandbox true (`minions settings set coordinator.sandbox true`) and keep coordinator.unsandboxedCommands and coordinator.sshHosts empty or narrow.';
