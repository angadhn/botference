#!/usr/bin/env bash

# ── Centralized path initialization ─────────────────────────
# Requires BOTFERENCE_HOME and BOTFERENCE_PROJECT_ROOT to be set (bootstrap).
# Defines all canonical path variables with migration shim support.

init_botference_paths() {
  BOTFERENCE_PROJECT_DIR_NAME="${BOTFERENCE_PROJECT_DIR_NAME:-botference}"
  BOTFERENCE_PROJECT_DIR="${BOTFERENCE_PROJECT_ROOT}/${BOTFERENCE_PROJECT_DIR_NAME}"
  BOTFERENCE_PROJECT_CONFIG_FILE="${BOTFERENCE_PROJECT_DIR}/project.json"
  if [ ! -f "$BOTFERENCE_PROJECT_CONFIG_FILE" ] && [ -f "${BOTFERENCE_PROJECT_ROOT}/project.json" ]; then
    BOTFERENCE_PROJECT_CONFIG_FILE="${BOTFERENCE_PROJECT_ROOT}/project.json"
  fi
  BOTFERENCE_PROJECT_AGENT_DIR="${BOTFERENCE_PROJECT_DIR}/agents"
  BOTFERENCE_PROJECT_README_FILE="${BOTFERENCE_PROJECT_DIR}/README.md"
  BOTFERENCE_CHANGELOG_FILE="${BOTFERENCE_PROJECT_ROOT}/CHANGELOG.md"
  export BOTFERENCE_PROJECT_DIR_NAME BOTFERENCE_PROJECT_DIR
  export BOTFERENCE_PROJECT_CONFIG_FILE BOTFERENCE_PROJECT_AGENT_DIR
  export BOTFERENCE_PROJECT_README_FILE BOTFERENCE_CHANGELOG_FILE

  # -- Framework-owned paths (anchored on BOTFERENCE_HOME) --
  BOTFERENCE_SPECS_DIR="${BOTFERENCE_HOME}/specs"
  BOTFERENCE_PROMPTS_DIR="${BOTFERENCE_HOME}/prompts"
  BOTFERENCE_TEMPLATES_DIR="${BOTFERENCE_HOME}/templates"
  export BOTFERENCE_SPECS_DIR BOTFERENCE_PROMPTS_DIR BOTFERENCE_TEMPLATES_DIR

  # -- Project-owned paths (anchored on BOTFERENCE_PROJECT_ROOT) --
  BOTFERENCE_PROJECT_SPECS_DIR="${BOTFERENCE_PROJECT_ROOT}/specs"
  export BOTFERENCE_PROJECT_SPECS_DIR

  if [ -d "${BOTFERENCE_PROJECT_DIR}" ]; then
    BOTFERENCE_WORK_DIR="${BOTFERENCE_PROJECT_DIR}"
    BOTFERENCE_BUILD_DIR="${BOTFERENCE_PROJECT_DIR}/build"
    BOTFERENCE_ARCHIVE_DIR="${BOTFERENCE_PROJECT_DIR}/archive"
    BOTFERENCE_CHANGELOG_FILE="${BOTFERENCE_PROJECT_DIR}/CHANGELOG.md"
  else
    BOTFERENCE_ARCHIVE_DIR="${BOTFERENCE_PROJECT_ROOT}/archive"
    # Migration shim: working files
    # Prefer work/ when present; fall back to project root for legacy layouts.
    # But a project.json in the project root means the cwd IS a botference
    # state dir (launched from inside it) — use it directly, or the exported
    # BOTFERENCE_WORK_DIR silently nests a second session store at work/
    # (this env var overrides the equivalent guard in core/paths.py).
    if [ -f "${BOTFERENCE_PROJECT_ROOT}/project.json" ]; then
      BOTFERENCE_WORK_DIR="${BOTFERENCE_PROJECT_ROOT}"
    elif [ -d "${BOTFERENCE_PROJECT_ROOT}/work" ]; then
      BOTFERENCE_WORK_DIR="${BOTFERENCE_PROJECT_ROOT}/work"
    else
      BOTFERENCE_WORK_DIR="${BOTFERENCE_PROJECT_ROOT}"
    fi

    # Migration shim: build artifacts
    # Prefer build/ when present; fall back to project root for legacy layouts.
    if [ -d "${BOTFERENCE_PROJECT_ROOT}/build" ]; then
      BOTFERENCE_BUILD_DIR="${BOTFERENCE_PROJECT_ROOT}/build"
    else
      BOTFERENCE_BUILD_DIR="${BOTFERENCE_PROJECT_ROOT}"
    fi
  fi
  export BOTFERENCE_WORK_DIR BOTFERENCE_BUILD_DIR BOTFERENCE_ARCHIVE_DIR

  # -- Derived file paths (working files) --
  BOTFERENCE_INBOX_FILE="${BOTFERENCE_WORK_DIR}/inbox.md"
  export BOTFERENCE_INBOX_FILE

  # -- Relay handoff paths (working files) --
  BOTFERENCE_HANDOFF_HISTORY_DIR="${BOTFERENCE_WORK_DIR}/handoffs"
  BOTFERENCE_HANDOFF_CLAUDE_FILE="${BOTFERENCE_WORK_DIR}/handoff-claude.md"
  BOTFERENCE_HANDOFF_CODEX_FILE="${BOTFERENCE_WORK_DIR}/handoff-codex.md"
  export BOTFERENCE_HANDOFF_HISTORY_DIR
  export BOTFERENCE_HANDOFF_CLAUDE_FILE BOTFERENCE_HANDOFF_CODEX_FILE

  # -- Derived paths (build artifacts) --
  BOTFERENCE_AI_OUTPUTS_DIR="${BOTFERENCE_BUILD_DIR}/AI-generated-outputs"
  BOTFERENCE_LOGS_DIR="${BOTFERENCE_BUILD_DIR}/logs"
  BOTFERENCE_RUN_DIR="${BOTFERENCE_BUILD_DIR}/run"
  export BOTFERENCE_AI_OUTPUTS_DIR BOTFERENCE_LOGS_DIR BOTFERENCE_RUN_DIR

  # Legacy alias: BOTFERENCE_RUN is used extensively throughout the codebase
  BOTFERENCE_RUN="$BOTFERENCE_RUN_DIR"
  export BOTFERENCE_RUN

  mkdir -p "$BOTFERENCE_ARCHIVE_DIR"
  mkdir -p "$BOTFERENCE_RUN_DIR"

  if [ -d "${BOTFERENCE_PROJECT_DIR}" ]; then
    mkdir -p "$BOTFERENCE_PROJECT_AGENT_DIR" "$BOTFERENCE_HANDOFF_HISTORY_DIR"
    mkdir -p "$BOTFERENCE_AI_OUTPUTS_DIR" "$BOTFERENCE_LOGS_DIR"
  fi

  load_project_policy
}

