// tk-exec.mjs — MAY A FILL RUN THE PROGRAMS IT WRITES (the owner's decision, 2026-12-08: yes, for the owner's own gaps, on a dedicated
// plots environment), and the checks around a run. Built on tk-figures.mjs (the three folders) and oneshot.mjs (the two CLIs).
//
// THE EXECUTION MODE of a fill is one value in EXEC_MODES, chosen by ONE function (execModeFor) from the door, the agent and whether a
// plots interpreter is configured; the run is held in exactly that mode:
//   none          the agent writes files only (tk-figures.mjs); nothing is run. What every fill was, and what any fill is when no
//                 interpreter is configured, or the door is not one of the owner's.
//   approved-run  the agent may RUN the configured plots interpreter (and node, when it exists) on what it wrote. NOT an OS sandbox: the
//                 owner approved it. What IS held, per CLI (oneshot.mjs): only those programs start (the wrapper allows no other; the CLI's
//                 rules name them, git and gh are denied), the working folder is the essay's _code/<name>/, writes are the three folders
//                 only (the wrapper), the whole fill has a time limit (EXEC_TIME_MS), and the checkout is compared before and after
//                 (gitStrays): a change anywhere outside the three folders fails the fill. NOT held: the network, and reading the home
//                 folder's files that are not private places (CLAUDE_PRIVATE_PLACES).
//   (`sandboxed` is not in the list: neither CLI can be given a run confined from the network and the home folder on this system.)
//
// THE INTERPRETER is NEVER a path in this repository: it comes from the companion's setting `plots_python` (config.json) or the
// environment variable BOTFERENCE_PLOTS_PYTHON; neither set → no execution. It must be an absolute path to an executable file; what it
// can import is found by one probe, cached, and told to the agent; the agent never installs anything.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { FIGURE_KINDS, FIGURE_TREES, FIGURE_EXTS } from './tk-figures.mjs';

