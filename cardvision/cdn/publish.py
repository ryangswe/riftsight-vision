# SPDX-License-Identifier: Apache-2.0
"""The publishing orders and the gates in front of them.

``plan``/``publish``: images, derived images, the art index and each set's index, data files, a page, config.json last. Before anything
is written (a dry run too): a config's release pointer must verify live (``pointer_gate``), and
every data file it names must be published by this run or already live with those bytes
(``data_file_gate``), a derived set it points at must list every catalog card (``derived_gate``), and
the file must not be behind the live config.json (``live_settings_gate``).

``publish-release``: every check first (the local seal; with --config, the refresh gate: both
refresh verdicts, or the reason there are none (``refresh_gate``); the runtime table, the models
against what installs run and ``--sessions``, the runtime's own check in Node, the geometric settings and
its index on the CDN, the data files, the config it would write, the data-file gate, the live-settings
gate on everything but the pointer, the remote state through the S3 API, the release index); then the folder (pinned and legal files,
geometric.json, release.json last), the release index, a live verification of the folder, the data
files, config.json last and ``verify``. A dry run makes every check and writes nothing.

Both runs that check a release folder live (``publish-release``, and ``publish --config`` with a
pointer that is not the live one) refuse at once when ``_EXTENSION_IDS`` is not set, a dry run
too: the live check needs it.

Every function here takes its S3 client (``s3``), its HTTPS fetch (``get``) and its Node check
(``node``) as arguments, so that a harness can run them against fakes."""

from __future__ import annotations

import hashlib
import json
import os
import re
from pathlib import Path
from typing import Callable, Optional, Sequence

from cardvision.cdn.art import (
    Plan,
    catalog_art_paths,
    catalog_card_ids,
    execute,
    make_plan,
    print_plan,
    read_live_index_with_etag,
    scan_images,
)
from cardvision.cdn import config as _config
from cardvision.cdn.config import CONFIG_KEY, RESERVED_FIELDS, CdnConfig, Refused
from cardvision.cdn.derived import (
    derived_switch_problem,
    plan_derived,
    read_live_derived,
    read_live_derived_with_etag,
    uses_derived,
)
from cardvision.cdn.geo import check_release_geometric
from cardvision.cdn.node import NodeCheck, node_check
from cardvision.cdn.release import (
    ReleaseFile,
    bundled_release_id,
    load_local_release,
    load_runtimes,
    pointer_block,
    read_release_index,
    read_release_index_with_etag,
    refresh_gate_problem,
    remote_state,
    runtime_problems,
    upload_release,
    version_tuple,
    write_release_index,
)
from cardvision.cdn.settings import (
    VERSION_RE,
    DataFile,
    data_config_problem,
    load_config,
    load_data_files,
    load_page,
    release_pointer_problems,
    serialize_config,
    validate_config,
)
from cardvision.cdn.target import Target, r2_client
from cardvision.cdn.verify import Get, cache_bust, missing_extension_ids, product_get, verify, verify_release_live


def live_models(product: CdnConfig, public_base: str, runtimes: dict, min_v: str, max_v: Optional[str],
                get: Optional[Get] = None) -> list[tuple[str, str, str]]:
    """The models installs run now: the live pointer's release, else the release bundled in each
    extension version the new pointer would reach (the runtime table). (label, detector sha256,
    recognizer sha256) each."""
    get = get or product_get(product)
    status, _, body = get(f"{public_base}/{CONFIG_KEY}?{cache_bust()}")
    rel = json.loads(body).get("release") if status == 200 else None
    if rel and not release_pointer_problems(product, rel):
        s2, _, doc_bytes = get(f"{public_base}/{rel['path']}?{cache_bust()}")
        if s2 == 200:
            doc = json.loads(doc_bytes)
            return [(f"live release {rel['id']}", doc["detector"]["sha256"], doc["recognizer"]["sha256"])]
    out = []
    for v, row in runtimes.items():
        if not VERSION_RE.match(v) or version_tuple(v) < version_tuple(min_v) or (max_v and version_tuple(v) >= version_tuple(max_v)):
            continue
        b = row.get("bundledRelease") or {}
        out.append((f"{v}'s bundled release {b.get('id')}", b.get("detectorSha256", ""), b.get("recognizerSha256", "")))
    return out


def planned_config(product: CdnConfig, args, block: dict, data_files: Sequence[DataFile], public_base: str) -> Optional[bytes]:
    """The config.json this run would publish, checked before anything is uploaded. None: no
    --config (the folder is published, the pointer not moved). With --set-pointer the release field
    is set, then each data file's field."""
    if not args.config:
        return None
    cfg = json.loads(Path(args.config).read_text())
    if args.set_pointer:
        cfg["release"] = block
        for d in data_files:
            cfg[d.kind.name] = d.entry
    elif cfg.get("release") != block:
        raise Refused(f"{args.config}: its release field is not this release's pointer; set it to\n{json.dumps(block, indent=2)}\n(or pass --set-pointer)")
    errs = validate_config(product, cfg, public_base)
    if errs:
        raise Refused("; ".join(errs))
    data = serialize_config(cfg)
    problem = data_config_problem(product, data, data_files)
    if problem:
        raise Refused(problem + " (pass --set-pointer to write it)")
    return data


_UNREAD = object()


LiveConfig = tuple[int, Optional[dict], str]


