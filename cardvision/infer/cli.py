# SPDX-License-Identifier: Apache-2.0
"""The ``cardvision infer`` subcommand: images or video in, boxes and names out.

One JSON object per frame is printed to standard output; everything else (progress, warnings)
goes to standard error, so the output can be piped. The optional outputs are files:
annotated frames, the crops, a contact sheet (in pages when it is long), a prefill file for the
labeling tool, and the unmarked frames that the prefill file refers to.

The models come from a release document (``--release``), which pins every file and setting, or
from the separate files (``--detector``, ``--recognizer``, ``--bank``, ``--catalog`` and
optionally ``--accept``). The two forms cannot be mixed.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import statistics
import sys
from pathlib import Path

SUMMARY = "Detect and name the cards in images or video."

# At most this many frames with no box are listed one by one; the rest are counted.
EMPTY_FRAMES_LISTED = 5


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Declare the subcommand's arguments."""
    parser.add_argument("inputs", nargs="+", metavar="IMAGE_OR_VIDEO",
                        help="an image, a video, or a folder of images; several may be given")
    parser.add_argument("--release", metavar="R.json", help="a release document; it pins every file and setting")
    parser.add_argument("--detector", metavar="X.onnx", help="the detector model (without --release)")
    parser.add_argument("--recognizer", metavar="Y.onnx", help="the recognizer model (without --release)")
    parser.add_argument("--bank", metavar="B.json", help="the embedding bank built with that recognizer (without --release)")
    parser.add_argument("--catalog", metavar="C.json", help="the game's catalog (without --release)")
    parser.add_argument("--accept", metavar="accept.json",
                        help='the accept rule, {"tau": ..., "delta": ..., "rotationRetry": ...}; '
                             "the published model's values, with the rotation retry on, when omitted")
    parser.add_argument("--geometric", metavar="G.json",
                        help="the geometric stage's settings file, which pins its descriptor index: the recognizer's "
                             "candidates are verified with local features (needs the geometric extra). It may be "
                             "given with --release; without it nothing changes")
    parser.add_argument("--spatial", metavar="S.json",
                        help="the compact spatial-patch stage's settings file (spatial.json pinning spatial.bin): "
                             "verifies recognizer candidates with multi-scale patch MaxSim and automatic cls_hand "
                             "visibility masking (zero OpenCV dependency)")
    parser.add_argument("--art", metavar="DIR_OR_URL",
                        help="folder or URL base that the catalog's art paths are resolved against (contact sheet only)")
    parser.add_argument("--annotate", metavar="DIR", help="write each frame with its boxes and names drawn")
    parser.add_argument("--crops", metavar="DIR", help="write each face crop as the recognizer saw it")
    parser.add_argument("--contact-sheet", metavar="FILE",
                        help="write an image of each crop beside its three best matches. A sheet too long for one "
                             "image is written as pages: FILE-1, FILE-2 and so on, with FILE's suffix")
    parser.add_argument("--contact-sheet-rows", type=int, default=None, metavar="N",
                        help="most crops on the contact sheet, over all its pages (default 60)")
    parser.add_argument("--contact-sheet-page-rows", type=int, default=None, metavar="N",
                        help="most crops on one image of the contact sheet (default 20)")
    parser.add_argument("--prefill-out", metavar="FILE", help="write a prefill file for the labeling tool")
    parser.add_argument("--frames", metavar="DIR",
                        help="write each analyzed frame unmarked, under the name the prefill file uses")
    parser.add_argument("--every", type=float, default=1.0, metavar="SECONDS",
                        help="for video, the time between analyzed frames (default 1.0)")
    parser.add_argument("--frame-format", choices=("jpg", "png"), default="jpg",
                        help="for video, the image format the frames are named for and --frames writes them in "
                             "(default jpg). png is lossless; the labeling tool can fingerprint PNG frames, so "
                             "that a manifest row made from one is found again by its content")
    parser.add_argument("--allowlist", metavar="FILE",
                        help="restrict or boost recognition to card IDs listed in FILE (JSON array of strings or "
                             "one ID per line; blank lines and '#' comments ignored)")
    parser.add_argument("--allowlist-mode", choices=("filter", "boost"), default="filter",
                        help="how --allowlist is applied: 'filter' (default) masks other cards out for strictly closed "
                             "sets; 'boost' (recommended for decklists/priors where off-list cards may appear) adds "
                             "--allowlist-boost to allowed cards before ranking")
    parser.add_argument("--allowlist-boost", type=float, default=0.06, metavar="DELTA",
                        help="additive score prior for --allowlist-mode boost (default 0.06)")
    parser.add_argument("--no-expand-identities", action="store_true",
                        help="match --allowlist IDs strictly by printing instead of expanding across identity groups")
    parser.add_argument("--top-k", type=int, default=None, metavar="K",
                        help="include up to K distinct-identity candidates in each face's 'topK' field")
    parser.add_argument("--inspect-out", metavar="DIR",
                        help="write debug inspection JSONL (raw boxes, rejection reasons, Top-K with boost deltas, "
                             "droppedBoxes) and exact ONNX model-input crop PNGs into DIR (outside the repo)")
    parser.add_argument("--board-graph", action="store_true",
                        help="track persistent physical tabletop card slots (VISIBLE/MOVING/OCCLUDED_BY) across "
                             "frames and attach 'boardGraph' track state to each output record")
    parser.add_argument("--bidirectional", action="store_true",
                        help="with --board-graph: buffer frame history and run offline bidirectional VOD "
                             "propagation before printing output records")
    parser.add_argument("--board-decklist", metavar="FILE",
                        help="with --board-graph: Layer-3 decklist soft prior file (JSON array or one card ID per line)")
    parser.add_argument("--board-decklist-boost", type=float, default=0.05, metavar="DELTA",
                        help="with --board-decklist: additive cosine prior for decklist identities (default 0.05)")
    parser.add_argument("--board-zone-priors", metavar="FILE",
                        help="with --board-graph: JSON array of Layer-3 zone priors "
                             "([{name, rect: [x0,y0,x1,y1], cards: [...], boost?, offlistPenalty?}])")
    parser.add_argument("--scan", action="store_true",
                        help="emit debounced card-appearance records (CardAppearanceScanner) instead of per-frame JSON")
    parser.add_argument("--exclude-rect", action="append", default=None, metavar="X,Y,W,H",
                        help="normalized [0..1] overlay/facecam rectangle to ignore before recognition (repeatable)")
    parser.add_argument("--confirm-frames", type=int, default=2, metavar="N",
                        help="with --scan, sightings required within --confirm-window to confirm a card (default 2)")
    parser.add_argument("--confirm-window", type=float, default=3.0, metavar="SECONDS",
                        help="with --scan, time window for --confirm-frames (default 3.0)")
    parser.add_argument("--disappear-after", type=float, default=4.0, metavar="SECONDS",
                        help="with --scan, non-static absence seconds before ending an appearance (default 4.0)")


