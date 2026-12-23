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

/** Values shorter than this many UTF-8 bytes are never masked: they would eat ordinary text. */
export const MIN_MASK_BYTES = 8;
const MASK = '[REDACTED]';

/** A value and the encoded forms it may appear in: JSON-escaped, base64 (standard and URL-safe, padded or not), percent-encoded. */
function valueForms(value: string): string[] {
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  const url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  const forms = new Set([value, JSON.stringify(value).slice(1, -1), b64, b64.replace(/=+$/, ''), url, url.replace(/=+$/, ''), encodeURIComponent(value)]);
  return [...forms];
}

/**
 * Masks every known secret value of {@link MIN_MASK_BYTES} or more (and its encoded forms) with `[REDACTED]`, then
 * applies {@link scrubCredentials}. `masked` counts the value occurrences replaced (not the pattern scrubs). Masks
 * keep JSON text valid JSON. Never logs or returns a value.
 */
export function maskValues(text: string, values: readonly string[]): { text: string; masked: number } {
  const forms = new Set<string>();
  for (const v of values) if (Buffer.byteLength(v, 'utf8') >= MIN_MASK_BYTES) for (const f of valueForms(v)) forms.add(f);
  let out = text;
  let masked = 0;
  // Longest first, so a form that contains another is replaced whole.
  for (const f of [...forms].sort((a, b) => b.length - a.length)) {
    const parts = out.split(f);
    if (parts.length === 1) continue;
    masked += parts.length - 1;
    out = parts.join(MASK);
  }
  return { text: scrubCredentials(out).text, masked };
}

/**
 * {@link maskValues} for JSON text: when `text` parses, each string (and key) is masked on its own, so a mask can never
 * change the document's shape; the original text is kept when nothing changes. Text that does not parse is masked whole.
 */
export function maskJsonText(text: string, values: readonly string[]): { text: string; masked: number; json: unknown } {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { const r = maskValues(text, values); return { ...r, json: undefined }; }
  let masked = 0;
  let changed = false;
  const one = (s: string): string => { const r = maskValues(s, values); masked += r.masked; if (r.text !== s) changed = true; return r.text; };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return one(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [one(k), walk(x)]));
    return v;
  };
  const json = walk(doc);
  return { text: changed ? JSON.stringify(json, null, 2) + '\n' : text, masked, json };
}