def read_live_config(product: CdnConfig, public_base: str, get: Optional[Get] = None) -> LiveConfig:
    """The live config.json: (HTTP status, the file when it is a JSON object else None, the fetch's
    error text when there is one). A fetch that raises is refused (nothing has been written)."""
    get = get or product_get(product)
    try:
        status, headers, body = get(f"{public_base}/{CONFIG_KEY}?{cache_bust()}")
    except Exception as e:  # noqa: BLE001 - any failure to read means the file cannot be compared
        raise Refused(f"the live config.json cannot be read ({type(e).__name__}: {e}); nothing written") from e
    note = str((headers or {}).get("x-error") or "")
    if status != 200:
        return status, None, note
    try:
        doc = json.loads(body)
    except ValueError:
        return status, None, note
    return status, doc if isinstance(doc, dict) else None, note


def read_live_release(product: CdnConfig, public_base: str, get: Optional[Get] = None) -> Optional[dict]:
    """The `release` field of the live config.json, or None (no config, no pointer, or not readable)."""
    return (read_live_config(product, public_base, get)[1] or {}).get("release")


def pointer_gate(product: CdnConfig, public_base: str, rel: dict, get: Optional[Get] = None, runtimes: Optional[dict] = None,
                 verify_live=None, live_release=_UNREAD) -> Optional[str]:
    """`publish --config` with a pointer: why it may not go out, or None. The same pointer as the live
    config's needs no new check (an emergency `namesOnly` must not wait on it); a new one must verify
    live and be loadable by every extension version it reaches. `live_release` is the live pointer
    when the caller has read it already (None: there is none)."""
    get = get or product_get(product)
    if live_release is _UNREAD:
        status, _, body = get(f"{public_base}/{CONFIG_KEY}?{cache_bust()}")
        live_release = json.loads(body).get("release") if status == 200 else None
    if live_release == rel:
        print(f"note: the pointer is the live one ({rel['id']}); not checked again")
        return None
    if verify_live is None:
        missing = missing_extension_ids(product, "a new pointer in config.json")
        if missing:
            return missing
    # Cache-busted: never leave a cached 404 at the edge under a release's real URL.
    s2, _, doc_bytes = get(f"{public_base}/{rel['path']}?{cache_bust()}")
    if s2 != 200:
        return f"release {rel['id']}: its document is not on the CDN (HTTP {s2})"
    runtimes = runtimes if runtimes is not None else load_runtimes(product)
    problems = runtime_problems(json.loads(doc_bytes), rel["minimumExtensionVersion"], rel.get("maximumExtensionVersion"),
                                runtimes, product.runtimes_label)
    if problems:
        return "; ".join(problems)
    live = verify_live or (lambda *a, **k: verify_release_live(product, *a, **k))
    if live(public_base, candidate=rel["id"], expect_sha=rel["sha256"], geometric=rel.get("geometric")):
        return f"config.json points at release {rel['id']}, which does not verify live"
    return None


def data_file_gate(product: CdnConfig, public_base: str, cfg_bytes: Optional[bytes], data_files: Sequence[DataFile] = (),
                   get: Optional[Get] = None) -> Optional[str]:
    """A config.json about to be published: why a data file it names may not go out, or None. Each
    entry must name the file this run publishes (before the config), or one already on the CDN with
    exactly those bytes. Otherwise every viewer's extension would ask for a file that is not there
    (the incident this gate exists for: a stale repository config named a data file that was never
    published)."""
    if cfg_bytes is None:
        return None
    cfg = json.loads(cfg_bytes)
    mine = {d.kind.name: d.entry for d in data_files}
    for kind in product.data_files:
        named = cfg.get(kind.name)
        if not named:
            continue
        if mine.get(kind.name) == named:
            continue
        get = get or product_get(product)
        # Cache-busted: never leave a cached 404 at the edge under a real URL.
        status, _, body = get(f"{public_base}/{named['path']}?{cache_bust()}")
        if status == 200 and hashlib.sha256(body).hexdigest() == named["sha256"]:
            continue
        why = f"HTTP {status}" if status != 200 else "other bytes than its sha256"
        hint = "publish that file with --data-file, or name the one that is live"
        s2, _, live_body = get(f"{public_base}/{CONFIG_KEY}?{cache_bust()}")
        try:
            live = json.loads(live_body).get(kind.name) if s2 == 200 else None
        except (json.JSONDecodeError, AttributeError):
            live = None
        if live and live != named:
            hint = (f"the live config.json names {json.dumps(live)}: copy that entry into the config, "
                    f"or publish {named['path']} with --data-file")
        return f"config.json names {named['path']} ({kind.name}), which is not on the CDN ({why}); {hint}"
    return None


SETTINGS_FLAG = "--allow-settings-change"


