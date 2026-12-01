#!/usr/bin/env python3
"""Bailian TTS audio-generation check (``qwen-audio-3.0-tts-plus``).

Workflow
--------
Two text inputs drive one speech-synthesis call:

1. ``story``  — the raw text to be spoken (the literary script / narration).
2. ``style``  — a prompt describing the desired *sound style* (emotion,
   character, pacing, dialect…).  This maps onto the model's free-style
   ``instruction`` field, which ``qwen-audio-3.0-tts-plus`` follows to
   colour the delivery.

The script POSTs both to the Alibaba Bailian non-realtime speech-synthesis
HTTP API and downloads the resulting MP3 to local disk.

Endpoint (Beijing region)::

    POST {BASE}/api/v1/services/audio/tts/SpeechSynthesizer

Credentials are read from ``server/.env`` (one directory above this script);
environment variables win over the file so a candidate key can be tested
inline.  Standard library only — no pip installs required.

Usage::

    # smoke test with built-in sample story + style
    python3 bailian_audio_check.py

    # supply your own text
    python3 bailian_audio_check.py \
        --story "夜色渐深，城市的灯火次第亮起。" \
        --style "温柔、舒缓的女声，像深夜电台主播" \
        --out narration.mp3

    # read the story from a file
    python3 bailian_audio_check.py --story-file script.txt --style "激昂的男声解说"

Exit codes: 0 = MP3 written, 1 = synthesis/download failure, 2 = no API key.
"""

import argparse
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

# The non-realtime HTTP SpeechSynthesizer endpoint only accepts the batch
# `-tts-` family.  `*-realtime-*` ids are streaming/WebSocket conversational
# models and are rejected here (400 InvalidParameter) — use --model to try
# other `-tts-` ids; a realtime id is refused up-front with a clear message.
MODEL = "qwen-audio-3.0-tts-plus"
# Default system voice for this model (from Alibaba's official voice sheet).
# Voices are model-specific — a voice from another model returns
# InvalidParameter.  Override with --voice or BAILIAN_TTS_VOICE.
DEFAULT_VOICE = "qwen-audio-3.0-tts-plus-longcanzhuyue"
TTS_PATH = "/api/v1/services/audio/tts/SpeechSynthesizer"
VOICE_LIST_DOC = "https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list"

# .env lives in the parent directory (server/), one level above this script.
ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
DEFAULT_BASE = "https://dashscope.aliyuncs.com"

SAMPLE_STORY = "夜色渐深，城市的灯火次第亮起。风吹过空旷的街道，带来远方海浪的低语。"
SAMPLE_STYLE = "温柔、舒缓的女声，语气亲切，像深夜电台主播在轻声讲述一个故事。"


def load_env(path: str) -> dict:
    """Minimal KEY=VALUE parser for .env (no third-party dependency)."""
    env: dict = {}
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip()
    except FileNotFoundError:
        pass
    return env


def post_json(url: str, api_key: str, payload: dict, timeout: int = 120):
    """POST a JSON body; return (http_status, parsed_body)."""
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as err:
        raw = err.read().decode(errors="replace")
        try:
            return err.code, json.loads(raw)
        except ValueError:
            return err.code, {"raw": raw[:500]}
    except Exception as err:  # DNS / TLS / timeout
        return None, {"error": str(err)}


def download(url: str, dest: str, timeout: int = 120) -> int:
    """Fetch a binary URL to ``dest``; return bytes written."""
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        blob = resp.read()
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    with open(dest, "wb") as fh:
        fh.write(blob)
    return len(blob)


def build_payload(args) -> dict:
    """Assemble the SpeechSynthesizer request body from the two text inputs."""
    inp = {
        "text": args.story,
        "voice": args.voice,
        "format": args.format,
        "sample_rate": args.sample_rate,
    }
    # The sound-style prompt drives the model's free-style instruction field.
    if args.style:
        inp["instruction"] = args.style
    return {"model": args.model, "input": inp}


