# Setting up dictation

The mic button is always there (in the Council web page and in every Discuss
message box). If this computer has no speech-to-text model, pressing it does
not record: it shows a short notice and you keep typing. Nothing here installs
automatically, and nothing is required. Some computers cannot run whisper.cpp,
and that is fine.

You can hand this page to your coding agent and ask it to set dictation up.

## What dictation needs

The default engine is Whisper, run locally. It needs both:

1. **whisper.cpp**, which provides the `whisper-cli` program:
   `brew install whisper-cpp` (Homebrew, macOS). Check with `which whisper-cli`.
2. **A ggml model file** at `~/.botference/models/ggml-large-v3-turbo.bin`
   (create the folder if needed; the model is downloadable from the
   `ggerganov/whisper.cpp` models on Hugging Face). The first of these that
   exists is used:
   - the path in `BOTFERENCE_WHISPER_MODEL`;
   - `~/.botference/models/ggml-large-v3-turbo.bin`;
   - Superwhisper's own copy,
     `~/Library/Application Support/superwhisper/ggml-small.en.bin`, if that
     app is installed.

`ffmpeg` must also be on the PATH (it converts the recording). Override the
programs with `BOTFERENCE_WHISPER_BIN` and `BOTFERENCE_FFMPEG_BIN` if they live
somewhere unusual.

When either `whisper-cli` or the model is missing, the notice says which.

## Optional engines

- **Cohere Transcribe 2**, a second local engine for Shortcuts
  (`"engine":"cohere"`): run `scripts/setup-cohere-transcribe.sh`. See
  docs/council-cohere-dictation.md.
- **Claude live dictation** in the Council web page (the dictation selector,
  `COUNCIL_CLAUDE_DICTATION`): see docs/council-claude-dictation.md. It works
  without Whisper.

## Checking it

Restart the Council server or companion after installing, reload the page, and
press the mic button: it should start recording instead of showing the notice.
`GET /transcribe` also reports `ok`, and when not ok, `missing` (`bin`,
`model` or `both`) and a plain `reason`.
