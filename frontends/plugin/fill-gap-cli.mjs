#!/usr/bin/env node
import { askWithMedia } from './tk-media.mjs';
// fill-gap-cli.mjs — `botference fill-gap`: one passage for a gap in the owner's own draft, for a blog's build tooling.
//
//   echo '{"agent":"claude","instruction":"explain X in 80 words","context":"…draft with [GAP]…","words":80}' | botference fill-gap
//   → {"text":"…","model":"…","at":"2026-11-25T10:00:00Z"}            exit 0
//   → {"error":"…"}                                                   exit 1 (refused or not written), 2 (usage)
//
// Input (JSON on stdin): agent (claude | codex), instruction (the owner's, at most 500 characters), context (the whole draft
// with this gap marked [GAP]), and optionally words (a target length), inline (true: the gap sits inside a sentence) and task
// ('gap', the default, or 'note': at most 80 words on the draft's structure or logic; the instruction is then not used).
//
// It is the companion's contained one-shot exactly (oneshot.mjs: no tools, minimal environment, Codex jailed, bounded time),
// with the model and effort the owner set for that agent in the companion's settings (config.json of the folder it is run in;
// read only, never written). It reads nothing else: not the blog, not the draft's files, EXCEPT when the request carries `figures`
// ({ name, dirs: { code, plots, imgs } }: the essay's three folders in the caller's checkout, tk-figures.mjs): then the agent may
// make or change a plot there (and only there, flat files within tk-figures.mjs's limits), read the blog's three trees, and run nothing,
// unless a plots interpreter is set (config.json plots_python, or BOTFERENCE_PLOTS_PYTHON): then tk-exec.mjs's `approved-run` lets it run that
// interpreter and node, and the answer carries `exec: 'approved-run'`;
// what it wrote is checked after the run and the answer lists `figures` (kept) and `figures_removed`. The draft is quoted data
// (tkgaps.draftPrompt) and the answer is untrusted plain text, cut at GAP_LIMITS.outputChars; whoever writes it anywhere
// escapes it. PLUGIN_ONESHOT_CMD (a JSON argv) replaces the agent's CLI in tests, as it does for the companion.
import { checkLinks } from './tk-links.mjs';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { runOneShot, codexJail, claudeJail, ONESHOT_AGENTS, CLAUDE_FETCH_RULES_VERSION, CODEX_FIGURES_OFF_SAY } from './oneshot.mjs';
import { validateTkRead, tkCapsFor, ownerHosts } from './tk-read.mjs';
import { draftPrompt, DRAFT_TASKS, GAP_LIMITS } from './tkgaps.mjs';
import { CONFIG_PATH, MODEL_RE, EFFORT_RE } from './store.mjs';
import { readJsonState } from './fsjson.mjs';
import { checkGrant, asksForFigure, figureRefusalSay, snapshotFigures, scanFigures } from './tk-figures.mjs';
import { execFor, grantForRun } from './tk-exec.mjs';
import { capsParts } from './tk-read.mjs';

const INPUT_MAX = 512 * 1024;
const CONTEXT_MAX = 200000;
const NOTE_WORDS = 80;

/** The model and effort the companion's settings give `agent` (read only). Nothing set: no model (the CLI's own), medium. */
export function agentSetting(agent, file = CONFIG_PATH) {
  const got = readJsonState(file);
  const a = (got.state === 'ok' && got.value && got.value.agents) || {};
  const model = (a.model || {})[agent];
  const effort = (a.effort || {})[agent];
  return { model: typeof model === 'string' && MODEL_RE.test(model) && !model.startsWith('-') ? model : '',
    effort: typeof effort === 'string' && EFFORT_RE.test(effort) ? effort : 'medium' };
}

