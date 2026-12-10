#!/usr/bin/env python3
"""Bailian audio-model availability probe (song / music / audiogen / TTS).

Why this exists
---------------
``bailian_audio_check.py`` proves the ONE model the gateway already integrates
(``qwen-audio-3.0-tts-plus``).  This script answers a different question: which
of the *other* Bailian audio products can this account actually call, so the
Audio Generator node's editor fields can be designed against reality rather
than against the documentation.

It probes up to five targets, each a distinct product line with its own request
shape:

=====  =========================  ============================================  ========
name   model                      what it makes                                 kind
=====  =========================  ============================================  ========
song   ``fun-music-v1``           a sung track WITH human vocals (lyrics auto-   music
                                  written from a prompt, or your own lyrics)
music  ``fun-music-v1``           instrumental / background music                music
                                  (``is_instrumental=true``)
mprev  ``fun-music-preview``      the preview-tier music model                   music
audio  ``qwen-audio-3.1-tts-next`` unified Audiogen: speech + sound effects +    speech
       gen                        ambience in ONE pass (multi-speaker, podcast,
                                  film soundscape)
tts3   ``qwen-audio-3.0-tts-plus`` the currently integrated TTS baseline — used  speech
                                  here as a CONTROL, so a red board is never
                                  mistaken for a dead key
=====  =========================  ============================================  ========

Endpoints
---------
Fun-Music and Audiogen are served by the workspace-scoped MaaS host, NOT the
plain ``dashscope.aliyuncs.com`` host::

    POST https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com
             /api/v1/services/audio/music/generation          (song / music / mprev)
             /api/v1/services/audio/tts/SpeechSynthesizer     (audiogen / tts3)

``BAILIAN_BASE_URL`` in ``server/.env`` already carries the workspace subdomain
for this deployment, so nothing extra is needed.  Pass ``--workspace`` only if
your base URL is a bare DashScope host.  Fun-Music is invite-only (邀测) and
Beijing-only, so a 403 ``AccessDenied`` there is an account entitlement answer,
not a bug.

Verdicts
--------
===========  =================================================================
AVAILABLE    200 + an audio URL/bytes — the model works for this key
REACHABLE    the model exists and is authorized, but our parameters were
             rejected (400 CLIENT_ERROR/InvalidParameter) or it was throttled
             (429).  Still a GREEN answer for "is this model on the platform"
DENIED       403 AccessDenied — no entitlement (typical for invite-only beta)
NOT_FOUND    404 / "Model not exist." — wrong region, or not enabled
BAD_KEY      401 InvalidApiKey
ERROR        anything else (5xx, network, unexpected envelope)
===========  =================================================================

Credentials are read from ``server/.env`` (one directory above this script);
environment variables win over the file so a candidate key can be tested inline.
Standard library only — no pip installs required.

Usage::

    # probe every target and save whatever succeeds
    python3 bailian_audio_probe.py

    # just the music line (cheapest way to settle the invite-only question)
    python3 bailian_audio_probe.py --only song,music

    # print the exact request bodies without spending a call
    python3 bailian_audio_probe.py --dry-run

    # probe the unified Audiogen model with your own scene prompt
    python3 bailian_audio_probe.py --only audiogen \
        --audiogen-prompt "[环境音] 雨夜街道。[人声] 女声低语：他走了。"

    # availability only: classify the response, do not download the audio
    python3 bailian_audio_probe.py --no-save

Exit codes: 0 = every probed target AVAILABLE/REACHABLE, 1 = at least one
DENIED/NOT_FOUND/BAD_KEY/ERROR, 2 = no API key or bad usage.
"""

import argparse
import base64
import json
import os
import sys
import time
import urllib.error
import urllib.request

# ── endpoint paths ───────────────────────────────────────────────────────────
MUSIC_PATH = "/api/v1/services/audio/music/generation"
TTS_PATH = "/api/v1/services/audio/tts/SpeechSynthesizer"

