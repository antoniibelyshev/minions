// Markdown-style text to Telegram HTML (parse_mode HTML), a conservative subset (task-178; docs/design/telegram-channel.md,
// "Outbound tools"). Pure, no dependencies.
//
// Converted: **x** and __x__ to <b>, ~~x~~ to <s>, `x` to <code>, fenced ``` blocks to <pre> (language ignored), a
// "# heading" line (1-6 #) to <b>, a leading "- " or "* " list marker to "• ". Everything else is HTML-escaped (& < >)
// and left as typed: single * or _ (file_names, glob*patterns), [links](url), bare URLs. A marker without its closing
// partner on the same line stays literal, so the output is always well-formed: tags never cross and every tag closes
// (an unterminated fence is closed at the end of the text).

/** Escapes the three characters Telegram's HTML parser reads (& < >). */
export const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const FENCE_OPEN = /^\s{0,3}```[^`]*$/;
const FENCE_CLOSE = /^\s{0,3}```\s*$/;

/** True when `text` (starting inside a fenced block when `openAtStart`) ends inside a fenced block. */
export function endsInFence(text: string, openAtStart = false): boolean {
  let open = openAtStart;
  for (const line of text.split('\n')) if (open ? FENCE_CLOSE.test(line) : FENCE_OPEN.test(line)) open = !open;
  return open;
}

/** One unit of a line: a single character, or an already-rendered inline code span (atomic). */
type Unit = { ch: string } | { html: string };

const PAIRS: { marker: string; tag: string; intraword: boolean }[] = [
  { marker: '**', tag: 'b', intraword: true },
  { marker: '__', tag: 'b', intraword: false },
  { marker: '~~', tag: 's', intraword: true },
];

const WORD = /[\p{L}\p{N}]/u;
const ch = (u: Unit | undefined) => (u && 'ch' in u ? u.ch : undefined);
const isSpace = (u: Unit | undefined) => u === undefined || (ch(u) !== undefined && /\s/.test(ch(u)!));
const isWord = (u: Unit | undefined) => ch(u) !== undefined && WORD.test(ch(u)!);
const markerAt = (units: Unit[], i: number, m: string) => ch(units[i]) === m[0] && ch(units[i + 1]) === m[1];

/** Code spans first (a backtick run closed by a run of the same length on the line); other backticks stay literal. */
function tokenize(line: string): Unit[] {
  const units: Unit[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let n = 1;
      while (line[i + n] === '`') n++;
      const run = '`'.repeat(n);
      let j = line.indexOf(run, i + n);
      while (j !== -1 && line[j + n] === '`') { let k = j; while (line[k] === '`') k++; j = line.indexOf(run, k); }
      if (j !== -1 && j > i + n) {
        let body = line.slice(i + n, j);
        if (body.length > 2 && body.startsWith(' ') && body.endsWith(' ') && body.trim()) body = body.slice(1, -1);
        units.push({ html: `<code>${escapeHtml(body)}</code>` });
        i = j + n;
        continue;
      }
      for (let k = 0; k < n; k++) units.push({ ch: '`' });
      i += n;
      continue;
    }
    const cp = line.codePointAt(i)!;
    const c = String.fromCodePoint(cp);
    units.push({ ch: c });
    i += c.length;
  }
  return units;
}

/**
 * Renders units[from, to): the earliest valid marker pair becomes a tag (its content rendered the same way), the rest is
 * escaped. Inside bold (`noBold`) a bold pair drops its markers without a nested <b>.
 */
function render(units: Unit[], from: number, to: number, noBold: boolean): string {
  let out = '';
  let i = from;
  outer: while (i < to) {
    for (const p of PAIRS) {
      if (!markerAt(units, i, p.marker) || isSpace(units[i + 2]) || i + 2 >= to) continue;
      if (ch(units[i + 2]) === p.marker[0] || ch(units[i - 1]) === p.marker[0]) continue; // *** or ~~~: ambiguous, leave literal
      if (!p.intraword && isWord(units[i - 1])) continue;
      for (let j = i + 3; j + 1 < to; j++) {
        if (!markerAt(units, j, p.marker) || isSpace(units[j - 1])) continue;
        if (ch(units[j + 2]) === p.marker[0] || ch(units[j - 1]) === p.marker[0]) continue;
        if (!p.intraword && isWord(units[j + 2])) continue;
        const inner = render(units, i + 2, j, noBold || p.tag === 'b');
        out += noBold && p.tag === 'b' ? inner : `<${p.tag}>${inner}</${p.tag}>`; // no <b> inside <b>
        i = j + 2;
        continue outer;
      }
    }
    const u = units[i]!;
    out += 'html' in u ? u.html : escapeHtml(u.ch);
    i++;
  }
  return out;
}

const inline = (s: string, noBold = false) => { const u = tokenize(s); return render(u, 0, u.length, noBold); };

/** One line outside a fenced block. */
function line(l: string): string {
  const h = /^\s{0,3}#{1,6}[ \t]+(.*?)[ \t#]*$/.exec(l);
  if (h && h[1]) return `<b>${inline(h[1], true)}</b>`;
  const li = /^(\s*)[-*][ \t]+(.*)$/.exec(l);
  if (li) return `${li[1]}• ${inline(li[2]!)}`;
  return inline(l);
}

/** The Telegram HTML of a markdown-style text (see the module comment); always well-formed on its own. */
export function toTelegramHtml(text: string): string {
  const out: string[] = [];
  let pre: string[] | null = null;
  for (const l of text.split('\n')) {
    if (pre) {
      if (FENCE_CLOSE.test(l)) { out.push(`<pre>${escapeHtml(pre.join('\n'))}</pre>`); pre = null; } else pre.push(l);
    } else if (FENCE_OPEN.test(l)) pre = [];
    else out.push(line(l));
  }
  if (pre) out.push(`<pre>${escapeHtml(pre.join('\n'))}</pre>`);
  return out.join('\n');
}
