# Project model

Botference can keep its state in a project-local folder, `botference/`, inside
any project you work on. The engine stays in its own checkout.

## Daily use

From the project's root:

```bash
botference init          # once: create botference/ and register the folder with Discuss
botference               # the council in the terminal
botference --web         # the same council in the browser
```

`init` is explicit. Botference does not create project state on first run.

The state folder is called `botference` unless you choose another name:

```bash
botference init --project-dir=spaceship
botference --project-dir=spaceship
```

Use the same `--project-dir` on later commands, or set
`BOTFERENCE_PROJECT_DIR_NAME=spaceship` in the project's environment. Names may
contain letters, numbers, hyphens and underscores. A bare name is prefixed, so
`spaceship` means `botference-spaceship/`; `botference-spaceship` is taken as
it is.

## What lives in the state folder

`botference/` holds `project.json` (the policy file below), a `.gitignore`, a
README, the saved chats, relay handoffs, logs and the bots' scratch files. It
is a visible folder on purpose: you can read what is there, and removing
Botference from a project means deleting that folder.

## Policy file

`botference/project.json` (or `<project-dir>/project.json`) is the project's
policy. A workspace can instead put `project.json` at its root.

The key that matters for the council is `write_roots.plan`: the folders the
bots and the agents they summon may write to. The name is historical; it is
the write scope of every chat.

```json
{
  "write_roots": {
    "plan": ["botference"]
  }
}
```

- With no `write_roots`, the bots may edit any file in the project.
- With `write_roots`, they may write only under the folders named; the rest of
  the project is read-only to them.
- `.git` folders stay unwritable whatever is granted.
- Answering "Allow always" to a write request adds the folder to
  `write_roots` in this file (see "Protected write approvals" in the README).

`"."` makes the whole project writable. A narrower list (for example
`["botference/wiki"]`) keeps the bots to one folder.

Other keys in the file (`profile`, `modes`, `agent_overrides`) belong to the
launcher and its built-in agent files, not to the council.

## Where policy is enforced

1. Before a run, the launcher refuses a mode the project has turned off.
2. While the bots work, their tools are given only the writable roots, and a
   write outside them is refused (or asked about, for a folder outside the
   project).
3. After a run, changed files are checked against the policy.

## Agent files

When the launcher looks for an agent definition by name, it tries, in order:

1. an explicit project override of a built-in name (listed in
   `agent_overrides`);
2. `botference/agents/{name}.md`;
3. `.claude/agents/{name}.md` in the project;
4. `BOTFERENCE_HOME/.claude/agents/{name}.md`.

A project file that shadows a built-in name without being listed in
`agent_overrides` is an error rather than a silent override.

## The Botference repository itself

This repository cannot have a folder called `botference/`, because the
launcher script has that name. It uses the older self-hosted layout instead:
`work/`, `build/` and `archive/` at the root, and a `project.json` there if
you add one.
Do not run `botference init` here.
