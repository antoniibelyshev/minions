#!/usr/bin/env node
// A fake interactive claude for the startup prompt tests (task-261). Never talks to a model. $FAKE_CLAUDE_DIR/start.json:
// {prompts: [text], delayMs}. Each prompt preselects "No, exit" as Claude Code does: only the answer "y" goes on, a bare
// Enter exits 1. After the prompts (and the delay) it runs the SessionStart hooks of --settings, as Claude Code does when
// the session starts, and stays. Its CLAUDE_CONFIG_DIR and every answer are appended to $FAKE_CLAUDE_DIR/log.jsonl.
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const dir = process.env.FAKE_CLAUDE_DIR;
const log = (o) => appendFileSync(join(dir, 'log.jsonl'), JSON.stringify(o) + '\n');
const { prompts = [], delayMs = 0 } = JSON.parse(readFileSync(join(dir, 'start.json'), 'utf8'));
const settings = JSON.parse(process.argv[process.argv.indexOf('--settings') + 1]);
log({ ev: 'start', configDir: process.env.CLAUDE_CONFIG_DIR ?? null });

const answers = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
for (const p of prompts) {
  process.stdout.write(`\x1b[2J\x1b[H${p}\n> No, exit\n  Yes\n`);
  const { value } = await answers.next();
  log({ ev: 'answer', prompt: p, value });
  if (value !== 'y') process.exit(1);
}
await new Promise((r) => setTimeout(r, delayMs));
for (const h of (settings.hooks?.SessionStart ?? []).flatMap((e) => e.hooks)) {
  execSync(h.command, { input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }) });
}
process.stdout.write('\x1b[2J\x1b[Hsession started\n');
setInterval(() => undefined, 1000);
