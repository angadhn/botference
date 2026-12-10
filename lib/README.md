> [!NOTE]
> This README was AI-generated. I (Angadh) have not manually authored this nor checked it.

# lib/

Sourced shell helpers for [`botference`](../botference).

| File | Responsibility |
|------|----------------|
| `config.sh` | Paths, project policy, the launcher's mode list and argument parsing, help |
| `exec.sh` | Model resolution for the chat (`resolve_model`, `resolve_cli_model`, `resolve_context_window`) |
| `council.sh` | `botference plan --web/--share`: serve the Council web app |
| `review.sh`, `see.sh`, `service.sh`, `plugin.sh`, `tunnel.sh` | `review`, `see`, `service`, `discuss`, and the cloudflared tunnel |

These files are sourced by `botference`; they are not standalone entrypoints.
