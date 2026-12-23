// Files sent with an outbox notification (task-177, `minions notify enqueue --file`; docs/design/telegram-channel.md,
// Outbound tools). A file is checked at enqueue (the CLI runs in the coordinator's process, so it sees the gateway's
// filesystem) and again at send time, since it may have changed in between:
//
// - absolute, an existing regular file, at most 50 MB (Telegram's upload limit for a bot), at most MAX_FILES per item;
// - its real path (symlinks resolved) under an allowed root: the workspace, the state dir, the scratch root or the OS
//   temp dir;
// - never under a denied dir, whatever the root: the secrets (credentials) dir, the channel's state dir, the Claude
//   config dir (CLAUDE_CONFIG_DIR, ~/.claude), any `.claude` path component, or a `.credentials.json` file.
//
// An image (.png .jpg .jpeg .gif .webp) of at most 10 MB goes out as a photo, anything else as a document.
import { realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, sep } from 'node:path';
import { MinionsError } from '../core/errors.js';
import { MAX_FILES } from './outbox.js';
import type { RuntimePaths } from './paths.js';

/** Telegram's upload limit for a bot (sendDocument). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Telegram's photo limit (sendPhoto); a larger image goes out as a document. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const PHOTO_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;

/** Where a sent file may live (`allowed`) and where it never may (`denied`); real paths. */
export interface FileRoots { allowed: string[]; denied: string[] }

/** The real path of `p` when it exists, else `p` itself (a root that does not exist matches nothing anyway). */
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const uniq = (xs: string[]) => [...new Set(xs)];

/** The allowed and denied roots of this runtime (from the paths module and the environment). */
export function fileRoots(paths: Pick<RuntimePaths, 'workspace' | 'state' | 'tmp' | 'secretsDir' | 'telegramStateDir' | 'claudeUserSettings'>,
  env: NodeJS.ProcessEnv = process.env, osTmp: string = tmpdir()): FileRoots {
  return {
    allowed: uniq([paths.workspace, paths.state, paths.tmp, osTmp].map(real)),
    denied: uniq([paths.secretsDir, paths.telegramStateDir, dirname(paths.claudeUserSettings), join(homedir(), '.claude'),
      ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [])].map(real)),
  };
}

const under = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);

/** True when a file of this name and size goes out as a photo. */
export const isPhoto = (path: string, bytes: number): boolean =>
  (PHOTO_EXTENSIONS as readonly string[]).includes(extname(path).toLowerCase()) && bytes <= MAX_PHOTO_BYTES;

export interface CheckedFile { path: string; bytes: number; photo: boolean }

/** Checks one file (see the header); the checked real path. Throws a PRECONDITION MinionsError naming the allowed roots. */
export async function checkOutboxFile(path: string, roots: FileRoots): Promise<CheckedFile> {
  const hint = `Pass an absolute path to a regular file of at most 50 MB under ${roots.allowed.join(', ')} (never secrets or credentials).`;
  const refuse = (why: string): never => { throw new MinionsError('PRECONDITION', `Cannot send ${JSON.stringify(path)}: ${why}.`, hint); };
  if (!isAbsolute(path)) refuse('the path is not absolute');
  let resolved: string;
  try { resolved = await realpath(path); } catch (e) { return refuse((e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such file' : 'it cannot be read'); }
  if (!roots.allowed.some((r) => under(resolved, r))) refuse('it is outside the allowed roots');
  if (roots.denied.some((r) => under(resolved, r)) || resolved.split(sep).includes('.claude') || basename(resolved) === '.credentials.json') {
    refuse('it is in a credentials or Claude config dir');
  }
  const st = await stat(resolved).catch(() => null);
  if (!st?.isFile()) return refuse('it is not a regular file');
  if (st.size > MAX_FILE_BYTES) refuse(`it is ${st.size} bytes (max ${MAX_FILE_BYTES})`);
  return { path: resolved, bytes: st.size, photo: isPhoto(resolved, st.size) };
}

/** Checks the files of one notification (at most MAX_FILES); their checked real paths, in order, without duplicates. */
export async function checkOutboxFiles(files: string[], roots: FileRoots): Promise<string[]> {
  if (files.length > MAX_FILES) throw new MinionsError('PRECONDITION', `At most ${MAX_FILES} files per notification (got ${files.length}).`, 'Send the most useful ones; put the rest in a second notification.');
  const out: string[] = [];
  for (const f of files) out.push((await checkOutboxFile(f, roots)).path);
  return uniq(out);
}