/** The request, checked. → { ok: true, req } | { ok: false, error } */
export function checkRequest(raw) {
  let r;
  try { r = JSON.parse(raw); } catch { return { ok: false, error: 'the input is not JSON' }; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, error: 'the input must be one JSON object' };
  const task = r.task === undefined ? 'gap' : r.task;
  if (!DRAFT_TASKS.includes(task)) return { ok: false, error: `task must be one of ${DRAFT_TASKS.join(', ')}` };
  if (!ONESHOT_AGENTS.includes(r.agent)) return { ok: false, error: `agent must be one of ${ONESHOT_AGENTS.join(', ')}` };
  if (typeof r.context !== 'string' || r.context.length > CONTEXT_MAX) return { ok: false, error: `context must be the draft, at most ${CONTEXT_MAX} characters` };
  if (task === 'gap' && (typeof r.instruction !== 'string' || !r.instruction.trim() || r.instruction.length > GAP_LIMITS.instructionChars)) {
    return { ok: false, error: `instruction must be text of at most ${GAP_LIMITS.instructionChars} characters` };
  }
  // FIGURES (tk-figures.mjs): the caller names the essay's three folders; absent, the run is exactly what it was. Only a gap writes them.
  let figures = null;
  if (r.figures !== undefined) {
    if (task !== 'gap') return { ok: false, error: 'figures belong to a gap, not to a note on the draft' };
    const g = checkGrant(r.figures);
    if (!g.ok) return { ok: false, error: g.error };
    figures = g.grant;
  }
  if (r.words !== undefined && !(Number.isInteger(r.words) && r.words > 0 && r.words <= 5000)) return { ok: false, error: 'words must be a whole number from 1 to 5000' };
  return { ok: true, req: { task, agent: r.agent, instruction: task === 'gap' ? r.instruction : '', context: r.context,
    words: task === 'note' ? NOTE_WORDS : r.words, inline: r.inline === true, figures } };
}

const firstWords = (t, n) => { const w = t.split(/\s+/); return w.length <= n ? t : w.slice(0, n).join(' ') + '…'; };