FUN_MUSIC = "fun-music-v1"
FUN_MUSIC_PREVIEW = "fun-music-preview"
AUDIOGEN = "qwen-audio-3.1-tts-next"
TTS3 = "qwen-audio-3.0-tts-plus"
# Voice ids are model-specific; this is the official sheet voice for TTS3.
TTS3_VOICE = "qwen-audio-3.0-tts-plus-longcanzhuyue"

# .env lives in the parent directory (server/), one level above this script.
ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
DEFAULT_BASE = "https://dashscope.aliyuncs.com"
MAAS_SUFFIX = ".maas.aliyuncs.com"

DOCS = {
    "music": "https://help.aliyun.com/zh/model-studio/fun-music-api",
    "audiogen": "https://help.aliyun.com/zh/model-studio/audio-generation-api",
}

# ── sample inputs (a coherent little film cue, so outputs are comparable) ────
SAMPLE_SONG_PROMPT = (
    "夏日黄昏的城市民谣，木吉他与口琴伴奏，女声清亮温柔，"
    "节奏轻快，主题关于离别与重逢，适合电影片尾曲"
)
SAMPLE_LYRICS = (
    "[verse]\n夜色渐深，灯火次第亮起，\n风吹过空旷的街道。\n"
    "[chorus]\n如果再见是在明天，\n请把这首歌留给海边。"
)
SAMPLE_MUSIC_PROMPT = (
    "电影感弦乐铺底，缓慢推进，略带忧伤的钢琴主题，"
    "无明显鼓点，适合作为纪录片旁白背景音乐"
)
SAMPLE_AUDIOGEN_PROMPT = (
    "[环境音] 深夜的海边，海浪反复拍打礁石，远处有零星虫鸣。"
    "[人声] 一位中年男性用低沉的嗓音旁白：“夜色渐深，城市的灯火次第亮起。”"
    "[音效] 结尾一声轻微的木门吱呀声。"
)
SAMPLE_TTS3_STORY = "夜色渐深，城市的灯火次第亮起。风吹过空旷的街道，带来远方海浪的低语。"
SAMPLE_TTS3_STYLE = "温柔、舒缓的女声，语气亲切，像深夜电台主播在轻声讲述一个故事。"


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


def post_json(url: str, api_key: str, payload: dict, timeout: int = 300):
    """POST a JSON body; return (http_status, parsed_body).

    ``http_status`` is None when the request never reached the server (DNS,
    TLS, timeout), which the caller classifies as ERROR rather than as a
    statement about the model.
    """
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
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


def download(url: str, dest: str, timeout: int = 300) -> int:
    """Fetch a binary URL to ``dest``; return bytes written."""
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        blob = resp.read()
    os.makedirs(os.path.dirname(os.path.abspath(dest)), exist_ok=True)
    with open(dest, "wb") as fh:
        fh.write(blob)
    return len(blob)


def read_error(body) -> tuple:
    """Return (code, message) from either envelope shape Bailian uses.

    Newer MaaS endpoints put ``code``/``message`` at the TOP level; the classic
    DashScope envelope nests them under ``error``.  Probe both so a verdict is
    never decided by which dialect answered.
    """
    if not isinstance(body, dict):
        return "", str(body)
    err = body.get("error")
    if isinstance(err, dict):
        return str(err.get("code", "")), str(err.get("message", ""))
    code = str(body.get("code", ""))
    msg = str(body.get("message", ""))
    if not msg and "raw" in body:
        msg = str(body["raw"])
    if not msg and "error" in body:
        msg = str(body["error"])
    return code, msg


def read_audio(body) -> tuple:
    """Return (url, base64_data) from a success envelope, tolerating variants."""
    if not isinstance(body, dict):
        return "", ""
    output = body.get("output") or {}
    audio = output.get("audio") or {}
    url = audio.get("url", "") if isinstance(audio, dict) else ""
    data = audio.get("data", "") if isinstance(audio, dict) else ""
    if not url and not data:
        # Some async-style envelopes answer with a results list instead.
        results = output.get("results") or []
        if results and isinstance(results[0], dict):
            url = results[0].get("url", "")
    return url, data


