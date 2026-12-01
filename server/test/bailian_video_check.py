#!/usr/bin/env python3
"""Bailian video-generation check (``wan3.0-video``).

Workflow
--------
Two text inputs drive one text-to-video synthesis call:

1. ``story``  — the raw story / literary script to be dramatised.
2. ``style``  — a prompt describing the desired *cinematic style* (runtime,
   colour tone, narrative voice…).  The video API takes a SINGLE prompt, so
   the style is appended to the story as the directorial instruction.

The script POSTs both to the Alibaba Bailian DashScope async video-synthesis
API (create-task → poll-task → download) and saves the resulting clip as an
MP4 file.  Note the model renders ONE clip of ``--duration`` seconds per call;
a "≈3 minute film" in the style text is a directorial wish inside the prompt,
not something a single synthesis call can deliver.

Endpoints (Beijing region)::

    POST {BASE}/api/v1/services/aigc/video-generation/video-synthesis
         header ``X-DashScope-Async: enable``
         → ``{output: {task_id}}``
    GET  {BASE}/api/v1/tasks/{task_id}
         → ``{output: {task_status, video_url?}}``

Credentials are read from ``server/.env`` (one directory above this script);
environment variables win over the file so a candidate key can be tested
inline.  Standard library only — no pip installs required.

Usage::

    # smoke test with the built-in sample story + style
    python3 bailian_video_check.py

    # supply your own text
    python3 bailian_video_check.py \
        --story "夜色渐深，城市的灯火次第亮起。" \
        --style "色调怀旧，叙事方式略带黑色幽默" \
        --out clip.mp4

    # read the story from a file
    python3 bailian_video_check.py --story-file script.txt --style "手持纪实风格"

Exit codes: 0 = MP4 written, 1 = synthesis/poll/download failure, 2 = no API
key or bad usage.
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

# Text-to-video model id.  Override with --model to try another Wan variant
# (e.g. wan2.6-t2v); the async task protocol below is shared by all of them.
MODEL = "wan3.0-video"
CREATE_PATH = "/api/v1/services/aigc/video-generation/video-synthesis"
TASK_PATH = "/api/v1/tasks/{task_id}"

# .env lives in the parent directory (server/), one level above this script.
ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
DEFAULT_BASE = "https://dashscope.aliyuncs.com"

SAMPLE_STORY = (
    "也说一点往事八卦，92年初到海口第一天，激扬去接机迎我，东东当时在儋州，接到我吃完晚饭，"
    "激扬就说：东东有令，让我带你感受一下海南。于是便去了海口一个非常有名的中档夜总会叫玲珑夜总会，"
    "说中档是指装修一般，说有名是指生意非常火爆，而且不同于后来你大凡去了夜总会包厢，妈咪带来一批，"
    "你大手一挥：换一批！这个夜总会没啥包厢，或者有没有也知道，就是外场茶座，中间是舞厅，"
    "有点舞厅和夜总会的结合体。小姐们没人带，就是在夜总会大门口的外边马路上站立，问题是有几百人，"
    "从花丛中一过，个个眼睛里像伸出了钩子在抓你，虽然在大学里舞场没少出没，好像身经百战似的，"
    "可那都是咱自己主动出击呀，没这种被动被钩的，于是腿有点软，想想激扬应该是老司机吧，再一打量，"
    "激扬腿在抖，哎，没办法，两个生瓜蛋子凑一起了，哥哥，这是谁带谁一起飞呀"
)
SAMPLE_STYLE = "请帮忙改编成电影剧本，影片长度约3分钟，色调怀旧，叙事方式略带黑色幽默"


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


def request_json(url: str, api_key: str, payload: dict | None = None, timeout: int = 120):
    """POST (payload given) or GET a JSON envelope; return (http_status, parsed_body)."""
    headers = {"Authorization": f"Bearer {api_key}"}
    data = None
    method = "GET"
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
        # DashScope video synthesis is asynchronous: the create call only
        # accepts the task when this header is present.
        headers["X-DashScope-Async"] = "enable"
        method = "POST"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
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


def build_payload(args) -> dict:
    """Assemble the video-synthesis request body from the two text inputs."""
    # The video API has one prompt field: the story is the content and the
    # style prompt is appended as the directorial instruction block.
    prompt = f"{args.story}\n\n{args.style}" if args.style else args.story
    return {
        "model": args.model,
        "input": {"prompt": prompt},
        "parameters": {
            "size": args.size,
            "duration": args.duration,
            "prompt_extend": args.prompt_extend,
        },
    }


def parse_args(argv) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="Generate an MP4 clip from a story + cinematic-style prompt via "
                    "Bailian wan3.0-video (DashScope async video synthesis).",
    )
    p.add_argument("--story", default=None, help="raw story text to dramatise")
    p.add_argument("--story-file", default=None, help="read the story text from this file")
    p.add_argument("--style", default=None, help="cinematic-style prompt (runtime/tone/narration)")
    p.add_argument("--model", default=MODEL, help=f"video model id (default {MODEL})")
    p.add_argument("--size", default="1280*720",
                   help="frame size W*H (default 1280*720)")
    p.add_argument("--duration", type=int, default=10,
                   help="clip length in seconds per synthesis call (default 10)")
    p.add_argument("--no-prompt-extend", dest="prompt_extend", action="store_false",
                   help="disable the model's prompt rewriting (on by default)")
    p.add_argument("--poll", type=float, default=5.0, help="poll interval seconds (default 5)")
    p.add_argument("--timeout", type=float, default=900.0, help="overall wait seconds (default 900)")
    p.add_argument("--out", default=None, help="output file path (default video_<ts>.mp4)")
    return p.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])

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

    print(f"env file : {ENV_PATH} ({'found' if os.path.exists(ENV_PATH) else 'missing'})")
    print(f"base url : {base}")
    if not api_key:
        print("api key  : NOT FOUND — set BAILIAN_API_KEY in .env or the environment")
        return 2
    shown = api_key[:6] + "…" + api_key[-4:] if len(api_key) > 12 else "<too short>"
    print(f"api key  : {shown} (length {len(api_key)})")
    print(f"model    : {args.model}")
    print(f"size     : {args.size}  duration: {args.duration}s  prompt_extend: {args.prompt_extend}")
    print(f"story    : {len(args.story)} chars — {args.story[:60]}{'…' if len(args.story) > 60 else ''}")
    print(f"style    : {args.style[:60]}{'…' if len(args.style) > 60 else ''}")
    print("-" * 72)

    # ── create the async task ────────────────────────────────────────────
    payload = build_payload(args)
    status, body = request_json(f"{base}{CREATE_PATH}", api_key, payload)
    task_id = body.get("output", {}).get("task_id") if isinstance(body, dict) else None
    if status != 200 or not task_id:
        err = body.get("error", body) if isinstance(body, dict) else body
        code = err.get("code", "") if isinstance(err, dict) else ""
        msg = (err.get("message", "") if isinstance(err, dict) else str(err))
        print(f"[create  ] POST {CREATE_PATH} -> {status} {code}")
        print(f"           {str(msg)[:300]}")
        return 1
    print(f"[create  ] POST {CREATE_PATH} -> 200 ok (task_id={task_id})")

    # ── poll until the task settles ──────────────────────────────────────
    task_url = f"{base}{TASK_PATH.format(task_id=task_id)}"
    deadline = time.time() + args.timeout
    video_url = ""
    started = time.time()
    last_status = ""
    while time.time() < deadline:
        time.sleep(args.poll)
        status, body = request_json(task_url, api_key)
        if status != 200 or not isinstance(body, dict):
            print(f"[poll    ] GET task -> {status} {json.dumps(body, ensure_ascii=False)[:200]}")
            return 1
        output = body.get("output", {}) or {}
        task_status = output.get("task_status", "")
        if task_status != last_status:
            elapsed = int(time.time() - started)
            print(f"[poll    ] {elapsed:>4}s task_status={task_status}")
            last_status = task_status
        if task_status == "SUCCEEDED":
            # Newer Wan models return output.video_url; older ones a results list.
            video_url = output.get("video_url", "")
            if not video_url:
                results = output.get("results") or []
                video_url = (results[0] or {}).get("url", "") if results else ""
            break
        if task_status in ("FAILED", "UNKNOWN", "CANCELED"):
            msg = output.get("message", "") or body.get("message", "") or task_status
            code = output.get("code", "") or body.get("code", "")
            print(f"[poll    ] task {task_status}: {code} {str(msg)[:300]}")
            return 1
    if not video_url:
        elapsed = int(time.time() - started)
        print(f"ERROR: task did not succeed within {args.timeout:.0f}s "
              f"(last status {last_status or 'PENDING'}, {elapsed}s elapsed)")
        return 1

    print(f"[video   ] ready in {int(time.time() - started)}s — {video_url[:80]}…")

    # ── persist the MP4 ──────────────────────────────────────────────────
    out_path = args.out or os.path.join(os.getcwd(), f"video_{int(time.time())}.mp4")
    try:
        nbytes = download(video_url, out_path)
    except Exception as err:
        print(f"ERROR: failed to save video: {err}")
        return 1

    print("-" * 72)
    print(f"VERDICT: wrote {nbytes} bytes -> {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