def live_settings_gate(product: CdnConfig, public_base: str, cfg_bytes: Optional[bytes], data_files: Sequence[DataFile] = (),
                       get: Optional[Get] = None, check_release: bool = True,
                       live_config: Optional[LiveConfig] = None) -> Optional[str]:
    """A config.json about to replace the live one: why it may not, or None. Card updates change the
    live file on their own (``publish-release --set-pointer`` writes the pointer and the data
    files' entries), and a product's own copy of it catches up only later, so a copy can be behind.
    Publishing it would move installs back to an older release, drop or roll back a data file (a
    language's card details, say) or undo an emergency ``namesOnly``. So: the file's ``release``
    block must equal the live one (not checked for ``publish-release``, which sets it); every data
    file the live file names must be named, by the same entry or by the file this run publishes
    (new ones may be added), including a kind this cdn.config.json does not declare (a checkout
    that is behind has an old cdn.config.json too); and a live ``namesOnly: true`` or ``geometric:
    false`` (the geometric stage switched off) must stay as it is. A rollback or a deliberate
    switch passes ``--allow-settings-change "<reason>"``. No live file (HTTP 404), or one that is
    not a JSON object, has nothing to keep, so it passes. `live_config` is ``read_live_config``'s
    answer when the caller has read it already."""
    if cfg_bytes is None:
        return None
    status, live, note = live_config or read_live_config(product, public_base, get)
    if status == 404:
        return None
    if status != 200:
        return (f"could not read the live config.json to compare with (HTTP {status}{', ' + note if note else ''}); "
                f'try again, or pass {SETTINGS_FLAG} "<reason>"')
    if live is None:
        return None
    cfg = json.loads(cfg_bytes)
    problems = []

    def name(rel: object) -> str:
        return rel["id"] if isinstance(rel, dict) and isinstance(rel.get("id"), str) else "none"

    if check_release and live.get("release") != cfg.get("release"):
        mine, theirs = name(cfg.get("release")), name(live.get("release"))
        if mine == theirs:
            problems.append(f"its release block differs from the live one (both name release {mine})")
        else:
            problems.append(f"it names release {mine}, but the live file names {theirs}")
    if check_release and live.get("releases") != cfg.get("releases"):
        problems.append("its releases list differs from the live one")
    published = {d.kind.name: d.entry for d in data_files}
    declared = [k.name for k in product.data_files]
    # A live data-file entry this cdn.config.json does not declare: the checkout is behind the product.
    undeclared = sorted(k for k, v in live.items() if k not in RESERVED_FIELDS and k not in declared and is_data_entry(v))
    for kind in declared + undeclared:
        entry = live.get(kind)
        if not entry:
            continue
        if not is_data_entry(entry):
            problems.append(f"the live {kind} entry is not a data-file entry ({json.dumps(entry)[:80]}); look at the live file")
            continue
        extra = ", which this cdn.config.json does not declare (is this checkout behind?)" if kind in undeclared else ""
        if not cfg.get(kind):
            problems.append(f"it drops the live {kind} entry ({entry['path']}){extra}")
        elif cfg[kind] != entry and cfg[kind] != published.get(kind):
            problems.append(f"it changes the live {kind} entry to a file this run does not publish{extra}")
    if live.get("namesOnly") is True and cfg.get("namesOnly") is not True:
        problems.append("it turns off the live namesOnly switch")
    if live.get("geometric") is False and cfg.get("geometric") is not False:
        problems.append("it turns the geometric stage back on (the live file says geometric: false)")
    if live.get("spatial") is False and cfg.get("spatial") is not False:
        problems.append("it turns the spatial stage back on (the live file says spatial: false)")
    if not problems:
        return None
    return ("this config.json is behind the live one: " + "; ".join(problems) + ". Card updates change the live "
            "file on their own, so a copy of it can be behind. Start from a fresh copy of the live file, or bring "
            f'your copy up to date first (for a rollback or a deliberate switch, pass {SETTINGS_FLAG} "<reason>")')


def is_data_entry(value: object) -> bool:
    """A settings field shaped like a data-file entry: {"path": str, "sha256": str, ...}."""
    return isinstance(value, dict) and isinstance(value.get("path"), str) and isinstance(value.get("sha256"), str)


def settings_change_reason(args) -> Optional[str]:
    """The reason given with --allow-settings-change, checked, or None when it was not given."""
    reason = getattr(args, "allow_settings_change", None)
    if reason is None:
        return None
    if getattr(args, "command", None) == "plan":
        raise Refused(f"{SETTINGS_FLAG} is for publish and publish-release (plan writes nothing)")
    if not getattr(args, "config", None):
        raise Refused(f"{SETTINGS_FLAG} goes with --config (it allows a settings file that differs from the live one)")
    if not reason.strip() or any(not ch.isprintable() for ch in reason):
        raise Refused(f"{SETTINGS_FLAG} needs the reason, one line of printable text (it is logged)")
    return reason.strip()


def settings_guard(product: CdnConfig, args, public_base: str, cfg_bytes: Optional[bytes], data_files: Sequence[DataFile],
                   get: Optional[Get], log: Callable[[str], None], check_release: bool,
                   live_config: Optional[LiveConfig] = None) -> None:
    """Run ``live_settings_gate``: refuse, or with --allow-settings-change log what it lets through."""
    reason = settings_change_reason(args)
    if cfg_bytes is None:
        return
    problem = live_settings_gate(product, public_base, cfg_bytes, data_files, get=get, check_release=check_release,
                                 live_config=live_config)
    if problem and reason is None:
        raise Refused(problem + "; nothing written")
    if reason is not None:
        log(f"settings change allowed ({reason}): " + (problem or "the file does not differ from the live one where it is checked"))


def settings_recheck(product: CdnConfig, args, public_base: str, cfg_bytes: bytes, data_files: Sequence[DataFile],
                     get: Optional[Get], log: Callable[[str], None], check_release: bool) -> bool:
    """Just before config.json is written, after the uploads it follows: the live file again, since
    another run may have changed it meanwhile. True when config.json must not be written (logged).
    With --allow-settings-change the differences were accepted, so it is not read again."""
    if settings_change_reason(args) is not None:
        return False
    try:
        problem = live_settings_gate(product, public_base, cfg_bytes, data_files, get=get, check_release=check_release)
    except Refused as e:
        problem = str(e)
    if problem:
        log(f"the live config.json changed during this run: {problem}; config.json NOT written")
        return True
    return False


VERDICT_GATES = (("R", "verdict_r", "--verdict-r"), ("N", "verdict_n", "--verdict-n"))
SHA256_RE = re.compile(r"[0-9a-f]{64}")


