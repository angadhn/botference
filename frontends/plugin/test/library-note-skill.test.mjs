// The library-note skill is for any agent, not one: the two copies (.agents for Codex, .claude for Claude) are the same bytes, and the text names no tool or
// product that only one of them has. The command it runs is plain node, by a path worked out from the skill's own place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const A = path.join(REPO, '.agents', 'skills', 'library-note', 'SKILL.md');
const C = path.join(REPO, '.claude', 'skills', 'library-note', 'SKILL.md');

test('the two copies are identical and carry the same name and description', () => {
  assert.equal(fs.readFileSync(A, 'utf8'), fs.readFileSync(C, 'utf8'));
  const fm = /^---\nname: library-note\ndescription: (.+)\n---\n/.exec(fs.readFileSync(A, 'utf8'));
  assert.ok(fm && fm[1].length > 40);
});
test('it names no tool or product of only one agent, and runs plain node by a path from the skill file', () => {
  const s = fs.readFileSync(A, 'utf8');
  const only = /\b(claude|codex|anthropic|openai|gpt|SendMessage|TodoWrite|WebFetch|WebSearch|NotebookEdit|apply_patch|update_plan|view_image|AskUserQuestion|Bash tool|Read tool|Edit tool|Write tool|subagent)\b/i;
  assert.ok(!only.test(s), 'names: ' + (only.exec(s) || [])[0]);
  assert.ok(!/(^|[\s`])botference library-note/.test(s), 'the command is not a shell function or an alias');
  assert.match(s, /node \$\(cd "\$\(dirname "\$\(realpath <this SKILL\.md>\)"\)\/\.\.\/\.\.\/\.\.".*frontends\/plugin\/library-note-cli\.mjs/);
  assert.ok(fs.existsSync(path.join(REPO, 'frontends', 'plugin', 'library-note-cli.mjs')), 'the command is where the path says, from either copy');
});
