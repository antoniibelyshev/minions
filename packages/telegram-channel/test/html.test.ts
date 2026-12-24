// The markdown-style to Telegram HTML converter (task-178) and its use per outbound chunk.
import { describe, expect, it } from 'vitest';
import { TELEGRAM_MAX_CHARS } from '../src/bot-api.js';
import { outboundChunks } from '../src/channel/server.js';
import { endsInFence, escapeHtml, toTelegramHtml } from '../src/html.js';

/** Well-formed Telegram HTML: only the allowed tags, every one closed in order, no bare < > or stray &. */
function assertValidHtml(html: string): void {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)>|[<>]|&(?!amp;|lt;|gt;)/g)) {
    if (!m[2]) throw new Error(`stray ${m[0]} in ${JSON.stringify(html)}`);
    expect(['b', 'i', 'u', 's', 'code', 'pre', 'a']).toContain(m[2]);
    if (m[1]) expect(stack.pop()).toBe(m[2]); else stack.push(m[2]);
  }
  expect(stack).toEqual([]);
}

describe('toTelegramHtml', () => {
  it('converts each inline and line marker', () => {
    for (const [input, out] of [
      ['**bold** text', '<b>bold</b> text'],
      ['a __bold__ word', 'a <b>bold</b> word'],
      ['~~gone~~', '<s>gone</s>'],
      ['run `npm test` now', 'run <code>npm test</code> now'],
      ['# Title', '<b>Title</b>'],
      ['### Sub **title** ##', '<b>Sub title</b>'],
      ['- one\n* two\n  - nested', '• one\n• two\n  • nested'],
      ['**bold `code` inside**', '<b>bold <code>code</code> inside</b>'],
      ['~~**both**~~', '<s><b>both</b></s>'],
    ] as const) {
      expect(toTelegramHtml(input)).toBe(out);
      assertValidHtml(out);
    }
  });

  it('fenced blocks become <pre> (language ignored), contents escaped but verbatim', () => {
    const html = toTelegramHtml('before\n```ts\nif (a < b && **c**) `x`\n  - not a list\n```\nafter');
    expect(html).toBe('before\n<pre>if (a &lt; b &amp;&amp; **c**) `x`\n  - not a list</pre>\nafter');
    assertValidHtml(html);
  });

  it('escapes & < > in prose and inside inline code; owner quotes are never interpreted', () => {
    expect(toTelegramHtml('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d');
    expect(toTelegramHtml('`<b>x</b> & y`')).toBe('<code>&lt;b&gt;x&lt;/b&gt; &amp; y</code>');
    expect(toTelegramHtml('owner said: "<a href=\\"x\\">click</a>"')).toBe('owner said: "&lt;a href=\\"x\\"&gt;click&lt;/a&gt;"');
    expect(escapeHtml('&lt;')).toBe('&amp;lt;');
  });

  it('leaves single-marker italics, identifiers, globs and links as typed', () => {
    for (const s of ['file_names_with_underscores.ts', 'src/**/*.ts and glob*patterns', '*italic* and _italic_', '[docs](https://x.y/a_b)', 'snake__case__name', '2 * 3 * 4']) {
      expect(toTelegramHtml(s)).toBe(s);
    }
  });

  it('unbalanced or crossing markers stay literal and the output stays valid', () => {
    for (const s of ['**open only', 'close only**', '** spaced **', '`unclosed code', '***x***', '****', '~~ ~~']) {
      expect(toTelegramHtml(s)).toBe(escapeHtml(s));
    }
    // Crossing pairs: the earliest pair wins, the other marker stays literal; tags never cross.
    expect(toTelegramHtml('**a ~~b** c~~')).toBe('<b>a ~~b</b> c~~');
    expect(toTelegramHtml('__x **y__ z**')).toBe('<b>x **y</b> z**');
    expect(toTelegramHtml('``a`b``')).toBe('<code>a`b</code>');
    for (const s of ['**a ~~b** c~~', '__x **y__ z**', '**a** **b ~~c~~** d** e', '# **h** `c`']) assertValidHtml(toTelegramHtml(s));
  });

  it('an unterminated fence is closed at the end of the text', () => {
    expect(toTelegramHtml('x\n```\ncode <1>')).toBe('x\n<pre>code &lt;1&gt;</pre>');
  });

  it('a plain report renders unchanged apart from bullets, inline code and bold', () => {
    const report = 'Report 25 Nov 09:00 (UTC)\n\nWaiting for you:\n- task-1 **Fix** a_b: needs your answer (Q1)\n\nQuestions:\nQ1 (task-1) Which one?\n  1. first\n  2. second <none>\n\nAnswer by number, e.g. `Q1 1`; for Other: `Q1 <n> <your answer>`.\n\nref: #report';
    expect(toTelegramHtml(report)).toBe('Report 25 Nov 09:00 (UTC)\n\nWaiting for you:\n• task-1 <b>Fix</b> a_b: needs your answer (Q1)\n\nQuestions:\nQ1 (task-1) Which one?\n  1. first\n  2. second &lt;none&gt;\n\nAnswer by number, e.g. <code>Q1 1</code>; for Other: <code>Q1 &lt;n&gt; &lt;your answer&gt;</code>.\n\nref: #report');
  });

  it('endsInFence tracks an open block across text', () => {
    expect(endsInFence('a\n```js\nb')).toBe(true);
    expect(endsInFence('a\n```\nb\n```')).toBe(false);
    expect(endsInFence('still code\n```\nout', true)).toBe(false);
  });
});

describe('outboundChunks with html', () => {
  it('a short text is one chunk: html with a plain footer outside any tag, plain text for the fallback', () => {
    expect(outboundChunks('**hi** <you>', 'task-1', true, true)).toEqual([
      { text: '**hi** <you>\n\nref: #task-1', body: '**hi** <you>', html: '<b>hi</b> &lt;you&gt;\n\nref: #task-1' },
    ]);
    expect(outboundChunks('**hi**', null, true, false)).toEqual([{ text: '**hi**', body: '**hi**' }]);
  });

  it('a fenced block crossing a chunk boundary is closed in one chunk and reopened in the next; every chunk is valid alone', () => {
    const code = Array.from({ length: 120 }, (_, i) => `line ${i} <tag> & ${'x'.repeat(40)}`).join('\n');
    const text = `**Report**\n\n\`\`\`\n${code}\n\`\`\`\n\ndone **ok**`;
    const chunks = outboundChunks(text, 'r1', true, true);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      assertValidHtml(c.html!);
      expect(c.html!.length).toBeLessThanOrEqual(TELEGRAM_MAX_CHARS);
    }
    expect(chunks[0]!.html!.startsWith('<b>Report</b>\n\n<pre>line 0 &lt;tag&gt; &amp; ')).toBe(true);
    expect(chunks[0]!.html!.endsWith('</pre>')).toBe(true);
    expect(chunks[1]!.html!.startsWith('<pre>line ')).toBe(true);
    expect(chunks.at(-1)!.html!.endsWith('</pre>\n\ndone <b>ok</b>\n\nref: #r1')).toBe(true);
    // The plain fallback and the message map body are the raw text (no added fences).
    expect(chunks[1]!.body.startsWith('line ')).toBe(true);
    expect(chunks.slice(0, -1).every((c) => !c.html!.includes('ref: #'))).toBe(true);
  });

  it('a chunk whose HTML outgrows 4096 characters is split again on the raw text', () => {
    const text = Array.from({ length: 50 }, () => '&'.repeat(70)).join('\n'); // 3,549 raw, ~17,700 escaped
    const chunks = outboundChunks(text, 'r', true, true);
    expect(chunks.length).toBeGreaterThan(4);
    expect(chunks.every((c) => c.html!.length <= TELEGRAM_MAX_CHARS)).toBe(true);
    expect(chunks.map((c) => c.body).join('\n')).toBe(text);
    expect(chunks.at(-1)!.text.endsWith('\n\nref: #r')).toBe(true);
  });
});
