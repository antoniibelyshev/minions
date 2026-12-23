import { stripControlChars } from './control-chars.js';
import { EXIT_CODES, MinionsError, type ErrorCode } from './errors.js';

const SECRET_PATTERNS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_[REDACTED]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(bot)?\d{6,12}:[A-Za-z0-9_-]{30,}/g, '[REDACTED_BOT_TOKEN]'],
  [/\bthub_[A-Za-z0-9_-]{20,}/g, 'thub_[REDACTED]'],
  // OpenAI API keys (sk-…, sk-proj-…, sk-svcacct-…), the `codex` credential; after the Anthropic pattern.
  [/\bsk-[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]'],
];

/** Human-readable text for the terminal: secrets masked, escape sequences and control characters (except newline/tab) removed. */
const terminalText = (text: string): string => stripControlChars(redact(text));

/** Masks credential-shaped substrings (Anthropic and OpenAI keys, GitHub tokens, Bearer tokens, Telegram bot tokens). */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

const redactDeep = (v: unknown): unknown => JSON.parse(redact(JSON.stringify(v ?? null)));

/**
 * JSON.stringify with every control character escaped: it already escapes C0, but leaves DEL and C1
 * (U+007F-U+009F) raw, which terminals interpret (U+009B is CSI, U+009D is OSC). The result is still
 * valid JSON that parses to the same value, and safe to show on a terminal or pass through a filter.
 */
export function jsonLine(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function emit(data: unknown, opts: { json: boolean; human?: (d: any) => string }): void {
  if (opts.json) {
    process.stdout.write(jsonLine({ ok: true, data: redactDeep(data) }) + '\n');
    return;
  }
  const text = opts.human ? opts.human(data) : typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  if (text) process.stdout.write(terminalText(text).replace(/\n?$/, '\n'));
}

export function toMinionsError(err: unknown): MinionsError {
  if (err instanceof MinionsError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  return new MinionsError('INTERNAL', msg, 'This is likely a bug; rerun with MINIONS_DEBUG=1 for a stack trace.');
}

/** Formats an error for output without exiting. Returns the exit code. */
export function reportError(err: unknown, opts: { json: boolean }): number {
  const e = toMinionsError(err);
  if (opts.json) {
    const error: Record<string, unknown> = { code: e.code, message: redact(e.message) };
    if (e.hint) error.hint = redact(e.hint);
    if (e.details !== undefined) error.details = redactDeep(e.details);
    process.stdout.write(jsonLine({ ok: false, error }) + '\n');
  } else {
    process.stderr.write(`error [${e.code}]: ${terminalText(e.message)}\n`);
    if (e.hint) process.stderr.write(`hint: ${terminalText(e.hint)}\n`);
  }
  if (process.env.MINIONS_DEBUG === '1' && err instanceof Error && err.stack) process.stderr.write(redact(err.stack) + '\n');
  return EXIT_CODES[e.code as ErrorCode] ?? 1;
}

/** The error of an `ok:false` envelope in `stdout` (last line), or null when it is anything else. */
export function parseErrorEnvelope(stdout: string): { code: string; message: string; hint?: string } | null {
  const line = stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  try {
    const env = JSON.parse(line) as { ok?: boolean; error?: { code?: unknown; message?: unknown; hint?: unknown } };
    if (env.ok !== false || !env.error || typeof env.error.message !== 'string') return null;
    return { code: typeof env.error.code === 'string' ? env.error.code : 'INTERNAL', message: env.error.message,
      ...(typeof env.error.hint === 'string' ? { hint: env.error.hint } : {}) };
  } catch { return null; }
}

/** Top-level handler: reports and exits with EXIT_CODES[code]. */
export function handleError(err: unknown, opts: { json: boolean }): never {
  process.exit(reportError(err, opts));
}
