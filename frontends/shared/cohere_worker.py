"""Local Cohere Transcribe 2 worker for Council's /transcribe ("engine":"cohere")
and for live dictation (cohere-live.mjs).

Loads the model once, then serves one request at a time over stdin/stdout,
one JSON object per line. Two request shapes share the one model:

  batch: {"wav": "/path/16k-mono.wav", "mode": "clean"|"verbatim", "language": "en"|null}
  live : {"pcm": "<base64 float32 little-endian, 16 kHz mono>", "mode": ..., "language": ...,
          "timestamps": true|false}
  out  : {"ok": true, "text": "...", "words": [{"text", "start", "end"}, ...]}
         (words only for a live request with timestamps; seconds from the
         start of that audio)  or  {"ok": false, "code": "..."}

The worker keeps no state between requests: the live session (VAD, utterances,
partial/final timing) lives in Node, which sends the whole open utterance each
time. It prints {"ready": true} once the model is loaded. Fully local: the
broker sets HF_HUB_OFFLINE=1. Audio and transcripts are never logged; error
replies carry a short code only, never the exception text (which may quote
input).
"""
import base64
import json
import sys

# libraries may print; the protocol owns the real stdout
_out = sys.stdout
sys.stdout = sys.stderr

SAMPLE_RATE = 16_000
MAX_PCM_SECONDS = 60      # one live request: the open utterance (force-committed at 20 s)


def reply(obj):
    _out.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _out.flush()


def main():
    import numpy as np
    import torch
    from huggingface_hub import snapshot_download
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    rid = "CohereLabs/cohere-transcribe-2.0"
    # The local snapshot folder, not the repo id: offline, loading by id skips
    # the alignment_tokenizer subfolder that word timestamps need.
    try:
        src = snapshot_download(rid)
    except Exception:
        src = rid
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    proc = AutoProcessor.from_pretrained(src)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        src, device_map=device, **({"dtype": torch.bfloat16} if device == "mps" else {}))

    def run(audio, clean, language, timestamps=False):
        inp = proc.apply_transcription_request(
            audio, language=language, transcript_mode="clean" if clean else "verbatim"
        ).to(model.device, dtype=model.dtype)
        chunk = inp["audio_chunk_index"]
        with torch.inference_mode():
            if timestamps:
                out = model.generate(**inp, return_alignment_logits=True)
                seqs = out.sequences
            else:
                out = model.generate(**inp)
                seqs = out
        if device == "mps":
            torch.mps.synchronize()
        text = proc.decode(seqs, skip_special_tokens=True, audio_chunk_index=chunk)[0]
        if not timestamps:
            return {"text": str(text)}
        aligned = proc.align_word_timestamps(
            [text], out.alignment_logits, inp["attention_mask"],
            language=language, audio_chunk_index=chunk)[0]
        words = [{"text": str(w["text"]), "start": float(w["timestamp"][0]), "end": float(w["timestamp"][1])}
                 for w in aligned["chunks"]]
        return {"text": str(text), "words": words}

    reply({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("mode") not in ("clean", "verbatim"):
                reply({"ok": False, "code": "bad_request"})
                continue
            clean, language = req["mode"] == "clean", req.get("language") or "en"
            if isinstance(req.get("wav"), str):
                reply({"ok": True, **run(req["wav"], clean, language)})
            elif isinstance(req.get("pcm"), str):
                raw = base64.b64decode(req["pcm"], validate=True)
                if not raw or len(raw) % 4 or len(raw) > MAX_PCM_SECONDS * SAMPLE_RATE * 4:
                    reply({"ok": False, "code": "bad_audio"})
                    continue
                audio = np.frombuffer(raw, dtype="<f4").astype(np.float32)
                reply({"ok": True, **run(audio, clean, language, bool(req.get("timestamps")))})
            else:
                reply({"ok": False, "code": "bad_request"})
        except Exception:
            reply({"ok": False, "code": "transcribe_failed"})


if __name__ == "__main__":
    main()
