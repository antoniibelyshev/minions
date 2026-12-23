// Copy of the credential redaction of minions (src/core/output.ts redact): the package must not import src/.
const SECRET_PATTERNS: [RegExp, string][] = [
  [/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[REDACTED]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, 'github_pat_[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, 'gh*_[REDACTED]'],
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(bot)?\d{6,12}:[A-Za-z0-9_-]{30,}/g, '[REDACTED_BOT_TOKEN]'],
  [/\bthub_[A-Za-z0-9_-]{20,}/g, 'thub_[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]'],
];

/** Masks credential-shaped substrings (Anthropic and OpenAI keys, GitHub tokens, Bearer tokens, Telegram bot tokens). */
export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}
