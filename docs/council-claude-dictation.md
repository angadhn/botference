# Optional Claude dictation in Council

Whisper remains the default. The optional Claude path uses the native FnDictate
Claude Bridge on the Mac; it is an experimental adapter to Claude Code's voice
mode, not a documented file-transcription API. Audio goes to Anthropic for this
engine. Whisper continues to process audio locally.

## Enable on the existing server

Build `ClaudePhone/build.sh` in the FnDictate repository. The Mac needs BlackHole
2ch, a working signed-in Claude Code voice session, and the permissions required
by FnDictate. Set `COUNCIL_CLAUDE_DICTATION=1` in the environment of the existing
Council service, then restart it while `/presence` has no active runs.

The default worker path is
`~/Developer/FnDictate/build/Fn Dictate Claude Bridge.app/Contents/MacOS/ClaudeBridge`.
Override it with `FNDICTATE_CLAUDE_WORKER` if installed elsewhere. No new hostname,
tunnel or Cloudflare policy is required. Existing Council authentication applies.

Browser status and completed Whisper recordings use `/dictation/transcribe`,
an alias under the existing parent Council Access application. Shortcuts keep
using `/transcribe`, whose separate Access application accepts service tokens.
This avoids a cross-origin Cloudflare login redirect during browser `fetch`.
Both aliases use the same Council password/cookie gate and transcription code.

After reloading Council, choose **Claude live (test)** beside the microphone.
Tap the microphone, wait for **Listening**, speak, then tap again. Partial words
grow in the composer; the final text remains editable and is never sent as a
chat message automatically. Escape cancels. A second tap while preparing also
cancels. Whisper can be selected again at any time when idle.

Use the same HTTPS Council page on iPhone Safari, grant microphone permission,
and follow the same steps. Browser microphone capture must be tested on the
actual phone; this implementation does not promise recording after Safari is
backgrounded or the phone locks.

## iPhone Shortcut

The existing authenticated `POST /transcribe` accepts an additional JSON field:

```json
{"engine":"claude-code","audio_b64":"BASE64_AUDIO","mime":"audio/mp4"}
```

It returns `{ "ok": true, "text": "…", "engine": "claude-code", "took_ms": 1234 }`.
An empty/whitespace Claude result is a `422` error with `ok:false`, never a
successful copy result. Authenticated status GETs include `last_upload` with
completion time, engine, HTTP status, character count and a safe error code.
This process-local diagnostic contains no audio, transcript or credentials and
resets when Council restarts. It records HTTP uploads, not live WebSocket sessions.
Omitting `engine` retains the existing Whisper behavior. A separate Claude
Shortcut is preferable to overwriting the working Whisper shortcut. Only show
the Copied notification after `ok` is true and nonempty `text` has been copied.

The completed clip is replayed into Claude in real time. A 60-second phone clip
therefore requires approximately another 60 seconds plus startup/finalization;
this is not a speed optimization over Whisper. Live browser streaming avoids
that extra replay wait by sending audio as it is recorded. Completed phone
clips are limited to 90 seconds to leave time for startup/finalization within
the existing HTTP proxy timeout. Live browser dictation allows up to three
minutes. Both paths share one Claude dictation slot. Use Whisper for longer
phone recordings.

Phone M4A conversion uses a private temporary file so ffmpeg can seek to the
container metadata. The file is removed in `finally`, including error paths.
The worker restores the previous default Mac input on normal shutdown,
cancellation, EOF and handled termination. Do not run desktop dictation at the
same time; the worker rejects known active native sessions.
If native audio initialization hangs, the broker terminates the worker and runs
its lock-protected audio recovery helper before releasing the dictation slot.

## Verification and rollback

Protocol/auth/routing tests use a disposable fake worker; UI tests use happy-dom:

```sh
node --test frontends/plugin/test/claude-dictation.test.mjs frontends/plugin/test/claude-dictation-ui.test.mjs
node frontends/plugin/test/ws-hardening.test.mjs
node frontends/plugin/test/transcribe.test.mjs
```

Explicit real-worker test, using a synthetic speech clip (temporarily changes
the Mac's audio input, so don't run it during other dictation):

```sh
node frontends/plugin/test/claude-dictation-live.mjs /path/to/synthetic.m4a
```

On 2026-12-01 an 8.7-second clip produced 21 partial updates and the expected
final transcript in 12.26 seconds over local WebSocket. The completed M4A HTTP
path returned the same transcript in 12.37 seconds after conversion. These are
local integration measurements, not an iPhone network benchmark.

To disable the experiment, remove `COUNCIL_CLAUDE_DICTATION` (or set it to `0`)
and restart Council. Whisper and the original phone shortcut remain available.

## Deployment result (December 1, 2026)

Enabled in the existing Council service after the owner restarted a stuck macOS
CoreAudio service. Deployed authenticated M4A upload returned the expected
transcript in 12.48 seconds; deployed WebSocket produced 20 partials and the
correct final text in 12.55 seconds (8.7-second synthetic sample). The owner
confirmed real iPhone browser streaming works. The separate configured
Fn Dictate Claude clipboard Shortcut still needs a physical-phone run.
