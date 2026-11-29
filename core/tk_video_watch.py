"""Fixed, bounded JSON bridge to the existing Gemini watcher for TK passages.

Only a public video URL and optional question cross this boundary. No vault
paths, arbitrary commands, or agent credentials are accepted or returned.
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import video_watch


def main():
    try:
        raw = sys.stdin.read(8193)
        if len(raw) > 8192:
            raise ValueError('request too large')
        req = json.loads(raw)
        url = req.get('url', '')
        question = req.get('question', '')
        if not isinstance(url, str) or not video_watch.is_youtube_url(url):
            raise ValueError('a public YouTube URL is required')
        if not isinstance(question, str) or len(question) > 1500:
            raise ValueError('question too long')
        r = video_watch.watch(url, question=question or None, timeout=50)
        # Provider errors may echo request details. Keep failure output generic.
        print(json.dumps({'ok': r.ok, 'url': video_watch.canonical_url(url),
                          'text': r.text[:16000] if r.ok else '', 'model': r.model,
                          'error': '' if r.ok else 'Gemini could not read this video (check availability, credentials or quota).'}))
    except Exception:
        print(json.dumps({'ok': False, 'error': 'The video helper could not complete this request.'}))


if __name__ == '__main__':
    main()
