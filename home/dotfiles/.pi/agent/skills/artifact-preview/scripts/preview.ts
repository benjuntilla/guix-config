import { execFileSync, fork } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename, extname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt({ html: false });
const template = readFileSync(new URL('./preview.html', import.meta.url), 'utf8');
const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; frame-ancestors 'none'";
const word = /[\p{L}\p{N}]+(?:[’'-][\p{L}\p{N}]+)*/gu;

function render(source: string, version: string) {
  const env = {};
  const tokens = markdown.parse(source, env);
  let words = 0;
  let promptLevel = Infinity;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'heading_open') {
      const heading = tokens[++i]?.children?.map((part) => part.content).join('').trim();
      if (token.level !== 0) continue;
      const level = Number(token.tag.slice(1));
      if (level <= promptLevel) promptLevel = Infinity;
      if (/^assignment prompt$/i.test(heading ?? '')) promptLevel = level;
      if (/^(references|works cited|bibliography)$/i.test(heading ?? '')) break;
    } else if (token.type === 'inline' && promptLevel === Infinity) {
      for (const part of token.children ?? []) {
        if (part.type === 'text') words += part.content.match(word)?.length ?? 0;
      }
    }
  }
  return JSON.stringify({ version, words, html: markdown.renderer.render(tokens, markdown.options, env) });
}

async function serve(files: string[], port: number) {
  const documents = new Map(files.map((file, i) => [`/document/${i}`, file]));
  const cache = new Map<string, { version: string; body: string }>();
  const options = [...documents].map(([route, file]) => {
    const title = basename(file, extname(file)).replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase());
    return `<option value="${route}">${markdown.utils.escapeHtml(title)}</option>`;
  }).join('');
  const page = template.replace('{{files}}', () => options);
  const server = createServer((request, response) => {
    if (request.headers.host !== `127.0.0.1:${port}`) return response.writeHead(403).end();
    if (request.method !== 'GET') return response.writeHead(405).end();
    const route = request.url ?? '';
    const headers = { 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' };
    if (route === '/') return response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    const file = documents.get(route);
    if (!file) return response.writeHead(404).end();
    try {
      const stat = statSync(file, { bigint: true });
      const version = `${stat.mtimeNs}-${stat.size}`;
      const etag = `"${version}"`;
      if (request.headers['if-none-match'] === etag) return response.writeHead(304, { ...headers, ETag: etag }).end();
      let item = cache.get(file);
      if (item?.version !== version) {
        item = { version, body: render(readFileSync(file, 'utf8'), version) };
        cache.set(file, item);
      }
      return response.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8', ETag: etag }).end(item.body);
    } catch {
      return response.writeHead(404).end('Markdown file unavailable');
    }
  });
  await new Promise<void>((done, reject) => server.once('error', reject).listen(port, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not resolve the preview port');
  port = address.port;
  const url = `http://127.0.0.1:${port}`;
  if (process.send) process.send({ url });
  else console.log(url);
}

async function launch(files: string[], port: number, open: boolean) {
  const anchor = process.env.REX_BLOCK;
  if (open && !anchor) throw new Error('Run from a Rex pane or pass --no-open');
  const child = fork(import.meta.filename, ['--serve', '--port', String(port), '--', ...files], {
    detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  try {
    const url = await new Promise<string>((done, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Preview server exited (${code})`)));
      child.once('message', (message: { url?: string; error?: string }) => {
        if (message.url) done(message.url);
        else reject(new Error(message.error ?? 'Preview server failed to start'));
      });
    });
    if (open && anchor) {
      const output = execFileSync('rex', ['split', '-b', anchor, '--split=right', '--ratio', '45', '--focus=false',
        '--label', 'Artifact preview', '--json', '--', 'leaf', 'browser', url], { encoding: 'utf8', timeout: 15000 });
      console.log(`Rex pane: ${JSON.parse(output).block_ids[0]}`);
    }
    console.log(`Preview: ${url} (server PID ${child.pid}; stop with kill ${child.pid})`);
    child.disconnect();
    child.unref();
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    port: { type: 'string', default: '0' }, 'no-open': { type: 'boolean' }, serve: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: node preview.ts [--port PORT] [--no-open | --serve] -- FILE.md [FILE.md ...]');
    return;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  const files = [...new Set(positionals.map((file) => resolve(file)))];
  if (!files.length) throw new Error('Pass at least one Markdown file (see --help)');
  for (const file of files) {
    if (!/\.(md|markdown)$/i.test(file) || !statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Not a Markdown file: ${file}`);
    }
  }
  if (values.serve) await serve(files, port);
  else await launch(files, port, !values['no-open']);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  if (process.send) process.send({ error: message }, () => process.disconnect?.());
  else console.error(message);
  process.exitCode = 1;
});