def classify(status, body) -> tuple:
    """Map an HTTP response onto a verdict + short human reason."""
    code, msg = read_error(body)
    url, data = read_audio(body)
    if status == 200 and (url or data):
        return "AVAILABLE", "audio returned"
    if status == 200:
        return "ERROR", f"200 but no audio in envelope: {json.dumps(body, ensure_ascii=False)[:160]}"
    if status == 401 or code == "InvalidApiKey":
        return "BAD_KEY", msg or code
    if status == 403 or code == "AccessDenied":
        return "DENIED", msg or code
    if status == 404 or "not exist" in msg.lower() or "model not found" in msg.lower():
        return "NOT_FOUND", msg or code or "404"
    if status == 429 or "Throttling" in code:
        # Throttled == the model exists and we are allowed to call it.
        return "REACHABLE", f"throttled (429) — model is callable: {msg[:120]}"
    if status == 400 or code in ("InvalidParameter", "CLIENT_ERROR", "DataInspectionFailed"):
        # Parameters rejected AFTER routing == the model is real and authorized.
        return "REACHABLE", f"parameter/content rejection ({code or 400}) — model exists: {msg[:160]}"
    return "ERROR", f"HTTP {status} {code}: {msg[:200]}"


# ── request bodies (each product line has its own dialect) ───────────────────

def payload_song(args) -> dict:
    inp: dict = {"gender": args.gender, "is_instrumental": False, "format": args.format}
    # Docs: when BOTH prompt and lyrics are sent, only lyrics takes effect.
    if args.lyrics:
        inp["lyrics"] = args.lyrics
    else:
        inp["prompt"] = args.song_prompt
    if args.watermark:
        inp["enable_aigc_watermark"] = True
    return {"model": args.music_model, "input": inp}


def payload_music(args) -> dict:
    # is_instrumental=true makes lyrics/gender meaningless — omit them so a
    # rejection can only be about entitlement or the prompt itself.
    inp: dict = {
        "prompt": args.music_prompt,
        "is_instrumental": True,
        "format": args.format,
    }
    if args.watermark:
        inp["enable_aigc_watermark"] = True
    return {"model": args.music_model, "input": inp}


def payload_mprev(args) -> dict:
    # fun-music-preview REQUIRES prompt and does not support `gender`.
    inp: dict = {"prompt": args.music_prompt, "format": args.format}
    if args.instrumental_preview:
        inp["is_instrumental"] = True
    return {"model": FUN_MUSIC_PREVIEW, "input": inp}


def payload_audiogen(args) -> dict:
    # Audiogen takes `text_prompt` and explicitly does NOT accept a `voice`
    # field (sending one is a documented 400).  Scene markers inside the prompt
    # ([环境音]/[人声]/[音效]) are how the unified model is steered.
    inp: dict = {
        "text_prompt": args.audiogen_prompt,
        "format": args.audiogen_format,
        "sample_rate": args.audiogen_sample_rate,
        "channels": args.channels,
    }
    if args.rate is not None:
        inp["rate"] = args.rate
    if args.seed is not None:
        inp["seed"] = args.seed
    if args.watermark:
        inp["enable_aigc_tag"] = True
    return {"model": args.audiogen_model, "input": inp}


def payload_tts3(args) -> dict:
    """The SpeechSynthesizer ``text``+``voice`` dialect.

    Doubles as the control (the model the gateway integrates today) and as the
    sweep vehicle for any other speech model: ``voice`` ids are model-specific,
    so sending this model's voice to a DIFFERENT model answers 400 "Request
    voice is invalid!" — which still proves the model EXISTS and is in scope,
    whereas an out-of-scope id answers 404 "Model not exist.".
    """
    inp: dict = {
        "text": args.tts3_story,
        "voice": args.tts3_voice,
        "format": args.format,
        "sample_rate": args.tts3_sample_rate,
    }
    if args.tts3_style:
        inp["instruction"] = args.tts3_style
    for extra in ("volume", "rate", "pitch", "seed"):
        value = getattr(args, extra, None)
        if value is not None:
            inp[extra] = value
    if args.language_hint:
        inp["language_hints"] = [args.language_hint]
    return {"model": args.tts3_model, "input": inp}


