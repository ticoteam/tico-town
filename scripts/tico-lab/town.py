#!/usr/bin/env python3
"""Small command-line MCP client for a Tico agent's simulated business."""

import json
import os
import sys
import time
import urllib.request
from pathlib import Path


def call(name, args):
    url = (Path(__file__).parent / "town-url").read_text().strip()
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/list" if name == "tools" else "tools/call",
        "params": {} if name == "tools" else {"name": name, "arguments": args},
    }
    request = urllib.request.Request(
        url,
        json.dumps(payload).encode(),
        {
            "Authorization": "Bearer " + os.environ["TOWN_MCP_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        reply = json.load(response)
    if "error" in reply:
        return {"ok": False, "error": reply["error"]}
    if name == "tools":
        tools = reply["result"]["tools"]
        return (
            [t for t in tools if t["name"] in args]
            if args
            else [t["name"] for t in tools]
        )
    return json.loads(reply["result"]["content"][0]["text"])


if __name__ == "__main__":
    name, *params = sys.argv[1:] or ["tools"]
    result = call(
        name, params if name == "tools" else json.loads(params[0]) if params else {}
    )
    ok = not isinstance(result, dict) or result.get("ok") is True
    with Path(__file__).with_name("calls.jsonl").open("a") as log:
        print(json.dumps({"time": time.time(), "tool": name, "ok": ok}), file=log)
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if ok else 1)