load_project_policy() {
  BOTFERENCE_PROJECT_PROFILE="legacy"
  BOTFERENCE_MODE_PLAN_ALLOWED=true
  BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS=""
  export BOTFERENCE_PROJECT_PROFILE BOTFERENCE_MODE_PLAN_ALLOWED
  export BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS

  if [ ! -f "$BOTFERENCE_PROJECT_CONFIG_FILE" ]; then
    return 0
  fi

  local policy_env
  policy_env=$(python3 - "$BOTFERENCE_PROJECT_CONFIG_FILE" <<'PY'
import json
import shlex
import sys
from pathlib import Path

cfg = Path(sys.argv[1])
data = json.loads(cfg.read_text(encoding="utf-8"))

def q(value):
    return shlex.quote(value)

plan_allowed = data.get("modes", {}).get("plan", True)
print(f"BOTFERENCE_PROJECT_PROFILE={q(data.get('profile', 'legacy'))}")
print(f"BOTFERENCE_MODE_PLAN_ALLOWED={'true' if plan_allowed else 'false'}")
print(f"BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS={q(','.join(data.get('write_roots', {}).get('plan', [])))}")
PY
)
  eval "$policy_env"
  export BOTFERENCE_PROJECT_PROFILE BOTFERENCE_MODE_PLAN_ALLOWED
  export BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS
}

