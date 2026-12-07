"""Local Cohere Transcribe 2 worker for Council's /transcribe ("engine":"cohere").

Loads the model once, then serves one request at a time over stdin/stdout,
one JSON object per line:

  in : {"wav": "/path/16k-mono.wav", "mode": "clean"|"verbatim", "language": "en"|null}
  out: {"ok": true, "text": "..."}  or  {"ok": false, "code": "..."}

It prints {"ready": true} once the model is loaded. Fully local: the broker
sets HF_HUB_OFFLINE=1. Audio and transcripts are never logged; error replies
carry a short code only, never the exception text (which may quote input).
"""
import json
import sys

# libraries may print; the protocol owns the real stdout
_out = sys.stdout
sys.stdout = sys.stderr


def reply(obj):
    _out.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _out.flush()


def main():
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    rid = "CohereLabs/cohere-transcribe-2.0"
    device = "mps" if torch.backends.mps.is_available() else "cpu"
    proc = AutoProcessor.from_pretrained(rid)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(
        rid, device_map=device, **({"dtype": torch.bfloat16} if device == "mps" else {}))

    def transcribe(path, clean, language):
        inp = proc.apply_transcription_request(
            path, language=language, transcript_mode="clean" if clean else "verbatim"
        ).to(model.device, dtype=model.dtype)
        with torch.inference_mode():
            out = model.generate(**inp)
        if device == "mps":
            torch.mps.synchronize()
        return proc.decode(out, skip_special_tokens=True,
                           audio_chunk_index=inp["audio_chunk_index"])[0]

    reply({"ready": True})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("mode") not in ("clean", "verbatim") or not isinstance(req.get("wav"), str):
                reply({"ok": False, "code": "bad_request"})
                continue
            text = transcribe(req["wav"], req["mode"] == "clean", req.get("language") or "en")
            reply({"ok": True, "text": str(text)})
        except Exception:
            reply({"ok": False, "code": "transcribe_failed"})


if __name__ == "__main__":
    main()
