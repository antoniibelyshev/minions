// Modes of the host-provisioned secret files (Claude key copy, token copies, owner secrets): owner-only, dir 0700 and
// files 0600. Only the owner's own processes read them (the host runtime runs as the owner).
import { chmod, lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureDir } from '../core/fsutil.js';

export const SECRET_DIR_MODE = 0o700;
export const SECRET_FILE_MODE = 0o600;

/**
 * Creates the secrets dir (0700) and narrows it and the regular files already in it to the owner-only modes (a file
 * an earlier minions wrote 0640 is narrowed to 0600). Symlinks are never followed.
 */
export async function prepareSecretsDir(dir: string): Promise<void> {
  await ensureDir(dir, SECRET_DIR_MODE);
  await chmod(dir, SECRET_DIR_MODE);
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const st = await lstat(path).catch(() => null);
    if (st?.isFile() && (st.mode & 0o777) !== SECRET_FILE_MODE) await chmod(path, SECRET_FILE_MODE);
  }
}
