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

## Optional faster engine: the Metal worker

An opt-in second worker for the same broker: a small Swift helper
(`frontends/shared/cohere-metal-worker/`) that runs the same 2.15B model on the
GPU through the open-source [cohere-metal](https://github.com/BradleyFarquharson/cohere-metal)
port. It speaks exactly the Python worker's line protocol, so callers cannot tell
the two apart. On a trial machine it answered about five times faster (a 10 s clip
in 0.04 s against 0.23 s) with about a third of the memory, and gave the same
words and word times on synthetic speech. It is an **unofficial third-party port,
pinned to one commit** (`6a63cfa`), not affiliated with Cohere. The default stays
the PyTorch worker.

1. Build the helper (Apple silicon, macOS 15 or later, Command Line Tools only;
   the first build fetches the pinned source once, which is the only network use):

        frontends/shared/cohere-metal-worker/build.sh

   The binary lands in `frontends/shared/cohere-metal-worker/.build/release/`
   (git-ignored); keep that folder together, the binary reads its GPU kernels
   from the bundle beside it. Its first start compiles the kernels (about 2 s).
2. Export the model once with the upstream tool (`tools/export.py` in a clone of
   the port, which needs its own Python environment; see its README):

        python tools/export.py --model-dir CohereLabs/cohere-transcribe-2.0 \
            --encoder-quant q8 --decoder-quant q4 --out "$HOME/.cache/cohere-metal/full-q8q4"

   Keep both `--...-quant` options: live dictation needs the word-timestamp
   heads, which the upstream tool leaves out of an unquantized 2.15B export.

   The default model folder is `~/.cache/cohere-metal/full-q8q4`;
   `BOTFERENCE_COHERE_METAL_MODEL` points elsewhere (and
   `BOTFERENCE_COHERE_METAL_BIN` at another binary).
3. Turn it on with `BOTFERENCE_COHERE_ENGINE=metal` and restart Council. Turn it
   off by unsetting it (or `=torch`). The choice is made once at start-up; the
   status (`cohere.worker` in `GET /dictation/transcribe`) says `torch` or `metal`.

Fallback: `metal` is used only when the built helper and the model folder both
exist (and the folder has `alignment.json`, the sign of those heads); otherwise the broker uses `torch` and logs one line saying why. If the
metal worker fails to start or dies, the broker's usual `failed` handling
applies, and, when the PyTorch worker is installed, from the next start on it
uses `torch` for the rest of that process's life (logged once; with no PyTorch
install it stays on metal and simply restarts). The worker is one named field
(`COHERE_WORKERS = torch | metal`) moved by one function; the only legal move is
metal to torch. Restart Council to try metal again.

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

## Cohere live (text as you speak)

A fourth choice in the picker, **Cohere live**, offered when Cohere is
installed and the server is new enough (`GET /dictation/transcribe` has
`cohere.live`). Tap the mic, speak; words appear in the composer while you
speak, grey while they may still change and solid once committed; tap again to
finish. The text stays editable and is never sent on its own. Esc (or a tap
while it is still starting) cancels and puts the draft back; if the connection
fails mid-way, the words already committed are kept. **Cohere (local)** (one
clip, transcribed after you stop) is still there.

How it works (the design of Simon Willison's cohere-transcribe-ui, Apache-2.0):

- The page captures the mic (echo cancellation, noise suppression and
  automatic gain on; the AudioContext is made in the tap, for iOS), resamples
  to 16 kHz mono float32 and sends ~128 ms blocks over Council's existing
  authenticated WebSocket, `/ws?dictation=cohere` (base64 in JSON text frames,
  like Claude live; Council's socket reader takes text frames only).
- `frontends/shared/cohere-live.mjs` runs an energy voice-activity detector on
  30 ms frames and keeps the open utterance. Every 0.3 s of new audio (once it
  holds 0.25 s of speech) it re-transcribes the WHOLE open utterance →
  `partial`. After 1.0 s of silence it transcribes once more → `final`, and a
  new utterance begins. At 20 s it force-commits the words that end before
  (length − 2 s) using word timestamps and carries the rest over; the next
  text starts lower-case if the committed part did not end a sentence. All
  of these constants are in `LIVE`, one object.
- The session (`LIVE_MODES`: waiting, starting, listening, finishing, done,
  cancelled, failed) and the utterance (`UTTERANCE_MODES`: between, speaking,
  continuing) each have one mode field and one mover that refuses illegal
  moves; so does the page (`UI_MODES` in `assets/cohere-live.js`).
- One live session at a time on the machine (the worker is one).

### One worker for batch and live

There is ONE Cohere worker (one copy of the model). The worker accepts a
second request shape, `{"pcm": <base64 float32>, "timestamps": bool}`, beside
`{"wav": path}`, and keeps no state. The broker gives each request a kind
(`COHERE_JOBS`):

- `batch` (a whole clip): refused at once with 503 `cohere_busy` if another
  clip is running or waiting, or the worker is still starting (as before). If
  live work holds the worker it waits at the front of the line, up to 5 s
  (`BATCH_WAIT_MS`); a live request takes well under a second.
- `final` (a live commit): waits at the back of the line; never dropped
  (retried once, then the session fails and keeps what it had).
- `partial`: runs only if the worker is free and nobody waits, else it is
  skipped; the next partial covers the same words.

So a batch clip sent during live dictation costs at most one live request's
wait (measured: answered in 0.2 s mid-stream), and live text just pauses for
that moment.

### Measured (2026-12-07, Apple silicon, full model, MPS)

A 44-second `say` clip streamed in real time through the live path
(`node frontends/plugin/test/cohere-live-real.mjs clip.f32 --batch-at=8 --batch-wav=other.wav`):
120 partials at 0.1–0.5 s each (growing with the utterance), finals 0.13–0.39 s
after the 1 s pause, a forced commit at 20 s that lost and repeated nothing,
`done` 0.18 s after stop, and a batch clip sent mid-stream answered in 0.2 s.
The text matched the script word for word apart from punctuation.

### The Hub

The owner's Hub page uses the same live path through the companion:
`frontends/plugin/SPEC.md`, amendment 2026-12-07 (`/hub-link/live`).
