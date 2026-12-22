// The Metal twin of ../cohere_worker.py: same requests in, same replies out, one JSON object per line.
//
//   batch: {"wav": "/path/16k-mono.wav", "mode": "clean"|"verbatim", "language": "en"|null}
//   live : {"pcm": "<base64 float32 little-endian, 16 kHz mono>", "mode": ..., "language": ..., "timestamps": bool}
//   out  : {"ok": true, "text": "...", "words": [{"text","start","end"}, ...]}  (words: live + timestamps only,
//          seconds from the start of that audio)   or   {"ok": false, "code": "bad_request"|"bad_audio"|"transcribe_failed"}
//
// Prints {"ready": true} once the model is loaded and the GPU kernels are compiled. No state between requests,
// no network, and neither audio nor transcripts nor exception text are ever logged or sent back as an error.
// Model folder: `--model <folder>` or BOTFERENCE_COHERE_METAL_MODEL.
import CohereMetal
import Foundation

let sampleRate = 16_000
let maxPcmSeconds = 60

// The protocol owns the real stdout; anything a library prints goes to stderr.
let protocolOut = FileHandle(fileDescriptor: dup(1), closeOnDealloc: false)
dup2(2, 1)
signal(SIGPIPE, SIG_IGN)

func reply(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]) else { return }
    protocolOut.write(data + Data([0x0A]))
}
func fail(_ code: String) { reply(["ok": false, "code": code]) }

func modelFolder() -> String? {
    let args = CommandLine.arguments
    if let i = args.firstIndex(of: "--model"), i + 1 < args.count { return args[i + 1] }
    if let env = ProcessInfo.processInfo.environment["BOTFERENCE_COHERE_METAL_MODEL"], !env.isEmpty { return env }
    return nil
}

guard let folder = modelFolder() else {
    FileHandle.standardError.write(Data("cohere-metal-worker: pass --model <folder> or set BOTFERENCE_COHERE_METAL_MODEL\n".utf8))
    exit(2)
}
let engine: Engine
do {
    engine = try Engine(folder: URL(fileURLWithPath: folder))
    try engine.keepWarm()   // compiles the kernels now, so the first real request is not the slow one
} catch {
    FileHandle.standardError.write(Data("cohere-metal-worker: could not load the model\n".utf8))
    exit(1)
}
reply(["ready": true])

while let raw = readLine(strippingNewline: true) {
    let text = raw.trimmingCharacters(in: .whitespaces)
    if text.isEmpty { continue }
    do {
        guard let data = text.data(using: .utf8),
              let req = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { fail("transcribe_failed"); continue }
        guard let modeName = req["mode"] as? String, let mode = Engine.Mode(rawValue: modeName) else { fail("bad_request"); continue }
        var language = "en"
        if let l = req["language"] as? String, !l.isEmpty { language = l }
        if let wav = req["wav"] as? String {
            let audio = try AudioLoader.load16kMono(path: wav)
            let out = try engine.transcribe(audio, mode: mode, language: language)
            reply(["ok": true, "text": out.text])
        } else if let b64 = req["pcm"] as? String {
            guard let raw = Data(base64Encoded: b64) else { fail("transcribe_failed"); continue }   // Python: validate=True raises
            if raw.isEmpty || raw.count % 4 != 0 || raw.count > maxPcmSeconds * sampleRate * 4 { fail("bad_audio"); continue }
            var audio = [Float](repeating: 0, count: raw.count / 4)
            raw.withUnsafeBytes { src in
                for i in 0..<audio.count {
                    audio[i] = Float(bitPattern: UInt32(littleEndian: src.loadUnaligned(fromByteOffset: i * 4, as: UInt32.self)))
                }
            }
            let wantWords = (req["timestamps"] as? Bool) ?? ((req["timestamps"] as? NSNumber)?.boolValue ?? false)
            let out = try engine.transcribe(audio, mode: mode, language: language, timestamps: wantWords)
            var body: [String: Any] = ["ok": true, "text": out.text]
            if wantWords { body["words"] = out.words.map { ["text": $0.text, "start": $0.start, "end": $0.end] as [String: Any] } }
            reply(body)
        } else {
            fail("bad_request")
        }
    } catch {
        fail("transcribe_failed")
    }
}