def parse_args(argv) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Generate an MP3 from a story + sound-style prompt via "
                    "Bailian qwen-audio-3.0-tts-plus.",
    )
    p.add_argument("--story", default=None, help="raw text to synthesize (the story)")
    p.add_argument("--story-file", default=None, help="read the story text from this file")
    p.add_argument("--style", default=None, help="sound-style prompt (emotion/character/pacing)")
    p.add_argument("--voice", default=None, help=f"voice id (default {DEFAULT_VOICE})")
    p.add_argument("--model", default=MODEL, help=f"model id (default {MODEL})")
    p.add_argument("--format", default="mp3", choices=["mp3", "wav", "pcm", "opus"],
                   help="audio encoding (default mp3)")
    p.add_argument("--sample-rate", type=int, default=24000,
                   help="sample rate Hz: 8000/12000/16000/22050/24000/44100/48000 (default 24000)")
    p.add_argument("--out", default=None, help="output file path (default tts_<ts>.<fmt>)")
    return p.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])

    # Realtime ids are a different (streaming/WebSocket) product line; the
    # batch endpoint used below cannot serve them, so refuse early with an
    # actionable message instead of surfacing the cryptic upstream 400.
    if "realtime" in args.model.lower():
        print(f"ERROR: {args.model} is a REALTIME (streaming/WebSocket) conversational model.")
        print("       This script uses the non-realtime HTTP SpeechSynthesizer endpoint,")
        print("       which only accepts the batch `-tts-` family.")
        print("       Re-run with e.g. --model qwen-audio-3.0-tts-plus.")
        return 2

    # ── resolve the two text inputs ──────────────────────────────────────
    if args.story_file:
        try:
            with open(args.story_file, encoding="utf-8") as fh:
                args.story = fh.read().strip()
        except OSError as err:
            print(f"ERROR: cannot read --story-file: {err}")
            return 2
    if not args.story:
        args.story = SAMPLE_STORY
        print("note: no --story/--story-file given, using built-in sample story")
    if args.style is None:
        args.style = SAMPLE_STYLE
        print("note: no --style given, using built-in sample style prompt")

    # ── resolve credentials ──────────────────────────────────────────────
    file_env = load_env(ENV_PATH)
    api_key = os.environ.get("BAILIAN_API_KEY") or file_env.get("BAILIAN_API_KEY", "")
    base = (os.environ.get("BAILIAN_BASE_URL") or file_env.get("BAILIAN_BASE_URL", DEFAULT_BASE)).rstrip("/")
    if args.voice is None:
        args.voice = os.environ.get("BAILIAN_TTS_VOICE") or DEFAULT_VOICE

    print(f"env file : {ENV_PATH} ({'found' if os.path.exists(ENV_PATH) else 'missing'})")
    print(f"base url : {base}")
    if not api_key:
        print("api key  : NOT FOUND — set BAILIAN_API_KEY in .env or the environment")
        return 2
    shown = api_key[:6] + "…" + api_key[-4:] if len(api_key) > 12 else "<too short>"
    print(f"api key  : {shown} (length {len(api_key)})")
    print(f"model    : {args.model}")
    print(f"voice    : {args.voice}")
    print(f"story    : {len(args.story)} chars — {args.story[:60]}{'…' if len(args.story) > 60 else ''}")
    print(f"style    : {args.style[:60]}{'…' if len(args.style) > 60 else ''}")
    print("-" * 72)

    url = f"{base}{TTS_PATH}"
    payload = build_payload(args)
    status, body = post_json(url, api_key, payload)

    if status != 200 or not isinstance(body, dict) or "output" not in body:
        err = body.get("error", body) if isinstance(body, dict) else body
        code = err.get("code", "") if isinstance(err, dict) else ""
        msg = (err.get("message", "") if isinstance(err, dict) else str(err))
        print(f"[synth   ] POST {TTS_PATH} -> {status} {code}")
        print(f"           {str(msg)[:300]}")
        if isinstance(err, dict) and "voice" in str(msg).lower() or code == "InvalidParameter":
            print(f"hint: the voice must belong to {args.model}. See {VOICE_LIST_DOC}")
        return 1

    output = body.get("output", {})
    audio = output.get("audio", {}) or {}
    audio_url = audio.get("url", "")
    audio_b64 = audio.get("data", "")
    usage = body.get("usage", {})
    print(f"[synth   ] POST {TTS_PATH} -> 200 ok "
          f"(request_id={body.get('request_id', '')[:16]}…, characters={usage.get('characters', '?')})")

    # ── resolve output path ──────────────────────────────────────────────
    ext = args.format
    out_path = args.out or os.path.join(os.getcwd(), f"tts_{int(time.time())}.{ext}")

    # ── persist the MP3 (prefer download-by-url, fall back to inline base64) ──
    try:
        if audio_url:
            print(f"[audio   ] downloading {audio_url[:70]}…")
            nbytes = download(audio_url, out_path)
        elif audio_b64:
            blob = base64.b64decode(audio_b64)
            os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
            with open(out_path, "wb") as fh:
                fh.write(blob)
            nbytes = len(blob)
        else:
            print("ERROR: response carried neither audio.url nor audio.data")
            print(json.dumps(body, ensure_ascii=False)[:400])
            return 1
    except Exception as err:
        print(f"ERROR: failed to save audio: {err}")
        return 1

    print("-" * 72)
    print(f"VERDICT: wrote {nbytes} bytes -> {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