def refresh_gate(args, log: Callable[[str], None] = print, record: Optional[dict] = None,
                 release_id: Optional[str] = None) -> bool:
    """A run that moves the pointer (--config) needs the update's two refresh verdicts
    (``cardvision refresh verdict``), each a PASS that is not a rehearsal, judged under one rule;
    or ``--no-refresh-gate`` with the reason this release is not a gated card refresh. Refuses
    otherwise, before anything is read from the network or written, a dry run included. Gate R
    alone is accepted too, but only when the release has no new card ids against the live one:
    returns True then, and the caller must run ``no_new_cards_gate`` once it has read the live
    release (it refuses before anything is written). Otherwise returns False. A verdict
    that carries ``candidate.releases`` (``cardvision refresh verdict`` always writes it) must list
    exactly `release_id`; a verdict without it, written by another tool or an older version, is
    accepted with a warning that its freshness cannot be checked. The log names each file with its
    SHA-256: which files allowed the move can be checked afterwards. `record`, when given, is filled with what the
    release index keeps (it adds ``at`` when it writes): the hashes (cleared), or ``waived`` (the
    reason stays in the log, since the index is public)."""
    reason = getattr(args, "no_refresh_gate", None)
    paths = {gate: getattr(args, attr, None) for gate, attr, _ in VERDICT_GATES}
    if reason is not None:
        if any(path is not None for path in paths.values()):
            raise Refused("--no-refresh-gate and --verdict-r/--verdict-n: pass the verdicts, or the reason there are none")
        if not reason.strip():
            raise Refused("--no-refresh-gate needs the reason this release is not a gated card refresh")
        if any(not ch.isprintable() for ch in reason):
            raise Refused("--no-refresh-gate: the reason is one line of printable text (it is logged)")
        log(f"refresh gate: none, {reason.strip()}")
        if record is not None:
            record.update(waived=True)
        return False
    r_only = bool(paths["R"]) and not paths["N"]
    missing = [flag for gate, _, flag in VERDICT_GATES if not paths[gate]]
    if missing and not r_only:
        what = "moving the pointer (--config)" if args.config else "recording the verdicts for this upload"
        raise Refused(f"{what} needs the refresh verdicts: {' and '.join(missing)} missing "
                      "(VERDICT-R.json and VERDICT-N.json from cardvision refresh verdict); or --no-refresh-gate "
                      "\"<reason>\" for a release that is not a gated card refresh")
    seen = {}
    for gate, _, flag in VERDICT_GATES:
        if not paths[gate]:
            continue
        path = Path(paths[gate])
        try:
            data = path.read_bytes()
        except OSError as e:
            raise Refused(f"{flag} {path}: cannot be read ({e.strerror or e})") from e
        try:
            doc = json.loads(data)
        except (ValueError, RecursionError) as e:
            raise Refused(f"{flag} {path}: not a verdict file (not JSON)") from e
        if not isinstance(doc, dict) or doc.get("gate") != gate:
            got = doc.get("gate") if isinstance(doc, dict) else None
            raise Refused(f"{flag} {path}: not a gate {gate} verdict (gate {got!r})")
        if doc.get("verdict") != "PASS":
            raise Refused(f"{flag} {path}: {doc.get('verdict')!r}, not PASS")
        if "rehearsal" not in doc:
            raise Refused(f"{flag} {path}: no rehearsal field, so it cannot be told from a rehearsal")
        if doc["rehearsal"] is not False:
            raise Refused(f"{flag} {path}: a rehearsal verdict (rehearsal {doc['rehearsal']!r})")
        if not isinstance(doc.get("rule"), str) or not SHA256_RE.fullmatch(doc["rule"]):
            raise Refused(f"{flag} {path}: no rule SHA-256")
        if release_id is not None:
            if "candidate" not in doc:
                log(f"warning: {flag} {path} does not name the release it judged, so the gate cannot check that it "
                    "is for this release; a verdict tool can add "
                    '"candidate": {"releases": ["<release id>"]} to have it checked')
            else:
                candidate = doc["candidate"]
                judged = candidate.get("releases") if isinstance(candidate, dict) else None
                what = "replay" if gate == "R" else "new-card check"
                if not isinstance(judged, list) or not judged:
                    raise Refused(f"{flag} {path}: its candidate names no release; re-run the {what} and the verdict "
                                  f"for release {release_id}")
                if any(not isinstance(i, str) or not i for i in judged):
                    raise Refused(f"{flag} {path}: it includes a run that recorded no release id (null), so it cannot "
                                  f"be tied to release {release_id}; re-run the {what} with a release that records "
                                  "its id, then the verdict")
                if judged != [release_id]:
                    raise Refused(f"{flag} {path}: it judged release {', '.join(judged)}, not {release_id}; re-run the "
                                  f"{what} for this release, then the verdict")
        seen[gate] = (path, doc["rule"], hashlib.sha256(data).hexdigest())
    if "N" in seen and seen["R"][1] != seen["N"][1]:
        raise Refused(f"the verdicts were judged under different rules: R {seen['R'][1]}, N {seen['N'][1]}")
    for gate, (path, rule, sha) in seen.items():
        log(f"refresh gate: {gate} PASS under rule {rule}, {path} sha256 {sha}")
    if record is not None:
        record.update(rule=seen["R"][1], r=seen["R"][2], n=seen["N"][2] if "N" in seen else None)
    return r_only


def _catalog_ids(body: bytes, what: str) -> set:
    try:
        cards = json.loads(body)["cards"]
        ids = {c["id"] for c in cards}
        if not isinstance(cards, list) or len(ids) != len(cards) or not all(isinstance(i, str) for i in ids):
            raise ValueError("cards are not a list of entries with distinct string ids")
    except (ValueError, LookupError, TypeError, RecursionError) as e:
        raise Refused(f"{what}: the catalog cannot be read as cards ({type(e).__name__}: {e}); nothing written") from e
    return ids


