# SPDX-License-Identifier: Apache-2.0
"""The ``cardvision build-spatial`` subcommand: build a compact ``spatial.bin`` index from card art.

::

    cardvision build-spatial --recognizer R.onnx --catalog C.json --art DIR --out spatial.bin
        [--bank B.json] [--model-out R-spatial.onnx] [--bits 2] [--layer NAME]
        [--write-settings spatial.json] [--skip-missing-art] [--overwrite]

With ``--model-out``, writes a zero-retrain copy of ``--recognizer`` exposing its mid-layer
spatial feature map as output ``spatial`` (zero added weights) and indexes card art with it.
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

from cardvision.spatial.index import DEFAULT_BITS, DEFAULT_Q2_THRESHOLD, SPATIAL_PRESETS, SUPPORTED_BITS

SUMMARY = "Build a compact spatial.bin mid-layer patch index from card images."


def add_arguments(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--recognizer", required=True, type=Path, help="the recognizer ONNX model")
    parser.add_argument("--catalog", required=True, type=Path, help="the game's catalog file")
    parser.add_argument("--art", required=True, type=Path, help="folder of card images")
    parser.add_argument("--out", required=True, type=Path, help="where to write spatial.bin")
    parser.add_argument("--bank", type=Path, help="bank file to align card order and record bankSha256")
    parser.add_argument(
        "--model-out",
        type=Path,
        help="write a copy of --recognizer exposing its 'spatial' output here (needed when --recognizer has only 1 output)",
    )
    parser.add_argument(
        "--bits",
        type=int,
        choices=SUPPORTED_BITS,
        default=DEFAULT_BITS,
        help=f"quantization bits per spatial channel (default {DEFAULT_BITS}: 768 B/card on 8x8x48)",
    )
    parser.add_argument(
        "--threshold",
        type=float,
        default=DEFAULT_Q2_THRESHOLD,
        help=f"symmetric threshold for 2-bit quantization (default {DEFAULT_Q2_THRESHOLD})",
    )
    parser.add_argument(
        "--preset",
        choices=tuple(sorted(SPATIAL_PRESETS)),
        default=None,
        help="write a multi-scale CVSPAT v2 index using a named preset (e.g. 'dinov2': 4x4@2b + 8x8@1b)",
    )
    parser.add_argument(
        "--scales",
        default=None,
        help="write a multi-scale CVSPAT v2 index with custom HxW:BITS[:WEIGHT[:THRESHOLD]] scales (comma-separated)",
    )
    parser.add_argument("--contract", default=None, help="preprocessing contract id when --bank is omitted (default: full128)")
    parser.add_argument("--layer", help="explicit internal ONNX tensor name to expose as 'spatial'")
    parser.add_argument("--write-settings", type=Path, help="also write a pinned spatial settings JSON file here")
    parser.add_argument("--skip-missing-art", action="store_true", help="skip cards without images (only without --bank)")
    parser.add_argument("--overwrite", action="store_true", help="replace existing output files")


def _fail(message: str) -> int:
    print(f"cardvision build-spatial: failed\n  - {message}", file=sys.stderr)
    return 1


def run(args: argparse.Namespace) -> int:
    from cardvision.bank.documents import DocumentExistsError, canonical_bytes, sha256_hex, write_document
    from cardvision.core.catalog import CatalogError, load_catalog
    from cardvision.spatial.index import build_spatial_index, decode_spatial, parse_scales_spec
    from cardvision.spatial.model import expose_spatial_output
    from cardvision.spatial.stage import SpatialConfig

    def progress(done: int, total: int) -> None:
        if done % 500 == 0 or done == total:
            print(f"  {done} / {total} cards", flush=True)

    try:
        model_for_index = args.recognizer
        if args.model_out is not None:
            if args.model_out.exists() and not args.overwrite:
                raise DocumentExistsError(f"{args.model_out}: file exists (pass --overwrite to replace)")
            info = expose_spatial_output(args.recognizer, args.model_out, layer=args.layer)
            model_for_index = args.model_out
            print(
                f"model: {args.model_out} (exposed {info['layer']} -> spatial "
                f"[{info['channels']}, {info['grid'][0]}, {info['grid'][1]}])"
            )
        catalog = load_catalog(args.catalog)
        parsed_scales = parse_scales_spec(args.scales) if args.scales is not None else None
        body, skipped = build_spatial_index(
            model_for_index,
            catalog,
            args.art,
            bank_path=args.bank,
            bits=args.bits,
            threshold=args.threshold,
            scales=parsed_scales,
            preset=args.preset,
            contract=args.contract,
            skip_missing_art=args.skip_missing_art,
            progress=progress,
        )
        write_document(args.out, body, args.overwrite)
        idx = decode_spatial(body)
        digest = sha256_hex(body)
        if args.write_settings is not None:
            rel = Path(os.path.relpath(args.out.resolve(), args.write_settings.resolve().parent)).as_posix()
            doc = {**SpatialConfig().to_json(), "index": {"path": rel, "sha256": digest}}
            write_document(args.write_settings, canonical_bytes(doc), args.overwrite)
            print(f"settings: {args.write_settings}")
    except (CatalogError, DocumentExistsError, FileNotFoundError, OSError, ValueError, ImportError) as error:
        return _fail(str(error))

    if idx.format_version == 1:
        print(
            f"spatial index: {args.out} ({len(idx.card_ids)} cards, {idx.grid_h}x{idx.grid_w}x{idx.channels} "
            f"@ {idx.bits}-bit, {idx.stride} B/card, {len(body) / 1024:.1f} KB)"
        )
    else:
        scales_desc = " + ".join(f"{sc.grid_h}x{sc.grid_w}x{sc.channels}@{sc.bits}b" for sc in idx.active_scales)
        print(
            f"spatial index (v{idx.format_version}): {args.out} ({len(idx.card_ids)} cards, {scales_desc}, "
            f"{idx.stride} B/card, {len(body) / 1024:.1f} KB)"
        )
    print(f"sha256: {digest}")
    if skipped:
        print(f"left out, no image found ({len(skipped)}): {', '.join(skipped)}")
    return 0


COMMANDS = {"build-spatial": (SUMMARY, add_arguments, run)}
