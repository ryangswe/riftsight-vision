# SPDX-License-Identifier: Apache-2.0
"""The runtime's own check of a release, in Node: the product's vendored verify script
(``runtime.dir``/``runtime.verifyScript`` in cdn.config.json). With ``--sessions`` it also starts
both ONNX Runtime sessions. One JSON line out; anything else is a refusal."""

from __future__ import annotations

import json
from typing import Callable

from cardvision.cdn.config import CdnConfig

# What a check is: arguments in (--dir DIR | --url URL, --expect-id ID, [--sessions]), a result out
# ({ok, id, bankEntries, bankCards, catalogCards, sessions, reason}).
NodeCheck = Callable[[list[str]], dict]


NODE_TIMEOUT_SECONDS = 600


def node_verify(product: CdnConfig, args: list[str], run=None, timeout: float = NODE_TIMEOUT_SECONDS) -> dict:
    import subprocess

    run = run or subprocess.run
    extra = ["--user-agent", product.node_user_agent] if product.node_user_agent else []
    try:
        r = run(["node", str(product.verify_script), *args, *extra], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        if "--url" in args:  # the check of a release folder that is already on the CDN
            where = args[args.index("--expect-id") + 1] if "--expect-id" in args else "ID"
            done = (f"this check only reads the CDN and changed nothing; run it again with "
                    f"`cardvision cdn verify-release-live --candidate {where}`. If it ran at the end of publish-release, "
                    "the release folder is already uploaded and config.json was not written: run publish-release again "
                    "to finish (it finds the files there and uploads nothing)")
        else:
            done = "nothing was uploaded by this check"
        return {"ok": False, "reason": f"{product.verify_script.name} did not answer within {timeout:g} seconds; {done}"}
    lines = [l for l in (r.stdout or "").splitlines() if l.startswith("{")]
    try:
        out = json.loads(lines[-1]) if lines else {}
    except json.JSONDecodeError:
        out = {}
    if not out:
        out = {"ok": False, "reason": f"{product.verify_script.name} gave no result: {(r.stderr or '').strip()[-300:]}"}
    return out


def node_check(product: CdnConfig) -> NodeCheck:
    """The product's check, as publish-release and verify-release-live call it."""
    return lambda args: node_verify(product, args)
