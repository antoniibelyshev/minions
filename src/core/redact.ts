import { redact } from './output.js';

/**
 * The shared secret scrub (task-195): one set of rules for text that is stored or handed on, used by the
 * context-reset handoff, the /observe bundle scrub (src/runtime/observation.ts), and the backlog write paths and
 * `backlog show` (src/backlog/commands.ts). It is the CLI-wide {@link redact} (token prefixes, bot tokens, Bearer)
 * plus the extra shapes below.
 */
const EXTRA_SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bsk-(?!ant-)[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, 'xox-[REDACTED]'],
  [/\b(password|passwd|pwd|secret|client[_-]?secret|token|api[_-]?key|access[_-]?key)(\s*[:=]\s*)(["']?)[^\s"']{8,}\3/gi, '$1$2[REDACTED]'],
  [/(\/\/[^\s:/@]+:)[^\s@/]{3,}@/g, '$1[REDACTED]@'],
];

/**
 * Any non-empty value after a secret-like key and a `:`/`=` separator on the same line (task-49: the generic
 * pattern above needs 8+ characters, so `password: hunter2` slipped through). The key may carry prefixes
 * (`DB_PASSWORD`, `client_secret`, `x-api-key`) and JSON quotes (`"token": "abc"`); quoted values are masked
 * whole. Plain words without a separator ("the token total") stay. `pwd` is left to the long-value pattern:
 * `pwd: /tmp` is usually a path.
 */
const SECRET_KEY_VALUE = /\b((?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret[_-]?key|credentials?)["']?[ \t]*[:=][ \t]*)(?!\[REDACTED)("[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi;

const maskSecretValue = (_m: string, head: string, value: string): string => {
  const q = value[0] === '"' || value[0] === "'" ? value[0] : '';
  return `${head}${q}[REDACTED]${q}`;
};

/** Masks credential-shaped substrings; returns the text and how many were masked. */
export function scrubCredentials(text: string): { text: string; redactions: number } {
  const marks = (s: string) => (s.match(/\[REDACTED/g) ?? []).length;
  let out = redact(text);
  for (const [re, rep] of EXTRA_SECRET_PATTERNS) out = out.replace(re, rep);
  out = out.replace(SECRET_KEY_VALUE, maskSecretValue);
  return { text: out, redactions: Math.max(0, marks(out) - marks(text)) };
}