# name → (label, path, builder, docs key)
TARGETS = {
    "song": (f"{FUN_MUSIC} — song WITH vocals", MUSIC_PATH, payload_song, "music"),
    "music": (f"{FUN_MUSIC} — instrumental / BGM", MUSIC_PATH, payload_music, "music"),
    "mprev": (f"{FUN_MUSIC_PREVIEW} — preview-tier music", MUSIC_PATH, payload_mprev, "music"),
    "audiogen": (f"{AUDIOGEN} — unified Audiogen", TTS_PATH, payload_audiogen, "audiogen"),
    "tts3": ("SpeechSynthesizer text+voice dialect (control / model sweep)", TTS_PATH, payload_tts3, None),
}


def resolve_base(args, file_env: dict) -> str:
    """Build the API host: --base > --workspace > env > .env > DashScope default."""
    if args.base:
        return args.base.rstrip("/")
    if args.workspace:
        return f"https://{args.workspace}.{args.region}{MAAS_SUFFIX}"
    base = os.environ.get("BAILIAN_BASE_URL") or file_env.get("BAILIAN_BASE_URL", DEFAULT_BASE)
    return base.rstrip("/")


def select_targets(args) -> list:
    """Resolve --only/--skip into an ordered target-name list; [] on bad usage."""
    names = list(TARGETS.keys())
    if args.only:
        wanted = [n.strip() for n in args.only.split(",") if n.strip()]
        bad = [n for n in wanted if n not in TARGETS]
        if bad:
            print(f"ERROR: unknown target(s) {', '.join(bad)}. Choose from: {', '.join(names)}")
            return []
        names = [n for n in names if n in wanted]
    if args.skip:
        dropped = {n.strip() for n in args.skip.split(",") if n.strip()}
        names = [n for n in names if n not in dropped]
    return names


