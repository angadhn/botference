#!/usr/bin/env node
// oneshot-stub.mjs — stands in for a bot's CLI in a one-shot gap fill
// (PLUGIN_ONESHOT_CMD). It records exactly what it was started with and what
// it was given on stdin, in $ONESHOT_LOG (one JSON line per run), and answers
// one line of text. No model is called.
import fs from 'node:fs';
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  if (process.env.ONESHOT_LOG) {
    fs.appendFileSync(process.env.ONESHOT_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), input, env: process.env }) + '\n');
  }
  // a test that wants the "agent" to have written files: a JSON list of {path, content?, link?} in "$ONESHOT_LOG.write" (a link is a symlink to it)
  try {
    for (const w of JSON.parse(fs.readFileSync(`${process.env.ONESHOT_LOG}.write`, 'utf8'))) {
      try {
        // {root, tree, file, content}: the essay's folder name is the one the prompt names (".../assets/plots/<name>/"), as a real agent reads it
        if (w.root) {
          const name = /assets\/plots\/([A-Za-z0-9._-]+)\//.exec(input);
          if (!name) continue;
          const dir = `${w.root}/${w.tree}/${name[1]}`;
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(`${dir}/${w.file}`, w.content || '');
        } else if (w.link) fs.symlinkSync(w.link, w.path); else fs.writeFileSync(w.path, w.content || '');
      } catch { /* refused by the wrapper: the test sees it */ }
    }
  } catch { /* none */ }
  // (a test that wants another answer writes it to "$ONESHOT_LOG.answer")
  let answer = 'ONESHOT filled text.';
  try { answer = fs.readFileSync(`${process.env.ONESHOT_LOG}.answer`, 'utf8'); } catch { /* the usual one */ }
  // codex writes its last message to the file after -o
  const o = process.argv.indexOf('-o');
  if (o !== -1 && process.argv[o + 1]) fs.writeFileSync(process.argv[o + 1], `${answer}\n`);
  // claude with tools answers as `--output-format stream-json --verbose` does: the tool uses named in "$ONESHOT_LOG.tools" (a JSON
  // list of {name, input}, for a test that wants a passage to have used the web or notes), then the result
  if (process.argv.includes('stream-json')) {
    let tools = [];
    try { tools = JSON.parse(fs.readFileSync(`${process.env.ONESHOT_LOG}.tools`, 'utf8')); } catch { tools = []; }
    for (const t of tools) process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: t.name, input: t.input }] } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: answer }) + '\n');
    return;
  }
  process.stdout.write(`${answer}\n`);
});
