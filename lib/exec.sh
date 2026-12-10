#!/usr/bin/env bash

resolve_model() {
  local agent_name="${1:-}"
  local budgets_file="${BOTFERENCE_HOME}/context-budgets.json"
  local model=""

  # ANTHROPIC_MODEL is a global override — when set, it wins over per-agent config.
  if [ -n "${ANTHROPIC_MODEL:-}" ]; then
    echo "$ANTHROPIC_MODEL"
    return
  fi

  # Otherwise check per-agent model in context-budgets.json
  if [ -n "$agent_name" ] && [ -f "$budgets_file" ] && command -v jq >/dev/null 2>&1; then
    model=$(jq -r --arg a "$agent_name" '.[$a].model // empty' "$budgets_file" 2>/dev/null || true)
  fi
  if [ -z "$model" ]; then
    model="${ANTHROPIC_MODEL:-claude-fable-5-1}"
  fi
  echo "$model"
}

resolve_effort() {
  local agent_name="${1:-}"
  local budgets_file="${BOTFERENCE_HOME}/context-budgets.json"
  local effort=""

  if [ -n "$agent_name" ] && [ -f "$budgets_file" ] && command -v jq >/dev/null 2>&1; then
    effort=$(jq -r --arg a "$agent_name" '.[$a].effort // empty' "$budgets_file" 2>/dev/null || true)
  fi
  echo "$effort"
}

resolve_model_and_effort() {
  # Resolves CLI model name and effort flag for a given agent.
  # Sets globals: CLI_MODEL, EFFORT_FLAG
  # Usage: resolve_model_and_effort <model> <agent_name>
  local model="${1:-}"
  local agent_name="${2:-}"
  local effort

  CLI_MODEL=$(resolve_cli_model "$model")
  effort=$(resolve_effort "$agent_name")
  EFFORT_FLAG=""
  if [ -n "$effort" ]; then
    EFFORT_FLAG="--effort $effort"
  fi
}


resolve_cli_model() {
  # Append [1m] to Claude model names when the context window is 1M.
  # This tells the claude CLI to use the extended context window.
  local model="${1:-claude-opus-5}"
  local ctx_window
  ctx_window=$(resolve_context_window "$model")
  if [ "$ctx_window" -ge 1000000 ] 2>/dev/null; then
    case "$model" in
      claude-*) echo "${model}[1m]" ;;
      *) echo "$model" ;;
    esac
  else
    echo "$model"
  fi
}

resolve_context_window() {
  # BOTFERENCE_CONTEXT_WINDOW overrides per-model defaults (e.g. 1000000 for 1M plans)
  if [ -n "${BOTFERENCE_CONTEXT_WINDOW:-}" ]; then
    echo "$BOTFERENCE_CONTEXT_WINDOW"
    return
  fi
  local model="${1:-claude-opus-5}"
  case "$model" in
    gpt-5-latest) echo 272000 ;;
    gpt-5.6*) echo 1050000 ;;
    gpt-5.5*) echo 258000 ;;
    gpt-5.4*) echo 272000 ;;
    gpt-4o|gpt-4o-mini) echo 128000 ;;
    claude-haiku*) echo 200000 ;;
    *) echo 1000000 ;;  # Claude Opus/Sonnet default 1M; set BOTFERENCE_CONTEXT_WINDOW=200000 to revert
  esac
}
