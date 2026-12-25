// A fake MCP client on a server's stdio: writes requests to its stdin, collects every line it writes to stdout.
import { PassThrough } from 'node:stream';

/** `serve` runs the server on the two streams and settles when its stdin ends. */
export function mcpClient<T>(serve: (input: PassThrough, output: PassThrough) => Promise<T>) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: any[] = [];
  let buf = '';
  output.on('data', (d: Buffer) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const done = serve(input, output);
  let id = 0;
  const request = async (method: string, params?: unknown) => {
    const myId = ++id;
    input.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, ...(params ? { params } : {}) }) + '\n');
    for (let t = 0; t < 500; t++) {
      const r = lines.find((l) => l.id === myId);
      if (r) return r;
      await new Promise((res) => setTimeout(res, 2));
    }
    throw new Error(`no answer to ${method}`);
  };
  const notify = (method: string) => { input.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); };
  const close = async () => { input.end(); return done; };
  return { request, notify, close, lines, notifications: () => lines.filter((l) => l.method === 'notifications/claude/channel') };
}