def no_new_cards_gate(product: CdnConfig, public_base: str, lr, candidate_catalog: bytes,
                      get: Optional[Get] = None, log: Callable[[str], None] = print, pointer_move: bool = True) -> str:
    """The check behind ``--verdict-r`` alone: the candidate's catalog has no card id that the live
    release's catalog lacks (edits and renames of existing cards are allowed; gate R covers them).
    Reads the live pointer, its release document and its catalog; refuses when any of them cannot
    be read or does not match its pin (an unreadable live catalog is never "no new cards"), and
    when the candidate adds cards (they need gate N, ``--verdict-n``). Returns the live release's id."""
    get = get or product_get(product)

    def fetch(path: str, what: str) -> bytes:
        try:
            status, _, body = get(f"{public_base}/{path}?{cache_bust()}")
        except Exception as e:  # a timeout or a connection error is an unreadable file, not a pass
            raise Refused(f"--verdict-r alone: {what} cannot be read ({type(e).__name__}: {e}); nothing written") from e
        if status != 200:
            raise Refused(f"--verdict-r alone: {what} cannot be read (HTTP {status}); nothing written")
        return body

    try:
        rel = json.loads(fetch(CONFIG_KEY, "the live config.json")).get("release")
    except (ValueError, AttributeError, RecursionError) as e:
        raise Refused(f"--verdict-r alone: the live config.json is not JSON ({e}); nothing written") from e
    if not rel or release_pointer_problems(product, rel):
        what = "moving the pointer (--config)" if pointer_move else "recording the verdicts for this upload"
        raise Refused(f"{what} needs the refresh verdicts: --verdict-n missing (the live config.json "
                      "has no release to compare the catalog with, so new cards cannot be ruled out; or --no-refresh-gate "
                      "\"<reason>\" for a release that is not a gated card refresh); nothing written")
    doc_bytes = fetch(rel["path"], f"the live release {rel['id']}'s release.json")
    if hashlib.sha256(doc_bytes).hexdigest() != rel["sha256"]:
        raise Refused(f"--verdict-r alone: the live release {rel['id']}'s release.json does not match the pointer's "
                      "sha256; nothing written")
    try:
        pin = json.loads(doc_bytes)["catalog"]
        cpath, csha = pin["path"], pin["sha256"]
        if not isinstance(cpath, str) or "/" in cpath or not isinstance(csha, str):
            raise ValueError("catalog pin")
    except (ValueError, LookupError, TypeError, RecursionError) as e:
        raise Refused(f"--verdict-r alone: the live release {rel['id']} does not pin a catalog ({e}); nothing written") from e
    body = fetch(rel["path"].rsplit("/", 1)[0] + "/" + cpath, f"the live release {rel['id']}'s catalog")
    if hashlib.sha256(body).hexdigest() != csha:
        raise Refused(f"--verdict-r alone: the live release {rel['id']}'s catalog does not match its pin; nothing written")
    live_ids = _catalog_ids(body, f"live release {rel['id']}")
    new = sorted(_catalog_ids(candidate_catalog, "the candidate release") - live_ids)
    if new:
        raise Refused(f"--verdict-r alone: the candidate adds {len(new)} new card id(s) against the live release "
                      f"{rel['id']} (e.g. {new[0]}); gate N must judge them: pass --verdict-n; nothing written")
    log(f"refresh gate: N not needed: 0 new cards against the live release {rel['id']}")
    return rel["id"]