export const EXEC_MODES = Object.freeze(['none', 'approved-run']);
// the doors whose OWNER-TYPED line may run code (tk-read.mjs FIGURE_CHANNELS less none: the tool door `api` is blyg-fill, the owner's own command)
export const EXEC_CHANNELS = Object.freeze(['api', 'drawer', 'reading-room', 'hub-link']);
export const EXEC_TIME_MS = 15 * 60 * 1000;     // the whole fill, with its runs: minutes, not seconds
export const EXEC_RUN_NOTE = 'the agent may run the plots interpreter (and node) on what it wrote';
export const PLOTS_MODULES = Object.freeze(['numpy', 'scipy', 'pandas', 'matplotlib', 'plotly', 'sympy', 'kaleido']);
const SAFE_PATH = /^\/[A-Za-z0-9 ._@+,()'&~/-]+$/;

/** THE ONE FUNCTION that says whether a fill runs code. `interpreter`: plotsInterpreter()'s answer or null. */
export function execModeFor({ channel, agent, interpreter } = {}) {
  if (!interpreter || !interpreter.ok) return 'none';
  if (!EXEC_CHANNELS.includes(channel)) return 'none';
  if (agent !== 'claude' && agent !== 'codex') return 'none';
  return 'approved-run';
}

/** The configured plots interpreter: → { ok: true, bin (as set), real (its real path), prefix (its environment's folder) } | { ok: false, why } | null (not set). */
export function plotsInterpreter({ env = process.env, config = {} } = {}) {
  const set = typeof env.BOTFERENCE_PLOTS_PYTHON === 'string' && env.BOTFERENCE_PLOTS_PYTHON ? env.BOTFERENCE_PLOTS_PYTHON : (typeof config.plots_python === 'string' ? config.plots_python : '');
  if (!set) return null;
  if (!path.isAbsolute(set) || !SAFE_PATH.test(set)) return { ok: false, why: 'plots_python must be an absolute path of plain characters' };
  let real = '';
  try { real = fs.realpathSync.native(set); fs.accessSync(set, fs.constants.X_OK); if (!fs.statSync(real).isFile()) throw new Error('x'); } catch { return { ok: false, why: 'plots_python is not an executable file' }; }
  // its environment: <prefix>/bin/python with <prefix>/pyvenv.cfg, else the folder above its bin
  const prefix = fs.existsSync(path.join(path.dirname(path.dirname(set)), 'pyvenv.cfg')) ? path.dirname(path.dirname(set)) : '';
  return { ok: true, bin: set, real, prefix };
}

/** A fill's execution, in one answer: → { mode, run, why }. `run` (only when mode is approved-run) = { py: { bin, real, prefix }, node, probe }
 *  (what oneshot.mjs is given, and what the prompt is told). */
export function execFor({ channel, agent, env = process.env, config = {}, probe = probeEnvironment } = {}) {
  const py = plotsInterpreter({ env, config });
  const mode = execModeFor({ channel, agent, interpreter: py });
  if (mode === 'none') return { mode, run: null, why: py && !py.ok ? py.why : '' };
  const p = probe(py, { env });
  return { mode, run: { py: { bin: py.bin, real: py.real, prefix: py.prefix }, node: p.node ? p.node.bin : '', probe: p }, why: '' };
}
/** The grant of a run that may run code: the same folders, with the extensions only a run makes (a picture, a notebook) added to its write rules. */
export const grantForRun = grant => ({ ...grant, dirs: grant.dirs.map(d => ({ ...d, exts: FIGURE_EXTS[d.kind] })) });

const probes = new Map();   // key (path, size, mtime) → probe
/** What the interpreter has, from one import probe (cached): { version, modules: [names that import], plotly: { js, sha256 } | null, node: { bin, version } | null }. */
export function probeEnvironment(py, { env = process.env } = {}) {
  const st = (() => { try { return fs.statSync(py.real); } catch { return null; } })();
  const key = `${py.bin}\0${st ? st.size : 0}\0${st ? st.mtimeMs : 0}`;
  if (probes.has(key)) return probes.get(key);
  const code = `
import sys, importlib.util, hashlib, os, json
out = {"version": sys.version.split()[0], "modules": [m for m in ${JSON.stringify(PLOTS_MODULES)} if importlib.util.find_spec(m)], "plotly": None}
try:
    import plotly
    p = os.path.join(os.path.dirname(plotly.__file__), "package_data", "plotly.min.js")
    b = open(p, "rb").read()
    head = b[:120].decode("utf8", "replace")
    import re
    m = re.search(r"plotly\\.js v([0-9.]+)", head)
    out["plotly"] = {"py": plotly.__version__, "js": m.group(1) if m else "", "sha256": hashlib.sha256(b.strip()).hexdigest()}
except Exception:
    pass
print(json.dumps(out))`;
  let r = { version: '', modules: [], plotly: null };
  try {
    const o = execFileSync(py.bin, ['-I', '-c', code], { env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), PYTHONDONTWRITEBYTECODE: '1', MPLCONFIGDIR: fs.mkdtempSync(path.join(os.tmpdir(), 'bf-mpl-')) }, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
    r = JSON.parse(o.trim().split('\n').pop());
  } catch { /* a probe that fails says nothing is available */ }
  let node = null;
  try {
    const bin = whichNode(env);
    if (bin) { const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 }); node = { bin, version: String(v.stdout || '').trim() }; }
  } catch { node = null; }
  const out = { ...r, node };
  probes.set(key, out);
  return out;
}
function whichNode(env) {
  for (const d of String(env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin').split(path.delimiter)) {
    const f = path.join(d, 'node');
    try { fs.accessSync(f, fs.constants.X_OK); return fs.realpathSync(f); } catch { /* next */ }
  }
  return '';
}

// ---- WHAT A RUN MAY CHANGE: the whole checkout, compared before and after --------------------------------------------------------------
const HASH_LIMIT = 8 * 1024 * 1024;
/** The work tree's changed and untracked files, as path → a fingerprint (size, time, and a hash up to HASH_LIMIT). */
export function dirtyMap(root) {
  const out = new Map();
  let list = '';
  try { list = execFileSync('git', ['-C', root, 'ls-files', '-m', '-o', '--exclude-standard', '-z'], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
  for (const rel of list.split('\0').filter(Boolean)) {
    try {
      const full = path.join(root, rel);
      const st = fs.lstatSync(full);
      const h = st.isFile() && st.size <= HASH_LIMIT ? crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') : '';
      out.set(rel, `${st.size}:${Math.round(st.mtimeMs)}:${h}`);
    } catch { out.set(rel, 'gone'); }
  }
  // (a tracked file the run deleted shows in no list above)
  try { for (const rel of execFileSync('git', ['-C', root, 'ls-files', '-d', '-z'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)) out.set(rel, 'deleted'); } catch { /* none */ }
  return out;
}
// THE OUTCOME OF THAT CHECK, one named list, one function: clean (nothing changed outside the three folders); warned (something did, and the
// run was held by the OS wrapper, which refuses every such write: it was someone else, the owner's own edit, the preview, a note app: the fill
// stands and the paths are reported with it); failed (something did and the run was NOT held by the wrapper: the fill fails).
export const STRAY_OUTCOMES = Object.freeze(['clean', 'warned', 'failed']);
export const strayOutcome = (strays, contained) => (!strays || !strays.length ? 'clean' : contained ? 'warned' : 'failed');
/** The paths that differ between two dirtyMaps and are NOT inside the grant's three folders (relative to the checkout). null before: not a git work tree. */
export function gitStrays(before, after, grant) {
  if (!before || !after) return [];
  const inside = rel => FIGURE_KINDS.some(k => rel.startsWith(`${FIGURE_TREES[k]}/${grant.name}/`));
  const all = new Set([...before.keys(), ...after.keys()]);
  return [...all].filter(rel => before.get(rel) !== after.get(rel) && !inside(rel)).sort();
}
