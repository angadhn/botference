#!/usr/bin/env node
// tk-figures-writer.mjs — THE ONLY WAY A CODEX PASSAGE WRITES A FILE (oneshot.mjs, capability sets `web+figures`, `web+notes+figures`).
// Codex has no file tool but a shell, which a passage never gets; so the CLI is given this small tool server (MCP over stdin/stdout),
// as the notes reader is. Three tools:
//
//   node tk-figures-writer.mjs '<JSON { dirs: [{ kind, dir, exts }], trees: [..] }>'
//
//   list_figures  { folder? }        the files of one of the blog's three trees (read only)
//   read_figure   { path }           one file under those trees (read only; at most FIGURE_LIMITS.fileBytes of it)
//   write_figure  { path, content }  create or replace ONE flat file in one of the essay's three folders
//
// `path` of a write is `<kind>/<file>` (code/, plots/ or imgs/) or the absolute path of such a file. The same limits the caller checks
// afterwards (tk-figures.mjs) are applied here: the folder's extensions, a plain file name, FIGURE_LIMITS.fileBytes, at most
// FIGURE_LIMITS.files files per run, the folder really where it was (realpath), a target that is no link, and the content rules
// (contentProblem). The OS wrapper (oneshot.mjs codexJail) is the outer wall: it lets this process write nowhere else either.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { FIGURE_LIMITS, nameProblem, contentProblem } from './tk-figures.mjs';

const real = p => { try { return fs.realpathSync.native(p); } catch { return ''; } };
const key = p => (process.platform === 'darwin' ? String(p).normalize('NFC').toLowerCase() : String(p));

export function makeWriter({ dirs = [], trees = [] }) {
  const writes = dirs.map(d => ({ kind: d.kind, dir: real(d.dir) })).filter(d => d.dir);
  const reads = trees.map(real).filter(Boolean);
  const touched = new Set();
  const inside = (p, roots) => roots.some(r => key(p) === key(r) || key(p).startsWith(`${key(r)}/`));
  const target = given => {
    const g = String(given == null ? '' : given);
    if (!g || g.includes('\0') || g.includes('\\')) return null;
    for (const w of writes) {
      const file = path.isAbsolute(g) ? (path.dirname(g) === w.dir ? path.basename(g) : '') : (g.startsWith(`${w.kind}/`) && g.split('/').length === 2 ? g.split('/')[1] : '');
      if (file) return { ...w, file, full: path.join(w.dir, file) };
    }
    return null;
  };
  return {
    list_figures({ folder = '' } = {}) {
      if (!folder) return { ok: true, text: reads.join('\n') };
      const d = real(folder);
      if (!d || !inside(d, reads)) return { ok: false, error: 'that folder is not one of the blog\'s figure folders' };
      try { return { ok: true, text: fs.readdirSync(d, { withFileTypes: true }).filter(e => !e.name.startsWith('.')).slice(0, 500).map(e => e.name + (e.isDirectory() ? '/' : '')).join('\n') }; }
      catch { return { ok: false, error: 'that folder cannot be listed' }; }
    },
    read_figure({ path: given = '' } = {}) {
      const f = path.isAbsolute(String(given)) ? real(given) : '';
      if (!f || !inside(f, reads)) return { ok: false, error: 'that path is not a file under the blog\'s figure folders (give the absolute path)' };
      try {
        if (!fs.statSync(f).isFile()) return { ok: false, error: 'not a file' };
        const buf = fs.readFileSync(f);
        const t = buf.subarray(0, FIGURE_LIMITS.fileBytes).toString('utf8');
        return { ok: true, text: buf.length > FIGURE_LIMITS.fileBytes ? `${t}\n… the rest of the file is not shown` : t };
      } catch { return { ok: false, error: 'that file cannot be read' }; }
    },
    write_figure({ path: given = '', content = '' } = {}) {
      const t = target(given);
      if (!t) return { ok: false, error: 'write to code/<file>, plots/<file> or imgs/<file> only' };
      const why = nameProblem(t.kind, t.file);
      if (why) return { ok: false, error: why };
      if (typeof content !== 'string') return { ok: false, error: 'content must be text' };
      if (Buffer.byteLength(content) > FIGURE_LIMITS.fileBytes) return { ok: false, error: `larger than ${FIGURE_LIMITS.fileBytes} bytes` };
      const bad = contentProblem(path.extname(t.file).toLowerCase(), content);
      if (bad) return { ok: false, error: `not allowed: ${bad}` };
      if (!touched.has(t.full) && touched.size >= FIGURE_LIMITS.files) return { ok: false, error: `at most ${FIGURE_LIMITS.files} files` };
      if (real(path.dirname(t.full)) !== t.dir) return { ok: false, error: 'the folder is not where it was' };
      try {
        const st = fs.lstatSync(t.full, { throwIfNoEntry: false });
        if (st && !st.isFile()) return { ok: false, error: 'the target is not a plain file' };
        const fd = fs.openSync(t.full, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
        try { fs.writeFileSync(fd, content); } finally { fs.closeSync(fd); }
      } catch { return { ok: false, error: 'the file could not be written' }; }
      touched.add(t.full);
      return { ok: true, text: `wrote ${t.kind}/${t.file} (${Buffer.byteLength(content)} bytes)` };
    },
  };
}

export const TOOLS = Object.freeze([
  { name: 'list_figures', description: 'List a folder of the blog\'s code, plots or imgs trees (read only). With no folder: the trees themselves.',
    inputSchema: { type: 'object', properties: { folder: { type: 'string' } } } },
  { name: 'read_figure', description: 'Read one file under the blog\'s code, plots or imgs trees (read only).',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'absolute path' } }, required: ['path'] } },
  { name: 'write_figure', description: 'Create or replace one flat file in this essay\'s code/, plots/ or imgs/ folder. path: code/<file>, plots/<file> or imgs/<file>.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
]);

export function answer(writer, msg) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return null;
  const reply = result => (msg.id === undefined || msg.id === null ? null : { jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') return reply({ protocolVersion: (msg.params && msg.params.protocolVersion) || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'botference-figures-writer', version: '1' } });
  if (msg.method === 'ping') return reply({});
  if (msg.method === 'tools/list') return reply({ tools: TOOLS });
  if (msg.method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const tool = TOOLS.some(t => t.name === name) ? writer[name] : null;
    let r;
    try { r = tool ? tool(msg.params.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {}) : { ok: false, error: 'no such tool' }; }
    catch { r = { ok: false, error: 'the figure could not be handled' }; }
    return reply({ content: [{ type: 'text', text: r.ok ? r.text : r.error }], isError: !r.ok });
  }
  if (msg.id === undefined || msg.id === null) return null;
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let conf = {};
  try { conf = JSON.parse(process.argv[2] || '{}'); } catch { conf = {}; }
  const writer = makeWriter({ dirs: Array.isArray(conf.dirs) ? conf.dirs : [], trees: Array.isArray(conf.trees) ? conf.trees : [] });
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', l => {
    let msg;
    try { msg = JSON.parse(l); } catch { return; }
    const a = answer(writer, msg);
    if (a) process.stdout.write(`${JSON.stringify(a)}\n`);
  });
}