/** One answer. → { text, model?, at } | { error } */
export async function fillGap(req0, { env = process.env, config = CONFIG_PATH, now = Date.now } = {}) {
  let req = req0;
  // (figures only for an instruction that asks for one, tk-figures.mjs asksForFigure: the same test as a /tk passage; otherwise the run is a text run)
  const figWord = req.figures ? asksForFigure(req.instruction) : '';
  if (req.figures && !figWord) { req = { ...req }; delete req.figures; }
  const { model, effort } = agentSetting(req.agent, config);
  // what the agent may use: the same capability set as a /tk passage written on this machine (channel api), from the same settings
  const got = readJsonState(config);
  const read = validateTkRead(got.state === 'ok' ? got.value : {});
  // MAY IT RUN CODE (tk-exec.mjs): the plots interpreter named in the companion's config.json (plots_python) or the environment BOTFERENCE_PLOTS_PYTHON
  if (req.figures) { const ex = execFor({ channel: 'api', agent: req.agent, env, config: got.state === 'ok' ? got.value : {} }); if (ex.mode === 'approved-run') req = { ...req, figures: { ...grantForRun(req.figures), exec: ex.run } }; }
  const caps = tkCapsFor({ read, agent: req.agent, channel: 'api', figures: !!req.figures });
  const roots = capsParts(caps).notes ? read.roots : [];
  // (a notes run fetches only from the hosts the owner's instruction names)
  const fetchHosts = capsParts(caps).notes ? ownerHosts(req.instruction) : [];
  const prompt = draftPrompt({ task: req.task, instruction: req.instruction, context: req.context, words: req.words, inline: req.inline, caps, roots, agent: req.agent, figures: req.figures ? { name: req.figures.name, ...(req.figures.exec ? { exec: req.figures.exec } : {}) } : null });
  const before = req.figures ? snapshotFigures(req.figures) : null;
  const r = await askWithMedia(prompt, { model, effort, env, caps, roots, fetchHosts }, {
    instruction: req.instruction, context: req.context,
    ask: (p, opts) => runOneShot(req.agent, p, { ...opts, ...override(env), ...(req.figures ? { figures: req.figures, ...(req.figures.exec ? { exec: req.figures.exec } : {}) } : {}) }),
  });
  // AFTER THE RUN, whatever it said: what the agent wrote is checked against the limits (tk-figures.mjs) and what is outside them is
  // taken back; the answer says which files stand (the caller checks again on its own side)
  const wrote = req.figures ? scanFigures(req.figures, before) : null;
  let text = r && r.ok ? String(r.text || '').trim().slice(0, GAP_LIMITS.outputChars) : '';
  // ONE RULE FOR EVERY DOOR (tk-links.mjs checkLinks): this door gives no catalogue of published posts, so no name was offered, and
  // every wikilink in the answer is its visible text, as for a /tk passage that ran without one
  text = checkLinks(text, { linking: 'none' }).text.trim();
  if (req.task === 'note') text = firstWords(text, NOTE_WORDS);
  // (said when the fill was allowed to run code, so the caller checks its own checkout for what a run may have touched: blyg-fill does)
  const ran = req.figures && req.figures.exec ? { exec: 'approved-run', ...(r && r.contained ? { contained: true } : {}), ...(r && r.strays && r.strays.length ? { strays: r.strays } : {}) } : {};
  if (!text) return { error: (r && r.error === CODEX_FIGURES_OFF_SAY && figWord ? figureRefusalSay(figWord) : r && r.error) || 'the agent wrote nothing', ...ran, ...(wrote && wrote.removed.length ? { figures_removed: wrote.removed } : {}) };
  return { text, ...ran, ...(model ? { model } : {}), at: new Date(now()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ...(wrote ? { figures: wrote.kept, figures_removed: wrote.removed } : {}) };
}

// tests: PLUGIN_ONESHOT_CMD replaces the CLI (the stand-in is started with the CLI's argv after its own, and told where to log)
function override(env) {
  if (!env.PLUGIN_ONESHOT_CMD) return {};
  const argv = JSON.parse(env.PLUGIN_ONESHOT_CMD);
  return { spawn: (cmd, args, o) => spawn(argv[0], [...argv.slice(1), cmd, ...args],
    { ...o, env: { ...o.env, ...(env.ONESHOT_LOG ? { ONESHOT_LOG: env.ONESHOT_LOG } : {}) } }),
  jail: o => codexJail({ ...o, bin: 'codex' }), claudeJail: o => claudeJail({ ...o, bin: 'claude', install: '/usr/bin' }),
  // (the stand-in is no Codex CLI: it has no version and no helper, so a Codex run is held `plain`, oneshot codexRunFor)
  codexBin: 'codex', codexCliVersion: async () => '', codexHelper: () => false,
  cliVersion: async () => env.PLUGIN_ONESHOT_CLAUDE_VERSION || CLAUDE_FETCH_RULES_VERSION };
}

async function main() {
  if (process.argv.slice(2).some(a => a === '-h' || a === '--help')) {
    process.stdout.write('Usage: botference fill-gap < request.json\n'
      + '  {"agent":"claude|codex","instruction":"…","context":"the draft with [GAP]","words":80,"inline":false,"task":"gap|note"}\n'
      + '  optional "figures":{"name","dirs":{"code","plots","imgs"}} (absolute folders of one essay in the blog checkout)\n'
      + '  → {"text","model","at"} on stdout (exit 0), or {"error"} (exit 1)\n');
    return 0;
  }
  if (process.argv.length > 2) { process.stdout.write(JSON.stringify({ error: 'fill-gap takes no arguments; the request is JSON on stdin' }) + '\n'); return 2; }
  let raw = '';
  for await (const chunk of process.stdin) { raw += chunk; if (raw.length > INPUT_MAX) { process.stdout.write(JSON.stringify({ error: 'the input is too long' }) + '\n'); return 2; } }
  const c = checkRequest(raw);
  if (!c.ok) { process.stdout.write(JSON.stringify({ error: c.error }) + '\n'); return 2; }
  const out = await fillGap(c.req);
  process.stdout.write(JSON.stringify(out) + '\n');
  return out.error ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname)) {
  main().then(code => { process.exitCode = code; }, e => { process.stdout.write(JSON.stringify({ error: String((e && e.message) || e) }) + '\n'); process.exitCode = 1; });
}
