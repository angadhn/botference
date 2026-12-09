// tk-figure-serve.mjs — SHOWING A PLOT THE AGENT MADE, live, where the owner composes (the Discuss drawer, and the same route for any
// owner-only viewer). One function reads ONE plot page out of the site checkout's plots tree for the owner; the route (server.mjs
// GET /figure) is owner-only and answers with the headers below.
//
// What is checked before a byte leaves (the same limits as everything an agent wrote, tk-figures.mjs): the path is exactly
// assets/plots/<essay>/<file>.html (a plain name each, no `..`, no link anywhere on the way: the real path stays inside the checkout's
// plots tree and the file is a plain file); its size is within sizeLimitFor (a page with a TRUSTED plotly bundle may be larger); its text
// passes contentProblem (no remote address, no network call, no navigation, no storage: a file the owner edited by hand into something
// else is refused, not served). Nothing is cached beyond the request (`cache-control: no-store`).
//
// WHAT THE RESPONSE DOES TO THE PAGE, whoever opens it: `sandbox allow-scripts` (in the response's own CSP header: an opaque origin, no
// cookies, no storage, no forms, no navigation of the opener, no popups, so it can never run as the companion), and a CSP that lets the
// page's own inline script and style run and nothing reach out (connect-src none, no frames, no remote image, font or script).
import fs from 'node:fs';
import path from 'node:path';
import { FIGURE_TREES, FIGURE_EXTS, FIGURE_LIMITS, sizeLimitFor, contentProblem } from './tk-figures.mjs';

// A PICTURE an agent made (assets/imgs/<essay>/<file>.svg|png|jpg|webp) is served by the same function and the same route (GET /figure,
// hub-link `figure`), with the same checks: a plain path, no link on the way, tk-figures' size (a bitmap 2 MiB, an svg 256 KiB) and
// contentProblem (a bitmap must be what its name says; an svg has no script, event attribute, embedded content or remote address). The
// answer is { ok: true, type, buf }. It is served ONLY as an image: IMAGE_SERVE_CSP makes even a direct visit run nothing.
export const IMAGE_SERVE_PATH_RE = /^assets\/imgs\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(?:svg|png|jpg|webp)$/i;
export const IMAGE_TYPES = Object.freeze({ '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' });
export const IMAGE_SERVE_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
export const imageHeaders = (type, bytes) => ({ 'content-type': type, 'content-length': bytes, 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': IMAGE_SERVE_CSP });

export const FIGURE_SERVE_PATH_RE = /^assets\/plots\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.html$/;
export const FIGURE_SERVE_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; "
  + "img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const figureHeaders = bytes => ({ 'content-type': 'text/html; charset=utf-8', 'content-length': bytes, 'cache-control': 'no-store',
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': FIGURE_SERVE_CSP });

/** → { ok: true, html: Buffer } (a plot page) | { ok: true, type, buf } (a picture) | { ok: false, status, error } . `root`: the site checkout (an absolute folder). */
export function readFigure(root, rel) {
  if (typeof rel === 'string' && IMAGE_SERVE_PATH_RE.test(rel)) return readImage(root, rel);
  const bad = (status, error) => ({ ok: false, status, error });
  if (typeof rel !== 'string' || !FIGURE_SERVE_PATH_RE.test(rel)) return bad(400, 'not a plot of this site');
  if (typeof root !== 'string' || !path.isAbsolute(root)) return bad(404, 'no site is set up');
  let top; let full; let treeReal;
  try {
    top = fs.realpathSync.native(root);
    treeReal = fs.realpathSync.native(path.join(top, FIGURE_TREES.plots));
    full = path.join(top, rel);
    const st = fs.lstatSync(full);
    if (!st.isFile()) return bad(404, 'no such plot');
    if (fs.realpathSync.native(full) !== full || !full.startsWith(treeReal + path.sep)) return bad(404, 'no such plot');
  } catch { return bad(404, 'no such plot'); }
  let buf;
  try { buf = fs.readFileSync(full); } catch { return bad(404, 'no such plot'); }
  if (buf.length > sizeLimitFor('.html', buf)) return bad(413, 'the plot is larger than a figure may be');
  const why = contentProblem('.html', buf);
  if (why) return bad(422, `the plot is refused: ${why}`);
  return { ok: true, html: buf };
}

function readImage(root, rel) {
  const bad = (status, error) => ({ ok: false, status, error });
  if (typeof root !== 'string' || !path.isAbsolute(root)) return bad(404, 'no site is set up');
  const ext = path.extname(rel).toLowerCase();
  if (!FIGURE_EXTS.imgs.includes(ext)) return bad(400, 'not a picture of this site');
  let full; let treeReal;
  try {
    const top = fs.realpathSync.native(root);
    treeReal = fs.realpathSync.native(path.join(top, FIGURE_TREES.imgs));
    full = path.join(top, rel);
    if (!fs.lstatSync(full).isFile()) return bad(404, 'no such picture');
    if (fs.realpathSync.native(full) !== full || !full.startsWith(treeReal + path.sep)) return bad(404, 'no such picture');
  } catch { return bad(404, 'no such picture'); }
  let buf;
  try { buf = fs.readFileSync(full); } catch { return bad(404, 'no such picture'); }
  if (buf.length > sizeLimitFor(ext, buf)) return bad(413, `the picture is larger than a figure may be (${ext === '.svg' ? FIGURE_LIMITS.fileBytes : FIGURE_LIMITS.imageBytes} bytes)`);
  const why = contentProblem(ext, buf) || (ext === '.svg' && !/<svg[\s>]/i.test(buf.toString('utf8', 0, 4096)) ? 'not an svg' : '');
  if (why) return bad(422, `the picture is refused: ${why}`);
  return { ok: true, type: IMAGE_TYPES[ext], buf };
}