def publish_release(product: CdnConfig, args, t: Target, s3=None, verify_live=None, node: Optional[NodeCheck] = None,
                    log: Callable[[str], None] = print, get: Optional[Get] = None, runtimes: Optional[dict] = None,
                    verify_after=None) -> int:
    """publish-release. `args` carries release, legal, min_version, max_version, sessions,
    fix_metadata, dry_run, config, set_pointer, and optionally data_files (paths), geometric,
    geo_manifest_sha256, and verdict_r, verdict_n or no_refresh_gate (``refresh_gate``; read with
    or without --config, and recorded in the release index). Returns 0 or 1; a refusal raises Refused before anything is written."""
    settings_change_reason(args)  # a bad --allow-settings-change is refused before anything is read
    if verify_live is None:
        missing = missing_extension_ids(product, "publish-release")
        if missing:
            raise Refused(missing)
    node = node or node_check(product)
    legal = getattr(args, "legal", None)
    lr = load_local_release(product, Path(args.release), Path(legal) if legal else product.legal_dir)
    min_v, max_v = args.min_version, args.max_version
    if not min_v or not VERSION_RE.match(min_v) or (max_v and not VERSION_RE.match(max_v)):
        raise Refused("--min-version x.y.z is required (and --max-version, when given, is x.y.z)")
    r_only = False
    record: Optional[dict] = None  # how this run cleared the refresh gate, for the release index
    flags = getattr(args, "no_refresh_gate", None) is not None or any(getattr(args, a, None) for _, a, _ in VERDICT_GATES)
    if args.config or flags:
        if not args.config:
            log("refresh gate: not needed, no --config (the pointer does not move); the verdict options are checked "
                "and recorded in the release index")
        record = {}
        r_only = refresh_gate(args, log, record, release_id=lr.id)
    runtimes = runtimes if runtimes is not None else load_runtimes(product)
    problems = runtime_problems(lr.doc, min_v, max_v, runtimes, product.runtimes_label)
    if problems:
        raise Refused("; ".join(problems))
    changed = [label for label, d, r in live_models(product, t.public_base, runtimes, min_v, max_v, get=get)
               if (d, r) != (lr.doc["detector"]["sha256"], lr.doc["recognizer"]["sha256"])]
    if changed and not args.sessions:
        raise Refused(f"the models differ from {', '.join(changed)}: re-run with --sessions (both ONNX Runtime sessions in Node)")
    local = node(["--dir", str(Path(args.release)), "--expect-id", lr.id, *(["--sessions"] if args.sessions else [])])
    if not local.get("ok"):
        raise Refused(f"the runtime's own check refused the release: {local.get('reason')}")
    if r_only:  # needs the live catalog, so it runs here: after the reads, before any write
        catalog = next(f.data for f in lr.pinned if f.key.endswith("/" + lr.doc["catalog"]["path"]))
        record["againstLive"] = no_new_cards_gate(product, t.public_base, lr, catalog, get=get, log=log, pointer_move=bool(args.config))
    log(f"seal: release {lr.id} ok (bank {local['bankEntries']} entries, catalog {local['catalogCards']} cards, sessions {local['sessions']})")

    geo_sha = None
    geometric_path = getattr(args, "geometric", None)
    if geometric_path:
        if not product.geometric:
            raise Refused("--geometric: this product has no geometric stage (cdn.config.json geometric: false)")
        geo_sha = getattr(args, "geo_manifest_sha256", None)
        s3 = s3 or r2_client(t)
        bank_bytes = next(f.data for f in lr.pinned if f.key.endswith("/" + lr.doc["bank"]["path"]))
        gbytes = Path(geometric_path).read_bytes()
        mkey, m = check_release_geometric(s3, t.bucket, t.public_base, gbytes, geo_sha, lr.doc.get("bank"), bank_bytes)
        lr.geometric = ReleaseFile(f"{lr.prefix}{lr.id}/geometric.json", gbytes, hashlib.sha256(gbytes).hexdigest(), "application/json")
        log(f"geometric: {mkey} is on the CDN, pinned and bound to the bank ({len(m.get('cards', []))} cards)")
    elif product.geometric:
        log("note: no --geometric: installs would run this release with the geometric stage off")

    spatial_path = getattr(args, "spatial", None)
    if spatial_path:
        if not product.spatial:
            raise Refused("--spatial: this product has no spatial stage (cdn.config.json spatial: false)")
        from cardvision.spatial.index import bank_mismatch, decode_spatial
        from cardvision.spatial.stage import parse_spatial_config, spatial_config_problems

        sp_file = Path(spatial_path)
        sp_bytes = sp_file.read_bytes()
        if len(sp_bytes) > 256 * 1024:
            raise Refused("--spatial: settings file exceeds 256 KiB")
        try:
            sp_doc = json.loads(sp_bytes)
        except json.JSONDecodeError as exc:
            raise Refused(f"--spatial: settings file is not JSON ({exc})") from None
        problems = spatial_config_problems(sp_doc)
        if problems:
            raise Refused(f"--spatial: installs would not use these settings as written: {'; '.join(problems)}")
        try:
            parse_spatial_config(sp_doc)
        except ValueError as exc:
            raise Refused(f"--spatial: {exc}") from None
        idx_block = sp_doc.get("index") if isinstance(sp_doc, dict) else None
        if not isinstance(idx_block, dict) or not isinstance(idx_block.get("path"), str):
            raise Refused("--spatial: settings file must name index.path")
        idx_rel = idx_block["path"]
        if idx_rel != "spatial.bin":
            raise Refused(f"--spatial: settings index.path must be 'spatial.bin' (got {idx_rel!r})")
        idx_arg = getattr(args, "spatial_index", None)
        idx_file = Path(idx_arg) if idx_arg else sp_file.parent / idx_rel
        if not idx_file.is_file():
            raise Refused(f"--spatial: spatial index file not found at {idx_file}")
        idx_bytes = idx_file.read_bytes()
        idx_sha = hashlib.sha256(idx_bytes).hexdigest()
        for key, actual in (("sha256", idx_sha), ("bytes", len(idx_bytes))):
            if key in idx_block and idx_block[key] != actual:
                raise Refused(f"--spatial: settings index.{key} is {idx_block[key]!r}, but {idx_file.name} has {actual!r}: "
                              "write the settings again for this file")
        sp_idx = decode_spatial(idx_bytes)
        problem = bank_mismatch(sp_idx, Path(args.release) / lr.doc["bank"]["path"])
        if problem:
            raise Refused(f"--spatial: {problem}")
        lr.spatial_index = ReleaseFile(
            f"{lr.prefix}{lr.id}/spatial.bin",
            idx_bytes,
            idx_sha,
            "application/octet-stream",
        )
        lr.spatial = ReleaseFile(
            f"{lr.prefix}{lr.id}/spatial.json",
            sp_bytes,
            hashlib.sha256(sp_bytes).hexdigest(),
            "application/json",
        )
        log(f"spatial: {lr.spatial_index.key} ({len(idx_bytes)} bytes, {len(sp_idx.card_ids)} cards) pinned and bound to bank")

    data_files = load_data_files(product, getattr(args, "data_files", None) or [])
    block = pointer_block(lr, min_v, max_v, geo_sha, requires_webgpu=bool(getattr(args, "requires_webgpu", False)))
    config = planned_config(product, args, block, data_files, t.public_base)
    problem = data_file_gate(product, t.public_base, config, data_files, get=get)
    if problem:
        raise Refused(problem + "; nothing written")
    # The rest of the file goes out as given: it must not be behind the live one (the pointer is this run's).
    settings_guard(product, args, t.public_base, config, data_files, get, log, check_release=False)
    s3 = s3 or r2_client(t)
    catalog_arg = getattr(args, "catalog", None)
    if catalog_arg and not uses_derived(product, config, t.public_base):
        raise Refused("--catalog on publish-release only checks a settings file (--config) that points at a derived set")
    problem = derived_gate(product, catalog_arg, t.public_base, config, None, s3, t.bucket)
    if problem:
        raise Refused(problem + "; nothing written")
    files = (
        lr.pinned
        + lr.legal
        + ([lr.geometric] if lr.geometric else [])
        + ([lr.spatial_index] if lr.spatial_index else [])
        + ([lr.spatial] if lr.spatial else [])
        + [lr.doc_file]
    )
    todo, there = remote_state(s3, t.bucket, files, args.fix_metadata)
    index, index_etag = read_release_index_with_etag(product, s3, t.bucket)
    log(f"remote: {len(todo)} to upload, {len(there)} already there")
    for f in todo:
        log(f"  upload {f.key} ({len(f.data)} bytes)")
    for d in data_files:
        log(f"  then the {d.kind.name} file {d.key}")
    log("pointer: " + json.dumps(block) + ("" if config is not None else " (no --config: not moved)"))
    if bundled_release_id(product) == lr.id:
        log(f"note: {lr.id} is the release the current build bundles: a pointer to it downloads nothing (a no-op move)")
    if args.dry_run:
        return 0
    now = _config.utc_now()
    try:  # the gate state first: a crash after the folder must not leave a folder with no state
        index_etag = write_release_index(
            product, s3, t.bucket, lr, log, idx=index, etag=index_etag, refresh_gate=record or None, gate_only=True, now=now
        )
    except Refused:
        raise
    except Exception as e:
        raise Refused(f"the release index could not be written ({type(e).__name__}: {e}), so nothing was uploaded") from e
    if upload_release(s3, t.bucket, lr, todo, log):
        return 1
    write_release_index(
        product, s3, t.bucket, lr, log, idx=index, etag=index_etag, uploaded=bool(todo), refresh_gate=record or None, now=now
    )
    live = verify_live or (lambda *a, **k: verify_release_live(product, *a, **k))
    if live(t.public_base, candidate=lr.id, expect_sha=block["sha256"], sessions=args.sessions,
            expect_files={f.key.rsplit("/", 1)[1]: f.sha256 for f in lr.legal}, geometric=block.get("geometric")):
        log("the release folder did not verify live: config.json NOT written")
        return 1
    if data_files and execute(product, s3, t.bucket, None, None, data_files=data_files, log=log):
        return 1
    if config is None:
        log("no --config: the release folder is published; the pointer is not moved")
        return 0
    if settings_recheck(product, args, t.public_base, config, data_files, get, log, check_release=False):
        return 1
    if execute(product, s3, t.bucket, None, config, log=log):
        if args.set_pointer:
            log(f"{args.config} was not changed (--set-pointer writes it only after config.json is uploaded)")
        return 1
    if args.set_pointer:
        Path(args.config).write_bytes(config)
        log(f"{args.config}: release" + (" and " + ", ".join(d.kind.name for d in data_files) if data_files else "") + " set")
    after = verify_after or (lambda base, samples: verify(product, base, samples))
    return 1 if after(t.public_base, 4) else 0


