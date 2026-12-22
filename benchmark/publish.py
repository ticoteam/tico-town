"""Maintain a data-only branch. Never write to the simulator's default branch."""

import base64
import json
import os
from pathlib import Path
import re
import subprocess

branch = "benchmark-results"
repo = "repos/ticoteam/tico-town"
if (
    os.environ.get("GITHUB_REPOSITORY") != "ticoteam/tico-town"
    or os.environ.get("GITHUB_REF") != "refs/heads/main"
):
    raise SystemExit("Results are published from the upstream main branch only")


def api(route, body=None):
    cmd = ["gh", "api", repo + route]
    if body is not None:
        cmd += ["--method", "POST", "--input", "-"]
    response = subprocess.run(
        cmd, input=json.dumps(body), text=True, capture_output=True, check=True
    )
    return json.loads(response.stdout)


def blob(data):
    return api(
        "/git/blobs", dict(content=base64.b64encode(data).decode(), encoding="base64")
    )["sha"]


root = Path("results")
summary = json.loads((root / "summary.json").read_text())
version = summary["version"]
assert re.fullmatch(r"v\d+\.\d+\.\d+", version)
assert (
    summary["town"] == os.environ["GITHUB_SHA"]
    and summary["run"] == os.environ["GITHUB_RUN_ID"]
)
assert all(
    x["completed"] == x["width"] and not x["errors"] for x in summary["sessions"]
)
refs = api("/git/matching-refs/heads/" + branch)
ref = next((r for r in refs if r["ref"] == "refs/heads/" + branch), None)
history = []
parents = []
tree = {}
if ref:
    sha = ref["object"]["sha"]
    parents = [sha]
    tree["base_tree"] = api("/git/commits/" + sha)["tree"]["sha"]
    old = api("/contents/index.json?ref=" + sha)
    history = json.loads(base64.b64decode(old["content"]))
    if any(row["version"] == version for row in history):
        print("Already recorded", version)
        raise SystemExit()
history.append(summary)
history.sort(key=lambda r: tuple(map(int, r["version"][1:].split("."))), reverse=True)
files = {"index.json": (json.dumps(history[:50]) + "\n").encode()}
for name in ["sessions.json", "county.json", "dispute.json", "summary.json"]:
    files[version + "/" + name] = (root / name).read_bytes()
tree["tree"] = [
    dict(path=path, mode="100644", type="blob", sha=blob(data))
    for path, data in files.items()
]
tree_id = api("/git/trees", tree)["sha"]
commit = api(
    "/git/commits", dict(message="Benchmark " + version, tree=tree_id, parents=parents)
)
if ref:
    subprocess.run(
        [
            "gh",
            "api",
            "--method",
            "PATCH",
            repo + "/git/refs/heads/" + branch,
            "-f",
            "sha=" + commit["sha"],
        ],
        check=True,
    )
else:
    api("/git/refs", dict(ref="refs/heads/" + branch, sha=commit["sha"]))
