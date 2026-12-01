#!/usr/bin/env python3
"""Bailian API-key entitlement check (hand this script to IT staff).

Sends a minimal chat-completion prompt to the ``qwen3.8-max`` and ``glm-5.2``
models on the Alibaba Bailian platform using the credentials found in the
``.env`` file next to this script, and prints a per-model verdict.

Why this exists: the DSH-Movie Text Generator node fails at run time with
``403 AccessDenied.Unpurchased`` even though the model *listing* endpoint
returns 200 (which is what the Supply page's "Connected/Ready" badges
measure).  Listing success does NOT imply inference entitlement, so this
script probes both separately and reports exactly which layer denies the
key.  IT staff can swap ``BAILIAN_API_KEY`` (and optionally
``BAILIAN_BASE_URL``) in ``.env`` — or export them in the environment — and
re-run to validate a replacement key before putting it into production.

Usage:
    python3 bailian_key_check.py            # reads server/.env
    BAILIAN_API_KEY=sk-xxx python3 bailian_key_check.py   # test a candidate

Exit codes: 0 = both models answered, 1 = entitlement/other failure,
2 = no API key found.  Standard library only — no pip installs needed.
"""

import json
import os
import sys
import urllib.error
import urllib.request

MODELS = ("qwen3.8-max", "glm-5.2")
PROMPT = "Reply with exactly one word: OK"
# .env lives in the parent directory (server/), one level above this script.
ENV_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
DEFAULT_BASE = "https://dashscope.aliyuncs.com"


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


def request(url: str, api_key: str, payload: dict | None, timeout: int = 60):
    """GET (payload=None) or POST JSON; returns (http_status, parsed_body)."""
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        method="POST" if payload is not None else "GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as err:
        raw = err.read().decode(errors="replace")
        try:
            return err.code, json.loads(raw)
        except ValueError:
            return err.code, {"raw": raw[:300]}
    except Exception as err:  # DNS / TLS / timeout
        return None, {"error": str(err)}


def main() -> int:
    file_env = load_env(ENV_PATH)
    # Environment wins over .env so IT can test a candidate key inline.
    api_key = os.environ.get("BAILIAN_API_KEY") or file_env.get("BAILIAN_API_KEY", "")
    base = (os.environ.get("BAILIAN_BASE_URL") or file_env.get("BAILIAN_BASE_URL", DEFAULT_BASE)).rstrip("/")

    print(f"env file : {ENV_PATH} ({'found' if os.path.exists(ENV_PATH) else 'missing'})")
    print(f"base url : {base}")
    if not api_key:
        print("api key  : NOT FOUND — set BAILIAN_API_KEY in .env or the environment")
        return 2
    shown = api_key[:6] + "…" + api_key[-4:] if len(api_key) > 12 else "<too short>"
    print(f"api key  : {api_key} (length {len(api_key)})")
    print("-" * 72)

    status, _ = request(f"{base}/compatible-mode/v1/models", api_key, None, timeout=30)
    print(f"[listing ] GET  /models            -> {status} "
          f"({'ok' if status == 200 else 'denied/unreachable'})")

    ok = 0
    for model in MODELS:
        status, body = request(
            f"{base}/compatible-mode/v1/chat/completions",
            api_key,
            {"model": model, "messages": [{"role": "user", "content": PROMPT}], "max_tokens": 8},
        )
        if status == 200:
            reply = (body.get("choices") or [{}])[0].get("message", {}).get("content", "")
            print(f"[inference] POST chat/{model:<12} -> 200 ok, reply: {reply!r}")
            ok += 1
        else:
            err = body.get("error", body) if isinstance(body, dict) else body
            code = err.get("code", "") if isinstance(err, dict) else ""
            msg = (err.get("message", "") if isinstance(err, dict) else str(err))[:110]
            print(f"[inference] POST chat/{model:<12} -> {status} {code} {msg}")
    print("-" * 72)
    if ok == len(MODELS):
        print("VERDICT: key has inference entitlement for all tested models — good to use.")
        return 0
    print("VERDICT: key lacks inference entitlement (listing may still succeed). "
          "Provide IT with this output and request a key/subscription with "
          "chat-completion rights for the models above.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