def _note(message: str) -> None:
    print(f"cardvision infer: {message}", file=sys.stderr)


def _score_text(score: float) -> str:
    """A score to two decimals, cut and not rounded, so that a score under the threshold never
    reads as equal to it."""
    return f"{math.floor(score * 100 + 1e-6) / 100:.2f}"


def _threshold_text(threshold: float) -> str:
    return f"{threshold:.2f}" if round(threshold, 2) == threshold else f"{threshold:g}"


def _explain_empty_frames(empty: list, frames: int, detector, min_crop_px: int) -> None:
    """Say, on standard error, why frames with no box have none: the run's count and threshold,
    then for each of the first few frames the highest score the detector gave anything. The
    frames after those are counted, the ones whose boxes were all too small apart from the
    ones in which nothing reached the threshold, and the highest score is that of the latter."""
    threshold = _threshold_text(detector.threshold)
    _note(f"no box in {len(empty)} of {frames} frame(s); the detector keeps a box at a score of {threshold} or more")
    for result in empty[:EMPTY_FRAMES_LISTED]:
        if result.too_small:
            _note(f"{result.name}: {result.too_small} box(es) found, but each is under {min_crop_px} pixels "
                  "wide or high, too small to read")
        elif result.best_score is not None:
            _note(f"{result.name}: highest score {_score_text(result.best_score)}, threshold {threshold}")
    left_out = empty[EMPTY_FRAMES_LISTED:]
    if not left_out:
        return
    small = sum(1 for result in left_out if result.too_small)
    scores = [result.best_score for result in left_out if result.best_score is not None and not result.too_small]
    if not small:
        detail = f"; the highest score in them is {_score_text(max(scores))}" if scores else ""
    else:
        detail = f": {small} with only boxes too small to read"
        if scores:
            detail += f", and the highest score in the other {len(left_out) - small} is {_score_text(max(scores))}"
    _note(f"and {len(left_out)} more frame(s) with no box{detail}")


