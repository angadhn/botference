# Cohere Transcribe 2 (local) for Council dictation

A third speech-to-text engine behind Council's `POST /transcribe`, next to
Whisper (the default) and `claude-code`. It runs entirely on this Mac:
the model weights are on disk, the worker runs with `HF_HUB_OFFLINE=1`, and
audio and transcripts are never logged, kept or sent anywhere.

## Setup (once)

    scripts/setup-cohere-transcribe.sh

Idempotent. Creates `~/.botference/cohere/.venv` (Python 3.12 via `uv`;
`transformers` from git main, torch, accelerate, librosa, soundfile) and
`~/.botference/cohere/hf` (about 4.7 GB of weights, downloaded once). Set
`BOTFERENCE_COHERE_HOME` to install elsewhere. Needs Apple silicon for MPS
(it falls back to CPU, slowly) and about 9 GB of free memory while loaded.

## Using it

Add `"engine":"cohere"` to the `/transcribe` body (browser path
`/dictation/transcribe` too):

    {"engine":"cohere","audio_b64":"...","mime":"audio/mp4","cohere_mode":"verbatim"}

- `engine` absent means Whisper, exactly as before. An unknown engine is a 400.
- `cohere_mode`: `clean` (default; drops fillers such as "um") or `verbatim`
  (keeps them). Anything else is a 400.
- Response is Whisper's shape: `{ok, text, engine:"cohere", mode, seconds, took_ms}`.
  `origin_app` / `format` email and message cleanup applies to the result exactly
  as for Whisper (docs/dictation-email-cleanup.md).
- Errors carry `code`: `cohere_not_installed` (503), `cohere_busy` (503),
  `cohere_timeout` (504), `empty_transcript` (422), `cohere_failed` (502).
- `GET /transcribe` includes `cohere: {state, installed, modes}`.

## How it runs

`frontends/shared/cohere-transcribe.mjs` owns one Python worker
(`frontends/shared/cohere_worker.py`) with named states
`off | starting | ready | busy | failed`, changed by one function that refuses
illegal moves. The worker starts lazily on the first Cohere request (about 11 s
cold, then roughly 0.2 s for a short clip). Set `BOTFERENCE_COHERE_PREWARM=1`
to load it when Council starts instead.

- One request at a time: a second concurrent request gets 503 `cohere_busy`
  (no queue).
- Timeouts: startup 180 s, request 120 s (`BOTFERENCE_COHERE_STARTUP_MS`,
  `_REQUEST_MS`). On timeout or crash the worker is killed whole, the state is
  `failed`, and the next request starts a fresh one.
- A ready worker idle for 30 minutes is stopped to free memory
  (`BOTFERENCE_COHERE_IDLE_MS`, 0 disables).
- Audio is converted by ffmpeg to 16 kHz mono WAV in a private temp directory
  that is always removed.

## In the Council page

When `GET /dictation/transcribe` says `cohere.installed`, the engine picker
beside the mic lists Whisper, Cohere (local) and, when offered, Claude live
(test). Cohere records exactly like Whisper (one completed clip) and sends
`engine:"cohere"` in the body; errors (503 busy or not installed, 422 empty)
show as any dictation error does. The choice is remembered in the browser
(`botference.dictation-engine`) and can only be changed while idle. If Whisper
is missing but Cohere is installed, Cohere is selected by default and the mic
works; the "no model" notice appears only when the selected engine cannot run.
On a narrow phone screen the picker shrinks (and uses 16 px text so iOS does
not zoom).