def build_inputs(product: CdnConfig, args, public_base: Optional[str]):
    """plan/publish: the config (checked), the data files, and the catalog's images.
    Returns (files, artless, cards, config bytes or None, data files)."""
    config = load_config(product, Path(args.config), public_base) if args.config else None
    data_files = load_data_files(product, getattr(args, "data_files", None) or [])
    problem = data_config_problem(product, config, data_files)
    if problem:
        raise Refused(problem)
    if config is not None and getattr(args, "offline", False):
        cfg = json.loads(config)
        mine = {d.kind.name for d in data_files}
        for kind in product.data_files:
            if cfg.get(kind.name) and kind.name not in mine:
                print(f"note: config.json names {cfg[kind.name]['path']}; it must already be on the CDN "
                      "(publish checks it before anything is written)")
    if not args.catalog:
        return [], 0, 0, config, data_files
    if not args.images:
        if not uses_derived(product, config, public_base):
            raise Refused("--catalog needs --images (without --images it only checks a settings file that points at "
                          "a derived set)")
        # a settings publish checked against the catalog alone (a derived set it points at must be complete)
        paths, artless = catalog_art_paths(json.loads(Path(args.catalog).read_text()))
        return [], artless, sum(len(v) for v in paths.values()), config, data_files
    paths, artless = catalog_art_paths(json.loads(Path(args.catalog).read_text()))
    files = scan_images(paths, Path(args.images), product.max_image_bytes)
    return files, artless, sum(len(v) for v in paths.values()), config, data_files


def index_exists(s3, bucket: str, key: str) -> bool:
    try:
        s3.head_object(Bucket=bucket, Key=key)
    except Exception as e:  # botocore's 404; anything else is a real error
        if getattr(e, "response", {}).get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
            return False
        raise
    return True


def derived_gate(product: CdnConfig, catalog: Optional[str], public_base: str, config: Optional[bytes],
                 plan: Optional[Plan], s3, bucket: str) -> Optional[str]:
    """A settings file that points at a derived set is published only when the set lists every
    catalog card with art at its current spec: counting what this run uploads, otherwise what is live.
    A template under a set that is no longer configured but still live is refused too."""
    if config is None:
        return None
    card_ids = catalog_card_ids(catalog) if catalog else None
    planned = {dp.spec.name: dp for dp in (plan.derived if plan and plan.derived else [])}

    def listed(spec):
        if spec.name in planned:
            return spec.spec_hash, planned[spec.name].planned_keys()
        idx = read_live_derived(product, spec, s3, bucket)
        return (idx.get("specHash"), set(idx.get("files", {}))) if idx else (None, set())

    return derived_switch_problem(product, config, public_base, card_ids, listed,
                                  folder_live=lambda key: index_exists(s3, bucket, key))