def _spread(counts: list[int]) -> str:
    """The smallest, the median and the largest of some counts, as ``5 / 6 / 6``."""
    return f"{min(counts)} / {statistics.median(counts):g} / {max(counts)}"


def _load_allowlist(path: str | Path) -> list[str]:
    p = Path(path)
    if not p.is_file():
        raise FileNotFoundError(f"{p}: no such allowlist file")
    text = p.read_text(encoding="utf-8").strip()
    if not text:
        return []
    if text.startswith("["):
        raw = json.loads(text)
        if not isinstance(raw, list) or not all(isinstance(x, str) for x in raw):
            raise ValueError(f"{p}: JSON allowlist must be an array of card ID strings")
        return [x.strip() for x in raw if x.strip()]
    out: list[str] = []
    for line in text.splitlines():
        stripped = line.split("#", 1)[0].strip()
        if stripped:
            out.append(stripped)
    return out


def _parse_exclude_rects(raw: list[str] | None) -> list[tuple[float, float, float, float]]:
    if not raw:
        return []
    rects: list[tuple[float, float, float, float]] = []
    for item in raw:
        parts = [p.strip() for p in item.split(",")]
        if len(parts) != 4:
            raise ValueError(f"--exclude-rect must be X,Y,W,H (normalized 0..1), got {item!r}")
        x, y, w, h = (float(p) for p in parts)
        if not all(math.isfinite(v) for v in (x, y, w, h)) or w <= 0 or h <= 0:
            raise ValueError(f"--exclude-rect has invalid dimensions: {item!r}")
        rects.append((x, y, w, h))
    return rects