mode_is_allowed() {
  local mode=$1
  case "$mode" in
    plan) $BOTFERENCE_MODE_PLAN_ALLOWED ;;
    *) return 0 ;;
  esac
}


# ── CLI argument parsing ─────────────────────────────────────

normalize_project_dir_name() {
  local raw=${1:-}
  case "$raw" in
    ""|"."|".."|*/*|*\\*|*[!A-Za-z0-9_-]*)
      echo "Error: --project-dir must be a slug using letters, numbers, hyphens, or underscores." >&2
      return 2
      ;;
  esac
  case "$raw" in
    botference|botference-*|botference_*)
      printf '%s\n' "$raw"
      ;;
    *)
      printf 'botference-%s\n' "$raw"
      ;;
  esac
}

# The launcher's modes, one list. 'plan' is the chat (Ink TUI, or the
# Council web app with --web/--share); the name is historical and is what
# BOTFERENCE_ACTIVE_MODE carries to the bots' tools. 'init' scaffolds a
# project. Every other command is handled before parse_launch_args.
LAUNCH_MODES="plan init"

set_launch_mode() {
  case " $LAUNCH_MODES " in
    *" $1 "*) LAUNCH_MODE="$1" ;;
    *)
      echo "Error: unknown launch mode '$1' (known: $LAUNCH_MODES)." >&2
      return 2
      ;;
  esac
}

# Words and flags of the removed build loop (botference build, research-plan,
# archive, -p, the solo --claude planner): one sentence and a non-zero exit.
removed_launch_word() {
  echo "botference: '$1' is gone (the build loop was removed); open a chat with 'botference' and ask the bots instead." >&2
  return 2
}

parse_launch_args() {
  LAUNCH_MODE="plan"
  SHOW_HELP=false
  CLI_MODEL=""
  DEBUG_PANES=false
  UI_MODE="ink"
  WEB_MODE=false
  SHARE_MODE=false
  SERVICE_MODE=false
  NO_AUTH_MODE=false
  WEB_PORT=""
  CLAUDE_TRANSPORT="${BOTFERENCE_CLAUDE_TRANSPORT:-programmatic}"
  INIT_PROFILE="vault-drafter"
  # init's hand-off to 'botference site' (frontends/plugin/site-cli.mjs):
  # --serve / --rebuild / --no-rebuild are passed through untouched
  SITE_ARGS=()
  PROJECT_DIR_NAME="${BOTFERENCE_PROJECT_DIR_NAME:-botference}"

  while [ "$#" -gt 0 ]; do
    local arg="$1"
    shift
    case "$arg" in
      init) set_launch_mode init ;;
      plan) set_launch_mode plan ;;
      build|research-plan|archive|-p|--claude|--serial|--parallel|--orchestrated|--run-tag=*|[0-9]*)
        removed_launch_word "$arg"
        return 2
        ;;
      --anthropic-model=*) CLI_MODEL="${arg#--anthropic-model=}" ;;
      --project-dir=*) PROJECT_DIR_NAME="${arg#--project-dir=}" ;;
      --project-dir)
        if [ "$#" -eq 0 ]; then
          echo "Error: --project-dir requires a directory name." >&2
          return 2
        fi
        PROJECT_DIR_NAME="$1"
        shift
        ;;
      --claude-interactive) CLAUDE_TRANSPORT="tmux" ;;
      --claude-transport=*) CLAUDE_TRANSPORT="${arg#--claude-transport=}" ;;
      --claude-transport)
        if [ "$#" -eq 0 ]; then
          echo "Error: --claude-transport requires a value." >&2
          return 2
        fi
        CLAUDE_TRANSPORT="$1"
        shift
        ;;
      --ink) UI_MODE="ink" ;;
      --web) WEB_MODE=true ;;
      --share) WEB_MODE=true; SHARE_MODE=true ;;
      --service) SERVICE_MODE=true ;;
      --no-auth) NO_AUTH_MODE=true ;;
      --port=*) WEB_PORT="${arg#--port=}" ;;
      --port)
        if [ "$#" -eq 0 ]; then
          echo "Error: --port requires a number." >&2
          return 2
        fi
        WEB_PORT="$1"
        shift
        ;;
      --profile=*) INIT_PROFILE="${arg#--profile=}" ;;
      --serve=*|--rebuild=*|--no-rebuild) SITE_ARGS+=("$arg") ;;
      --serve|--rebuild)
        if [ "$#" -eq 0 ]; then
          echo "Error: $arg requires a value." >&2
          return 2
        fi
        SITE_ARGS+=("$arg" "$1")
        shift
        ;;
      --no-debug-panes) DEBUG_PANES=false ;;
      --help|-h) SHOW_HELP=true ;;
    esac
  done

  if $WEB_MODE && [ "$LAUNCH_MODE" != "plan" ]; then
    echo "Error: --web/--share apply to the chat only (botference plan --web)." >&2
    return 2
  fi
  if $NO_AUTH_MODE && ! $SHARE_MODE; then
    echo "Error: --no-auth only makes sense with --share." >&2
    return 2
  fi
  if $SERVICE_MODE && ! $SHARE_MODE; then
    echo "Error: --service requires --share (botference plan --share --service)." >&2
    return 2
  fi
  if [ -n "$WEB_PORT" ] && ! [[ "$WEB_PORT" =~ ^[0-9]+$ ]]; then
    echo "Error: --port expects a number, got '$WEB_PORT'." >&2
    return 2
  fi

  BOTFERENCE_PROJECT_DIR_NAME=$(normalize_project_dir_name "$PROJECT_DIR_NAME") || return $?
  BOTFERENCE_CLAUDE_TRANSPORT="$CLAUDE_TRANSPORT"
  export BOTFERENCE_PROJECT_DIR_NAME BOTFERENCE_CLAUDE_TRANSPORT
}

show_help() {
  cat <<'HELP'
Usage: botference [options]                      (opens the council room)
       botference [options] [init|plan]
       botference [plan] [--web|--share [--no-auth] [--service]] [--port N]
       botference review [dir] [--share [--service]] [--hosted] [--port N] [--no-agents] [--upgrade]
       botference discuss [--port N] [--service] [--no-agents] [--hosted] [--share] [--here]
       botference discuss --install-autostart | --uninstall-autostart
       botference discuss --install-tunnel | --uninstall-tunnel
       botference service <start|stop|list|logs> …
       botference see <url | :port | service-name> [label] [--viewport WxH]
       botference site [dir] [--serve <origin>] [--rebuild <cmd> | --no-rebuild] [--kind <k>]
       botference sites [--remove <dir>]

Modes:
  init              Bootstrap a project-local state directory, and put the
                    project in Discuss's scope (as 'botference site' does;
                    --serve <origin> / --rebuild <cmd> pass through)
  site              Put this project in Discuss's scope (for a repo that is
                    already initialised): writes .botference/site.json
                    (kind detected — Jupyter Book, Jekyll or plain — and a
                    guessed serve origin, printed; --serve <origin>,
                    --rebuild <cmd> | --no-rebuild, --kind <k>), gitignores
                    .botference/, registers it in ~/.botference/sites.json,
                    and tells a running companion. See 'botference site --help'.
  sites             List the registered projects (kind, origin, on/off,
                    whether the companion sees them); --remove <dir> takes
                    one out
  plan              Free-form council: you + Claude + Codex in one room;
                    the bots can hand each other the floor until the
                    conversation returns to you. The default: plain
                    'botference' does the same. To have something built,
                    ask the bots in the chat: they summon build agents
  review            Set up + serve the document-review interface in a document
                    repo (dir defaults to cwd). First run copies the engine into
                    <dir>/review/, detects the config, and builds the site; every
                    run serves it. Agents turn on automatically when python3 and
                    a claude/codex CLI are on PATH (--no-agents forces off,
                    --agents forces on; --share tunnels a password-protected URL
                    via cloudflared, --hosted for hosted mode without the tunnel,
                    --upgrade to refresh engine files). Requires pandoc. See
                    'botference review --help'.
  discuss           Serve Discuss, the companion for the browser
  (alias: plugin)   extension (frontends/plugin/extension — load unpacked
                    once): highlight text on static article pages, comment,
                    @-mention bots for inline replies, export pages to
                    Obsidian, and read/annotate it all from a phone. Bot
                    chats land in this workspace's council under project
                    "Plugin pages". Agents auto-detect like review;
                    --service runs it detached as 'plugin-web';
                    --install-autostart (macOS) hands this workspace's
                    companion to launchd so it is running after every
                    login (--uninstall-autostart removes it); --share
                    invites collaborators (password gate + tunnel, guest
                    reading room at /pages); --install-tunnel gives it
                    ONE permanent address instead (a named cloudflared
                    tunnel at discuss.botference.com (and the vault's
                    quiz at memorizer.botference.com) — plugin.botference.com
                    stays answered as the old door — hosted mode, a
                    password saved in ~/.botference/plugin-password —
                    --uninstall-tunnel reverses it); the workspace is
                    sticky across directories (--here overrides).
                    See 'botference discuss --help'.
  service           Managed long-lived processes (servers, tunnels) that
                    survive the shell — and the whole process group — that
                    started them (the sanctioned way for agents to leave
                    something running after their turn ends):
                      service start <name> -- <command…>   ([a-z0-9-] name)
                      service stop <name> | stop --all
                      service list
                      service logs <name> [-n N]
                    Ledger: .botference/services.json; logs under
                    .botference/logs/. See 'botference service help'.

Options:
  --anthropic-model=<name>  Override Anthropic model (Claude participant)
  --claude-interactive
                    Experimental botference mode: mirror interactive Claude through tmux
  --claude-transport=<programmatic|tmux>
                    Select Claude transport for botference mode
  --ink             Use Ink (Node.js) TUI for botference mode (default)
  --web             Plan mode in the browser instead of the TUI: serves the
                    council chat web app locally and prints the URL
  --share           Like --web, plus a password gate and a cloudflared tunnel:
                    prints one shareable https URL + password (use it from
                    your phone). Set BOTFERENCE_TUNNEL=<your-tunnel-name> for
                    a stable URL via a named cloudflared tunnel.
  --service         With --share only (plan and review): run the whole share
                    (server + tunnel) as a managed service instead of in the
                    foreground — prints the usual "share this: URL password"
                    line, then returns control. Service names: council-share
                    (plan) / review-share (review). Stop with
                    'botference service stop <name>'.
  --no-auth         With --share only: skip the password gate entirely.
                    ⚠ no password: anyone with this URL can drive your
                    agents, which can read and write files on this machine.
                    URLs leak (link previews, chat logs). Prefer the default
                    password.
  --port=<n>        Port for --web/--share (default: 4187)
  --no-debug-panes  Disable debug panes in botference mode
  --profile=<name>  Init profile (default: vault-drafter)
  --project-dir=<slug>  Project-local state directory slug (default: botference)
  --help, -h        Show this help and exit

Supported models:
  claude-fable-5-2      Anthropic Fable 5.2 (1M context; $8/$40 per MTok, 20% below 5.1; default Claude participant)
  claude-fable-5-1      Anthropic Fable 5.1 (1M context)
  claude-fable-5        Anthropic Fable 5   (1M context)
  claude-opus-5-6       Anthropic Opus 5.6  (1M context; default for summoned build agents)
  claude-opus-5-5       Anthropic Opus 5.5  (1M context; Fable-5.1-class at ~40% lower cost; default effort medium)
  claude-opus-5         Anthropic Opus 5    (1M context)
  claude-opus-4-8       Anthropic Opus 4.8  (1M context)
  claude-opus-4-7       Anthropic Opus 4.7  (1M context)
  claude-opus-4-6       Anthropic Opus 4.6  (1M context)
  claude-sonnet-5-6     Anthropic Sonnet 5.6 (1M context)
  claude-sonnet-5-5     Anthropic Sonnet 5.5 (1M context)
  claude-sonnet-4-6     Anthropic Sonnet 4.6 (1M context)
  claude-haiku-4-5      Anthropic Haiku 4.5  (200k context)
  gpt-6.3-astra         OpenAI GPT-6.3 Astra (default Codex participant; effort low..max, ultra)
  gpt-6-astra           OpenAI GPT-6 Astra   (1.05M context)
  gpt-6-sol             OpenAI GPT-6 Sol     (1.05M context; large; effort low..max, ultra)
  gpt-6-luna            OpenAI GPT-6 Luna    (1.05M context; small, cheapest; effort low..max)
  gpt-5.6-sol           OpenAI GPT-5.6 Sol   (1.05M context)
  gpt-5.6-terra         OpenAI GPT-5.6 Terra (1.05M context, cheaper)
  gpt-5.6-luna          OpenAI GPT-5.6 Luna  (1.05M context, fastest)
  gpt-5.5               OpenAI GPT-5.5       (258k context on high effort)
  gpt-5-latest          OpenAI GPT-5 latest  (probes gpt-5.6-sol, falls back to gpt-5.5)
  gpt-5.4               OpenAI GPT-5.4       (272k context)
  gpt-4o                OpenAI GPT-4o        (128k context)
  gpt-4o-mini           OpenAI GPT-4o mini   (128k context)
  o3                    OpenAI o3            (200k context)
  o4-mini               OpenAI o4-mini       (200k context)

  The model menus also offer models the installed claude and codex tools
  list themselves (newly released ones appear without an update here).
  BOTFERENCE_MODEL_DISCOVERY=0 turns that off.

Model resolution order:
  1. --anthropic-model flag
  2. ANTHROPIC_MODEL env var
  3. The "plan" entry's model in context-budgets.json
  4. Default: claude-fable-5-2 (falls back to claude-opus-5 on credit errors)

Environment variables:
  ANTHROPIC_MODEL          Global Anthropic model override (same as --anthropic-model)
  OPENAI_MODEL           OpenAI participant model (default: gpt-6.3-astra)
  OPENAI_REASONING_EFFORT Codex participant reasoning effort in planner sessions (default: medium; low|medium|high|xhigh|max|ultra)
  BOTFERENCE_HOME          Path to botference framework install
  BOTFERENCE_PROJECT_DIR_NAME Project-local state directory slug/name (default: botference)
  ANTHROPIC_API_KEY     API key for Anthropic models
  OPENAI_API_KEY        API key for OpenAI models
  COUNCIL_PASSWORD      Password for plan --share (generated when unset)
  BOTFERENCE_TUNNEL     Named cloudflared tunnel for --share (stable URL);
                        one-time setup: cloudflared tunnel login / create /
                        route dns (see the man page)
  BOTFERENCE_TUNNEL_URL The hostname routed to that tunnel (printed as the
                        share URL when set)

Examples:
  botference init                                     # Bootstrap botference/ in this project
  botference init --project-dir=spaceship             # Bootstrap botference-spaceship/ instead
  botference site --serve 8000                        # This book, served at localhost:8000, in Discuss's scope
  botference sites                                    # Which projects Discuss treats as yours
  botference --project-dir=spaceship plan             # Use botference-spaceship/
  botference                                          # Open the council room
  botference plan                                     # The same room
  botference plan --web                               # The same room in your browser
  botference plan --share                             # Browser room tunneled to your phone (password printed)
  botference plan --anthropic-model=claude-sonnet-4-6 # Override Anthropic model
  OPENAI_MODEL=o3 botference plan                     # Override OpenAI model
  botference review                                   # Review interface for the paper in cwd (agents auto-detected)
  botference review --share                           # One shareable tunnel URL + password for collaborators
  botference review ~/papers/acta --no-agents --port 4280
  botference review --share --service                 # Share as a managed service; returns control
  botference service start docs -- python3 -m http.server 8000
  botference service list                             # name, pid, uptime, alive/dead, command, log
  botference service stop docs
HELP
}