def plan_offline(product: CdnConfig, args) -> int:
    """plan --offline: no credentials, the CDN treated as empty."""
    base = os.environ.get(product.env("PUBLIC_BASE"))
    if args.catalog and not args.images:
        raise Refused("--catalog needs --images")
    files, artless, cards, config, data_files = build_inputs(product, args, base.rstrip("/") if base else None)
    if getattr(args, "page", None):
        print(f"page: {load_page(product, Path(args.page)).key} (checked)")
    plan = make_plan(files, {}, artless, cards)
    plan.derived = plan_derived(product, files, lambda spec: {})
    print_plan(product, plan, config, data_files)
    return 0


def release_index_gate(product: CdnConfig, s3, bucket: str, rel: dict, live_release: Optional[dict],
                       log: Callable[[str], None] = print) -> Optional[str]:
    """`publish --config` with a pointer: why the release index says the release may not be pointed
    at, or None. The live pointer again (an emergency `namesOnly`) never reads the index."""
    if live_release == rel:
        return None
    return refresh_gate_problem(product, s3, bucket, rel["id"], log, live_id=(live_release or {}).get("id"))


def plan_or_publish(product: CdnConfig, args, t: Target, s3=None, get: Optional[Get] = None,
                    pointer_check=None, log: Callable[[str], None] = print) -> int:
    """plan (online) and publish. `args.command` is "plan" or "publish"; a publish --dry-run, like a
    plan, writes nothing, and a publish dry run passes every gate first."""
    page = load_page(product, Path(args.page)) if getattr(args, "page", None) else None
    if not args.catalog and not args.config and not getattr(args, "data_files", None) and page is None:
        raise Refused("nothing to do: give --catalog/--images, --data-file, --page and/or --config")
    settings_change_reason(args)  # a bad --allow-settings-change is refused before anything is read
    files, artless, cards, config, data_files = build_inputs(product, args, t.public_base)
    if args.command == "publish":  # a dry run checks it too
        # Read once for every check below, so they all judge the same live file.
        live_cfg = read_live_config(product, t.public_base, get) if config is not None else None
        # A pointer only ever moves to a folder that verifies live (this covers rollbacks too).
        cfg_doc = json.loads(config) if config is not None else None
        rel = cfg_doc.get("release") if cfg_doc is not None else None
        if rel:
            get = get or product_get(product)
            live_rel = (live_cfg[1] or {}).get("release")
            problem = (pointer_check or (lambda base, r: pointer_gate(product, base, r, get=get, live_release=live_rel)))(t.public_base, rel)
            if problem:
                raise Refused(problem + "; nothing written")
            s3 = s3 or r2_client(t)
            problem = release_index_gate(product, s3, t.bucket, rel, live_rel, log=log)
            if problem:
                raise Refused(problem + "; nothing written")
        rels = cfg_doc.get("releases") if cfg_doc is not None else None
        if isinstance(rels, list) and rels:
            get = get or product_get(product)
            live_rels = (live_cfg[1] or {}).get("releases")
            live_list = live_rels if isinstance(live_rels, list) else []
            for entry in rels:
                if entry in live_list or entry == rel:
                    continue
                problem = (pointer_check or (lambda base, r: pointer_gate(product, base, r, get=get, live_release=None)))(t.public_base, entry)
                if problem:
                    raise Refused(problem + "; nothing written")
                s3 = s3 or r2_client(t)
                problem = release_index_gate(product, s3, t.bucket, entry, None, log=log)
                if problem:
                    raise Refused(problem + "; nothing written")
        problem = data_file_gate(product, t.public_base, config, data_files, get=get)
        if problem:
            raise Refused(problem + "; nothing written")
        settings_guard(product, args, t.public_base, config, data_files, get, log, check_release=True, live_config=live_cfg)
    s3 = s3 or r2_client(t)
    live, live_etag = read_live_index_with_etag(product, s3, t.bucket)
    plan = make_plan(files, live, artless, cards, index_etag=live_etag) if args.catalog and args.images else None
    if plan:
        plan.derived = plan_derived(product, files, lambda spec: read_live_derived_with_etag(product, spec, s3, t.bucket))
    if args.command == "publish":  # a dry run checks it too
        problem = derived_gate(product, args.catalog, t.public_base, config, plan, s3, t.bucket)
        if problem:
            raise Refused(problem + "; nothing written")
    print(f"target: bucket {t.bucket}, served at {t.public_base}")
    if plan:
        print_plan(product, plan, config, data_files)
    else:
        for d in data_files:
            print(f"{d.kind.name}: {d.key} ({d.entries} entries, {len(d.data) / 1e6:.1f} MB)")
        if page is not None:
            print(f"page: {page.key} ({len(page.data)} bytes, sha256 {page.sha256[:16]})")
        print("config: config.json" + (", uploaded last" if config is not None else " not uploaded (no --config)"))
    if args.command == "plan" or getattr(args, "dry_run", False):
        return 0
    if config is not None and (plan or data_files or page is not None):
        # The files config.json follows first, then the live file again: another run may have changed it meanwhile.
        if execute(product, s3, t.bucket, plan, None, data_files=data_files, page=page, log=log):
            return 1
        if settings_recheck(product, args, t.public_base, config, data_files, get, log, check_release=True):
            return 1
        return 1 if execute(product, s3, t.bucket, None, config, log=log) else 0
    return 1 if execute(product, s3, t.bucket, plan, config, data_files=data_files, page=page, log=log) else 0