def _run(args: argparse.Namespace) -> int:
    from cardvision.core.catalog import IDENTITY_NAME
    from cardvision.core.constants import DETECTOR_BACK_CLASS
    from cardvision.evaluate.config import open_configuration, spec_from_arguments
    from cardvision.infer.contact_sheet import (
        DEFAULT_MAX_ROWS,
        DEFAULT_PAGE_ROWS,
        ArtLibrary,
        SheetRow,
        sheet_paths,
        sheet_rows,
        write_contact_sheet,
    )
    from cardvision.infer.frames import expand_inputs, read_frames
    from cardvision.infer.prefill import prefill_record
    from cardvision.infer.render import write_annotated, write_crops, write_frame

    if args.inspect_out and args.scan:
        raise ValueError("--inspect-out cannot be combined with --scan")
    if args.bidirectional and not args.board_graph:
        raise ValueError("--bidirectional requires --board-graph")
    if (args.board_decklist or args.board_zone_priors) and not args.board_graph:
        raise ValueError("--board-decklist and --board-zone-priors require --board-graph")
    if args.board_graph and args.scan:
        raise ValueError("--board-graph cannot be combined with --scan")
    if not args.release:
        for label, value in (("detector", args.detector), ("recognizer", args.recognizer),
                             ("bank", args.bank), ("catalog", args.catalog), ("accept rule", args.accept)):
            if value is not None and not Path(value).is_file():
                raise FileNotFoundError(f"{value}: no such {label} file")
    spec = spec_from_arguments(args.release, args.detector, args.recognizer, args.bank, args.catalog, args.accept)
    if args.geometric:
        spec = spec.replacing(geometric=args.geometric)
    if args.spatial:
        spec = spec.replacing(spatial=args.spatial)
    expand_inputs(args.inputs)  # fail on a missing input before any model is loaded
    max_rows = DEFAULT_MAX_ROWS if args.contact_sheet_rows is None else args.contact_sheet_rows
    if max_rows < 1:
        raise ValueError("--contact-sheet-rows must be at least 1")
    page_rows = DEFAULT_PAGE_ROWS if args.contact_sheet_page_rows is None else args.contact_sheet_page_rows
    if page_rows < 1:
        raise ValueError("--contact-sheet-page-rows must be at least 1")

    allowlist = _load_allowlist(args.allowlist) if args.allowlist else None
    exclude_rects = _parse_exclude_rects(args.exclude_rect)
    top_k = args.top_k
    if top_k is not None and top_k < 1:
        raise ValueError("--top-k must be at least 1")
    if args.inspect_out and top_k is None:
        top_k = 5
    if args.board_graph and top_k is None:
        top_k = 5
    expand_ids = not args.no_expand_identities

    configuration = open_configuration(spec)
    catalog, pipeline = configuration.catalog, configuration.pipeline
    stage = pipeline.recognizer.geometric
    if stage is not None:
        if stage.opencv_note():
            _note(f"warning: {stage.opencv_note()}")
        if stage.config["gate"]["sources"] is not None:
            _note("the geometric stage's gate.sources is set and infer knows no source type, so the stage will "
                  "not run on these inputs")
    # Where different cards can share a name, a drawn name is followed by the card id.
    with_ids = catalog.identity != IDENTITY_NAME

    if args.scan:
        from cardvision.infer.scanner import CardAppearanceScanner, ScannerOptions

        scanner = CardAppearanceScanner(
            pipeline,
            ScannerOptions(
                allowlist=allowlist,
                expand_identity_groups=expand_ids,
                allowlist_mode=args.allowlist_mode,
                allowlist_boost=args.allowlist_boost,
                top_k=top_k,
                exclude_rects=tuple(exclude_rects),
                confirm_frames=args.confirm_frames,
                confirm_window_sec=args.confirm_window,
                disappear_after_sec=args.disappear_after,
            ),
        )
        scanned_frames = 0
        static_skips = 0
        for frame in read_frames(args.inputs, args.every, args.frame_format):
            step = scanner.push(frame.rgb, frame.t, name=frame.name, source=frame.source)
            scanned_frames += 1
            if step.static_skipped:
                static_skips += 1
        appearances = scanner.finish()
        for app in appearances:
            print(json.dumps(app.to_json()), flush=True)
        _note(f"scan: {scanned_frames} frame(s) ({static_skips} static-skipped), {len(appearances)} appearance(s)")
        return 0

    rows: list[SheetRow] = []
    skipped_rows = 0
    prefill = None
    prefill_tmp: Path | None = None
    if args.prefill_out:
        Path(args.prefill_out).parent.mkdir(parents=True, exist_ok=True)
        # Written beside the final name and renamed on success, so a failed run leaves no
        # partial pre-fill (an earlier file stays as it was).
        prefill_tmp = Path(str(args.prefill_out) + ".tmp")
        prefill = open(prefill_tmp, "w", encoding="utf-8")
    frames = faces = backs = named = 0
    faces_per_frame: list[int] = []
    backs_per_frame: list[int] = []
    empty = []
    if args.inspect_out:
        from cardvision.infer.inspector import write_frame_inspection

        inspect_jsonl = Path(args.inspect_out) / "inspection.jsonl"
        inspect_jsonl.parent.mkdir(parents=True, exist_ok=True)
        inspect_jsonl.write_text("", encoding="utf-8")
    board_graph = None
    buffered_records: list[tuple[int, float, bool, dict]] = []
    if args.board_graph:
        from cardvision.infer.board_graph import BoardGraph, BoardGraphConfig, ZonePrior, observations_from_frame_result

        ident_map = catalog.identities()
        deck_ids: frozenset[str] | None = None
        if args.board_decklist:
            raw_deck = _load_allowlist(args.board_decklist)
            deck_ids = frozenset(ident_map.get(c, c) if expand_ids else c for c in raw_deck)
        zone_priors: list[ZonePrior] = []
        if args.board_zone_priors:
            zp_path = Path(args.board_zone_priors)
            if not zp_path.is_file():
                raise FileNotFoundError(f"{zp_path}: no such zone priors file")
            raw_zones = json.loads(zp_path.read_text(encoding="utf-8"))
            if not isinstance(raw_zones, list):
                raise ValueError(f"{zp_path}: zone priors must be a JSON array")
            for item in raw_zones:
                raw_cards = item.get("cards") or item.get("identities") or []
                z_ids = frozenset(ident_map.get(c, c) if expand_ids else c for c in raw_cards)
                zone_priors.append(
                    ZonePrior(
                        name=str(item.get("name", "zone")),
                        rect=tuple(float(v) for v in item["rect"]),  # type: ignore[arg-type]
                        identities=z_ids,
                        boost=float(item.get("boost", 0.05)),
                        offlist_penalty=float(item.get("offlistPenalty", 0.0)),
                    )
                )
        board_graph = BoardGraph(
            BoardGraphConfig(
                record_history=bool(args.bidirectional),
                decklist_identities=deck_ids,
                decklist_boost=float(args.board_decklist_boost),
                zone_priors=tuple(zone_priors),
            )
        )
    try:
        for frame in read_frames(args.inputs, args.every, args.frame_format):
            result = pipeline.analyze_frame(
                frame,
                allowlist=allowlist,
                expand_identity_groups=expand_ids,
                allowlist_mode=args.allowlist_mode,
                allowlist_boost=args.allowlist_boost,
                top_k=top_k,
                exclude_rects=exclude_rects or None,
                include_dropped_boxes=bool(args.inspect_out),
            )
            payload = result.to_json()
            if board_graph is not None:
                t_sec = float(frame.t) if frame.t is not None else float(frames)
                obs = observations_from_frame_result(result, identities=catalog.identities())
                step = board_graph.step(t_sec, obs, frame_rgb=frame.rgb)
                if args.bidirectional:
                    buffered_records.append((step.frame_index, step.t_sec, step.discontinuity, payload))
                else:
                    payload["boardGraph"] = step.to_json()
                    print(json.dumps(payload), flush=True)
            else:
                print(json.dumps(payload), flush=True)
            if args.inspect_out:
                write_frame_inspection(
                    args.inspect_out,
                    result,
                    pipeline.recognizer.rule,
                    pipeline.recognizer.preprocess,
                )
            frames += 1
            faces_per_frame.append(len(result.faces))
            backs_per_frame.append(sum(1 for card in result.cards if card.cls == DETECTOR_BACK_CLASS))
            faces += faces_per_frame[-1]
            backs += backs_per_frame[-1]
            if not result.cards:
                empty.append(result)
            named += sum(1 for card in result.faces if card.recognition.accepted)
            if args.frames:
                write_frame(args.frames, frame.rgb, frame.name)
            if args.annotate:
                write_annotated(args.annotate, frame.rgb, result, with_ids)
            if args.crops:
                write_crops(args.crops, result)
            if prefill is not None:
                prefill.write(json.dumps(prefill_record(result)) + "\n")
            if args.contact_sheet:
                new_rows = sheet_rows(result)
                room = max(0, max_rows - len(rows))
                rows.extend(new_rows[:room])
                skipped_rows += len(new_rows) - min(room, len(new_rows))
        if board_graph is not None and args.bidirectional:
            consolidated = board_graph.consolidate_bidirectional()
            for fidx, t_sec, discontinuity, payload in buffered_records:
                tracks = consolidated.get(fidx, [])
                payload["boardGraph"] = {
                    "frameIndex": fidx,
                    "tSec": round(t_sec, 4),
                    "discontinuity": discontinuity,
                    "bidirectional": True,
                    "tracks": [t.to_json() for t in tracks],
                }
                print(json.dumps(payload), flush=True)
    except BaseException:
        if prefill is not None:
            prefill.close()
            prefill_tmp.unlink(missing_ok=True)
        raise
    if prefill is not None:
        prefill.close()
        os.replace(prefill_tmp, args.prefill_out)

    if args.contact_sheet:
        art = ArtLibrary(catalog, args.art)
        write_contact_sheet(args.contact_sheet, rows, art, max_rows, page_rows)
        files = sheet_paths(args.contact_sheet, len(rows), page_rows)
        if len(files) == 1:
            _note(f"the contact sheet is {files[0]}")
        else:
            _note(f"the contact sheet has {len(files)} pages of at most {page_rows} crops: {files[0]} to {files[-1]}")
        if skipped_rows:
            _note(f"the contact sheet shows the first {len(rows)} crops; {skipped_rows} more were left out "
                  "(raise --contact-sheet-rows to include them)")
        if art.certificate_problem is not None:
            _note(f"no card image was downloaded: {art.certificate_problem}")
        if art.missing:
            _note(f"no card image could be loaded for {len(art.missing)} card(s); "
                  "the contact sheet shows their names and scores only"
                  + ("" if args.art else " (pass --art with the folder or URL base of the card images)"))
    if empty:
        _explain_empty_frames(empty, frames, pipeline.detector, pipeline.min_crop_px)
    _note(f"{frames} frame(s), {faces} face(s), {backs} back(s), {named} named")
    if frames > 1:
        # A card missed in every frame does not show in the totals; a count per frame, set
        # against what is on the table, does.
        _note(f"boxes per frame, fewest / median / most: faces {_spread(faces_per_frame)}, backs {_spread(backs_per_frame)}")
    return 0


def run(args: argparse.Namespace) -> int:
    """Run the subcommand. Returns the process exit code: 0, or 2 after a reported error."""
    from cardvision.bank.release import ReleaseError
    from cardvision.core.catalog import CatalogError
    from cardvision.infer.frames import VideoSupportMissing

    try:
        return _run(args)
    except ReleaseError as error:
        _note("error: the release cannot be used: " + "; ".join(error.errors))
    except KeyError as error:
        _note(f"error: {error.args[0] if error.args else error}")
    except (VideoSupportMissing, CatalogError, FileNotFoundError, ValueError, ImportError) as error:
        _note(f"error: {error}")
    return 2