def parse_args(argv) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Probe which Bailian audio models (song / instrumental music / "
                    "unified Audiogen / TTS) this API key can actually call.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="targets: " + ", ".join(TARGETS.keys()) + "   (--dry-run prints bodies)",
    )
    p.add_argument("--only", default=None, help="comma-separated targets to probe")
    p.add_argument("--skip", default=None, help="comma-separated targets to skip")
    p.add_argument("--dry-run", action="store_true", help="print request bodies, make no calls")

    conn = p.add_argument_group("connection")
    conn.add_argument("--base", default=None, help="override the API base URL")
    conn.add_argument("--workspace", default=None,
                      help="MaaS workspace id (builds https://{id}.{region}.maas.aliyuncs.com)")
    conn.add_argument("--region", default="cn-beijing", help="MaaS region (default cn-beijing)")
    conn.add_argument("--timeout", type=int, default=300, help="per-call seconds (default 300)")

    shared = p.add_argument_group("shared audio options")
    shared.add_argument("--format", default="mp3", choices=["mp3", "wav"],
                        help="music/tts3 output encoding (default mp3)")
    shared.add_argument("--watermark", action="store_true",
                        help="enable the AIGC watermark flag (adds a tail marker)")

    mus = p.add_argument_group("song / music (Fun-Music)")
    mus.add_argument("--music-model", default=FUN_MUSIC, help=f"default {FUN_MUSIC}")
    mus.add_argument("--song-prompt", default=SAMPLE_SONG_PROMPT, help="song style prompt")
    mus.add_argument("--lyrics", default=None,
                     help="explicit lyrics for the song target (overrides --song-prompt)")
    mus.add_argument("--music-prompt", default=SAMPLE_MUSIC_PROMPT, help="instrumental style prompt")
    mus.add_argument("--gender", default="female", choices=["female", "male"],
                     help="vocal gender for the song target (default female)")
    mus.add_argument("--instrumental-preview", action="store_true",
                     help="also request instrumental from fun-music-preview")

    ag = p.add_argument_group("audiogen (qwen-audio-3.1-tts-next)")
    ag.add_argument("--audiogen-model", default=AUDIOGEN, help=f"default {AUDIOGEN}")
    ag.add_argument("--audiogen-prompt", default=SAMPLE_AUDIOGEN_PROMPT,
                    help="scene prompt; steer with [环境音]/[人声]/[音效] markers")
    ag.add_argument("--audiogen-format", default="mp3", choices=["mp3", "wav", "pcm"],
                    help="audiogen output (default mp3; Opus unsupported)")
    ag.add_argument("--audiogen-sample-rate", type=int, default=48000,
                    choices=[8000, 16000, 24000, 44100, 48000], help="default 48000")
    ag.add_argument("--channels", type=int, default=2, choices=[1, 2], help="default 2")
    ag.add_argument("--rate", type=float, default=None, help="speech rate 0.5-2.0 (optional)")
    ag.add_argument("--seed", type=int, default=None, help="request seed (optional)")

    t3 = p.add_argument_group("tts3 control (SpeechSynthesizer text+voice dialect)")
    t3.add_argument("--tts3-model", default=TTS3, help=f"speech model id (default {TTS3})")
    t3.add_argument("--tts3-story", default=SAMPLE_TTS3_STORY, help="text to speak")
    t3.add_argument("--tts3-style", default=SAMPLE_TTS3_STYLE, help="style instruction")
    t3.add_argument("--tts3-voice", default=TTS3_VOICE, help=f"default {TTS3_VOICE}")
    t3.add_argument("--tts3-sample-rate", type=int, default=24000, help="default 24000")
    t3.add_argument("--language-hint", default=None,
                    help="language_hints[0]: zh/en/ja/ko/fr/de/ru/es/it/pt/th/id/vi/ms/fil/ar")
    t3.add_argument("--volume", type=int, default=None, help="volume 0-100 (optional)")
    t3.add_argument("--pitch", type=float, default=None, help="pitch 0.5-2.0 (optional)")

    out = p.add_argument_group("output")
    out.add_argument("--outdir", default=None, help="directory for saved audio (default cwd)")
    out.add_argument("--no-save", action="store_true",
                     help="classify availability only; do not download the audio")
    return p.parse_args(argv)


def probe_one(name: str, args, base: str, api_key: str) -> tuple:
    """Probe a single target; return (verdict, reason, saved_path_or_empty)."""
    label, path, builder, doc_key = TARGETS[name]
    url = f"{base}{path}"
    payload = builder(args)
    model_id = payload.get("model", "")

    print(f"\n=== {name}: {label}")
    print(f"    model {model_id}")
    print(f"    POST {url}")
    if args.dry_run:
        print("    body " + json.dumps(payload, ensure_ascii=False))
        return "SKIPPED", "dry-run", ""

    started = time.time()
    status, body = post_json(url, api_key, payload, timeout=args.timeout)
    elapsed = int(time.time() - started)
    verdict, reason = classify(status, body)
    rid = body.get("request_id", "") if isinstance(body, dict) else ""
    print(f"    -> HTTP {status} in {elapsed}s  verdict={verdict}"
          + (f"  request_id={str(rid)[:16]}…" if rid else ""))
    print(f"    {reason}")

    usage = body.get("usage") if isinstance(body, dict) else None
    if isinstance(usage, dict) and usage:
        print(f"    usage: {json.dumps(usage, ensure_ascii=False)}")
    if isinstance(body, dict):
        extra = (body.get("output") or {}).get("extra_info") or {}
        gen_lyrics = extra.get("lyrics", "")
        if gen_lyrics:
            head = gen_lyrics.replace("\n", " / ")[:160]
            print(f"    model wrote lyrics: {head}…")

    if verdict not in ("AVAILABLE",):
        if doc_key and verdict in ("DENIED", "NOT_FOUND"):
            print(f"    docs: {DOCS[doc_key]}")
        return verdict, reason, ""

    if args.no_save:
        return verdict, reason, ""

    audio_url, audio_b64 = read_audio(body)
    ext = args.audiogen_format if name == "audiogen" else args.format
    outdir = args.outdir or os.getcwd()
    out_path = os.path.join(outdir, f"{name}_{int(time.time())}.{ext}")
    try:
        if audio_url:
            print(f"    downloading {audio_url[:70]}…")
            nbytes = download(audio_url, out_path)
        else:
            blob = base64.b64decode(audio_b64)
            os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
            with open(out_path, "wb") as fh:
                fh.write(blob)
            nbytes = len(blob)
        print(f"    saved {nbytes} bytes -> {out_path}")
    except Exception as err:
        # The model answered successfully; only persistence failed.  Report it as
        # AVAILABLE with a save warning so availability is not understated.
        print(f"    WARN: audio returned but saving failed: {err}")
        return verdict, reason, ""
    return verdict, reason, out_path


