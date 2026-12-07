// blyg-fake-cmd.mjs — a stand-in for a site's publish command, for the Publish-as-blyg tests.
//
//   node blyg-fake-cmd.mjs <log> <control> <step> <note>
//
// Appends one JSON line to <log>: the step, its argv, its cwd, the NAMES of the environment it was given and
// whether the note existed. What it then does is read from <control> (a JSON file, so a test can change it
// between steps): { "<step>": "ok" | "fail" | "sleep" | "big" | "prompt" } (default "ok").
//   ok      prints a line (publish also prints the post's address, taken from the note's permalink)
//   fail    prints a complaint and exits 1
//   sleep   waits a minute (a test kills it, or the time limit does)
//   big     prints more than the output buffer allows
//   prompt  waits for a line on stdin (there is none: stdin is closed, so it ends at once)
// "only": "<text>" makes the control apply only to a note whose path holds that text (any other note: ok).
//   verify  exits 1 with the site's "State: verify_failed" (the live check failed after the push) for the first `verify_fails` runs of this
//           step (control: "verify_fails": N; default: always), then does what "ok" does
//   hold    waits until <control> no longer says "hold" for this step, then does what it says then (a test holds a run in a step)
import fs from 'node:fs';
const [log, control, step, note] = process.argv.slice(2);
let ctl = {};
try { ctl = JSON.parse(fs.readFileSync(control, 'utf8')); } catch { /* none */ }
let how = ctl.only && !String(note).includes(ctl.only) ? 'ok' : (ctl[step] || 'ok');
if (how === 'hold') {
  const read = () => { try { return JSON.parse(fs.readFileSync(control, 'utf8'))[step] || 'ok'; } catch { return 'hold'; } };
  const t0 = Date.now();
  while (read() === 'hold' && Date.now() - t0 < 30000) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  how = read();
}
const before = (() => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(c => c.step === step).length; } catch { return 0; } })();
if (how === 'verify' && before >= (Number.isInteger(ctl.verify_fails) ? ctl.verify_fails : Infinity)) how = 'ok';
fs.appendFileSync(log, JSON.stringify({ step, argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env).sort(),
  noteExists: fs.existsSync(note), how, pid: process.pid }) + '\n');
const permalink = (() => { try { return /^permalink:\s*(\S+)/m.exec(fs.readFileSync(note, 'utf8'))[1]; } catch { return ''; } })();
if (how === 'fail') { console.error(`${step}: something broke\nrun the same --push again, or --abandon`); process.exit(1); }
if (how === 'verify') { console.error('blyg-publish: the live site does not match the plan:\n  the conformance checker fails on the live files\nState: verify_failed'); process.exit(1); }
// a plain refusal of the kind the example site prints, after a stack trace and a path (only the plain line may reach the owner)
if (how === 'refuse') { console.error(`/Users/someone/site/scripts/blyg_publish.rb:42:in 'go': boom (RuntimeError)\n\tfrom scripts/blyg-publish:9:in '<main>'\nblyg-publish: _notes/other.md is already staged by this checkout; unstage it (--unstage-note) before staging another note`); process.exit(1); }
if (how === 'sleep') setTimeout(() => {}, 60000);
else if (how === 'big') { process.stdout.write('x'.repeat(5 * 1024 * 1024)); }
else if (how === 'prompt') { process.stdin.once('data', () => { console.log('got a line'); process.exit(0); }); process.stdin.once('end', () => { console.log('stdin closed'); process.exit(3); }); }
else {
  console.log(`${step}: ok for ${note}`);
  if (step === 'plan') console.log('Would notify: nobody');
  if (step === 'publish' && permalink) console.log(`Live: https://site.example.test${permalink}`);
}
