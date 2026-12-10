# Outlook dictation cleanup

An iPhone HTTPS shortcut can capture **Get Current App** as its first action, before recording, and send the app's name as the JSON text field `origin_app` in its authenticated `/transcribe` request (**Current App → Name** as the magic variable). No endpoint, tunnel, credential, gesture or clipboard change is needed. A shortcut that sends no `origin_app` gets plain transcription.

The server requests email cleanup only for Outlook (name or bundle identifier), or an explicit `format: "email"`. Other apps keep ordinary dictation. It supports either Whisper or Claude transcription. It does not read the email thread or recipient and does not send mail.

A dedicated ephemeral Claude Code print call tries Haiku first. On failure, Codex CLI uses `gpt-6-luna`, low reasoning, isolated user configuration, read-only sandbox, and disabled shell, app, browser, plugin and hook features. No existing conversation is resumed. The text is sent to Anthropic for Haiku or OpenAI for the fallback. Temporary Codex output is deleted in `finally`. No configured shortcut, credentials, recordings, or real email bodies belong in this repository.

The prompt adds paragraph breaks, removes filler and light repetition, and preserves meaning, facts, names, numbers, dates, tone and uncertainty. It must not invent greetings, signatures or commitments. This is model editing: review before sending.

Haiku failures cause a one-hour process-local cooldown. Each formatter has a 25-second timeout and one concurrent call. If both fail, the endpoint preserves the original transcript and returns `cleanup: "unavailable"` with a warning. Successful results identify `format: "email"` and `cleanup: "haiku"` or `"codex-luna"`. Existing shortcuts still copy `text`.

Tests: `node --test frontends/plugin/test/dictation-cleanup.test.mjs`. Synthetic live Luna cleanup verified.

## HTTPS app-aware message formatting

Fn Dictate HTTPS continues to send the app name captured before recording. Recognized email apps (Mail, Gmail, Outlook, Spark, Proton Mail, Yahoo Mail, Fastmail, Airmail, Edison, Canary, HEY and Superhuman) request email formatting. Recognized messaging apps (Messages, WhatsApp/Business, Signal, Telegram, Messenger, Slack, Teams, Discord, Google Messages, Viber, LINE and WeChat) request terse messages broken into short paragraphs: a new paragraph, after a blank line, for each distinct point, request, question or change of subject, and never more than three sentences in one block. A numbered list ("1. ", "2. " lines) is used only when the speaker enumerated the items themselves ("first… second…", "three things: …"); otherwise there is no list. Bullets and Markdown are never used. As a deterministic safety net, `delistMessage` always strips `-`/`*`/`•` bullets, and strips `1.`/`1)` numbers too unless `spokenEnumeration` found the speaker enumerating (two or more ordinal cues, or "<n> things/points/…"), turning each removed item into its own paragraph (message format only). Names, numbers, negations, uncertainty, commitments and all distinct points must be retained. Unknown apps and browsers stay plain; detecting the foreground app does not reveal which website or compose field is open. Additional app names can be added to the explicit sets in `dictation-cleanup.mjs`. A caller can explicitly request `format: "email"` or `format: "message"`.

A shortcut that sends neither app context nor a format stays plain. Formatter failures return the original transcript. Five routing/failure tests passed, and a synthetic three-point message passed a live Luna check without recording audio.

Message cleanup is conditional: transcripts of at most 40 whitespace-separated words and at most 240 Unicode code points return unchanged, with `cleanup: "not_needed"`. Exceeding either limit triggers terse formatting. Email formatting is unchanged. The message prompt explicitly preserves humor, sarcasm, emojis, slang, exaggeration, setup/punchline and casual tone; it must leave a passage intact when shortening would spoil its meaning or joke. This is a prompt constraint, not a guarantee of perfect humor recognition.

## Cleanup attribution

The returned text is the cleaned message and nothing else: no model name is
added to it. Which runner did the clean-up is reported only in the JSON:
`cleanup` holds the machine-readable outcome (`haiku`, `codex-luna`,
`not_needed`, `unavailable`) and `cleanup_label` a readable one (`Claude
Haiku`, `Codex GPT-6-Luna`, `not needed (short message)`, `unavailable
(original transcript)`). The prompts tell the models not to add attribution
themselves.

Haiku is attempted first. Any failure (including quota/authentication errors, timeout or
busy runner) starts the existing one-hour process-local cooldown; Luna handles requests
in that period. After the cooldown Claude is tried again. Cancellation does not continue
into Luna. The model labels identify the configured CLI model aliases, not a self-reported
model version. Restarting Council resets the cooldown.

WhatsApp Business can report `\u200eWA Business` on iOS. App-name matching strips invisible
Unicode formatting marks and normalizes spacing.