def main(argv=None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])

    names = select_targets(args)
    if not names:
        return 2

    file_env = load_env(ENV_PATH)
    api_key = os.environ.get("BAILIAN_API_KEY") or file_env.get("BAILIAN_API_KEY", "")
    base = resolve_base(args, file_env)

    print(f"env file : {ENV_PATH} ({'found' if os.path.exists(ENV_PATH) else 'missing'})")
    print(f"base url : {base}")
    if MAAS_SUFFIX not in base:
        print("WARN: base is not a *.maas.aliyuncs.com host. Fun-Music and the")
        print("      Audiogen model are served ONLY by the workspace-scoped MaaS")
        print("      endpoint, so expect NOT_FOUND from those targets. Re-run with")
        print("      --workspace <id> (or set BAILIAN_BASE_URL) to probe them.")
    if not api_key:
        print("api key  : NOT FOUND — set BAILIAN_API_KEY in .env or the environment")
        return 2
    shown = api_key[:6] + "…" + api_key[-4:] if len(api_key) > 12 else "<too short>"
    print(f"api key  : {shown} (length {len(api_key)})")
    print(f"targets  : {', '.join(names)}")
    print(f"save     : {'no' if (args.no_save or args.dry_run) else 'yes'}"
          + (f" -> {args.outdir}" if args.outdir else ""))
    print("-" * 72)

    results = []
    for name in names:
        verdict, reason, path = probe_one(name, args, base, api_key)
        results.append((name, verdict, reason, path))
        # A dead key makes every remaining target meaningless — stop early.
        if verdict == "BAD_KEY":
            print("\nERROR: the API key was rejected; skipping the remaining targets.")
            break

    print("\n" + "=" * 72)
    print("SUMMARY")
    print("=" * 72)
    for name, verdict, reason, _ in results:
        print(f"  {name:<9} {verdict:<10} {reason[:64]}")

    ok = {"AVAILABLE", "REACHABLE", "SKIPPED"}
    green = [n for n, v, _, _ in results if v in ok]
    red = [(n, v) for n, v, _, _ in results if v not in ok]
    saved = [(n, p) for n, _, _, p in results if p]
    print("-" * 72)
    print(f"callable : {', '.join(green) if green else 'none'}")
    print(f"blocked  : " + (", ".join(f"{n} ({v})" for n, v in red) if red else "none"))
    if saved:
        print(f"saved    : " + ", ".join(f"{n} -> {p}" for n, p in saved))
    if args.dry_run:
        print("note: --dry-run made no network calls; verdicts are placeholders.")
        return 0
    return 0 if not red else 1


if __name__ == "__main__":
    sys.exit(main())
