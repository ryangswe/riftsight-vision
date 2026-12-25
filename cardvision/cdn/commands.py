# SPDX-License-Identifier: Apache-2.0
"""The ``cardvision cdn`` subcommand: publish and verify a product's card pictures, data files,
pages, settings file and remote releases on its own Cloudflare R2 bucket.

::

    cardvision cdn plan    --catalog C --images DIR [--data-file F] [--page F] [--config F] [--offline]
    cardvision cdn publish --catalog C --images DIR [--data-file F] [--page F] [--config F] [--dry-run]
    cardvision cdn publish --config F [--catalog C]      # config.json only; --catalog when it points at a derived set
                   [--allow-settings-change REASON]     # a file behind the live one: a rollback, a deliberate switch
    cardvision cdn verify  [--samples N] [--catalog C]   # --catalog: also check a derived set live settings point at is complete
    cardvision cdn publish-geo --dir PACKED --expect-sha256 SHA [--dry-run] [--fix-metadata]
    cardvision cdn verify-geo  --dir PACKED --expect-sha256 SHA
    cardvision cdn publish-geo --series --dir PACKED --folder HEX16 --manifest manifest-HEX16.json
                   --expect-sha256 SHA [--new-series] [--dry-run] [--fix-metadata]
    cardvision cdn verify-geo  --series --dir PACKED --folder HEX16 --manifest manifest-HEX16.json --expect-sha256 SHA
    cardvision cdn publish-release --release DIR --min-version X [--max-version Y] [--legal DIR]
                   [--geometric FILE --geo-manifest-sha256 SHA] [--data-file F]
                   [--config F [--set-pointer] [--catalog C]] [--verdict-r F --verdict-n F | --no-refresh-gate REASON]
                   [--allow-settings-change REASON] [--sessions] [--fix-metadata] [--dry-run]
    cardvision cdn verify-release-live [--candidate ID | --config-url U] [--expect-id ID] [--sessions]

Each takes ``--cdn-config FILE``, the product's ``cdn/cdn.config.json`` (``cardvision.cdn.config``;
by default the one under the current folder), and ``--env-file FILE``, whose ``<envPrefix>_*``
entries are read: ``_R2_ACCOUNT_ID``, ``_R2_ACCESS_KEY_ID``, ``_R2_SECRET_ACCESS_KEY``,
``_BUCKET``, ``_PUBLIC_BASE`` (https://<host>, no path) and ``_EXTENSION_IDS`` (the store and
unpacked extension ids, comma-separated). ``plan --offline`` reads ``_PUBLIC_BASE`` when it is set;
``verify`` and ``verify-geo`` need ``_PUBLIC_BASE``; ``verify-release-live`` needs it and
``_EXTENSION_IDS``; every other action needs the four credentials and ``_PUBLIC_BASE``, and
``publish-release``, and ``publish --config`` with a new pointer, need ``_EXTENSION_IDS`` too, a
dry run included.

``publish-geo``/``verify-geo`` and ``--geometric`` need ``"geometric": true``. ``--series`` publishes
an index packed with ``--content-names`` (and grown with ``pack-features --base``) into a folder
that keeps growing: only the shards the folder lacks are uploaded, then the manifest, and
nothing is overwritten. ``--sessions``
also starts both ONNX Runtime sessions of the release in Node: use it whenever the detector or
recognizer differs from what installs run. A refusal exits 3 and writes nothing; a failure after
the first upload exits 1. Publishing needs the ``cdn`` extra (boto3).

A settings file is compared with the live ``config.json`` first, a dry run too: ``publish
--config`` refuses one whose ``release`` block differs from the live one, and both it and
``publish-release --config`` refuse one that drops or changes a live data file's entry (other
than to the file the run publishes) or undoes a live ``namesOnly: true`` or ``geometric: false``. Card updates change the
live file on their own, so start from a fresh copy of it; a rollback or a deliberate switch passes
``--allow-settings-change "<reason>"``, which is logged.

This module only describes the command; the work is imported when it runs.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

SUMMARY = "Publish and verify a product's card art, settings and remote releases on its own CDN."
ACTIONS = ("plan", "publish", "verify", "publish-geo", "verify-geo", "publish-release", "verify-release-live")


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Declare the subcommand's arguments."""
    parser.add_argument("action", choices=ACTIONS, help="what to do")
    parser.add_argument("--cdn-config", type=Path, metavar="FILE",
                        help="the product's cdn.config.json (default: cdn/cdn.config.json under the current folder)")
    parser.add_argument("--env-file", help="read <envPrefix>_* entries from this file")
    parser.add_argument("--catalog", help="catalog JSON (entries with an id and an `art` path or null); verify and publish-release: check that a derived set the settings point at lists every card")
    parser.add_argument("--images", help="directory the `art` paths are relative to")
    parser.add_argument("--config", help="config.json to publish; uploaded last")
    parser.add_argument("--data-file", dest="data_files", action="append", metavar="FILE",
                        help="a data file to publish before config.json (one of the product's dataFiles, named "
                             "by its content hash); may be given once per kind")
    parser.add_argument("--page", help="a page to publish at the CDN's root (one of the product's pages)")
    parser.add_argument("--offline", action="store_true", help="plan: no credentials, treat the CDN as empty")
    parser.add_argument("--dry-run", action="store_true", help="publish, publish-geo, publish-release: every check, nothing written")
    parser.add_argument("--samples", type=int, default=8, help="verify: images to fetch")
    parser.add_argument("--dir", help="publish-geo/verify-geo: the packed geometric index (manifest.json, shard-N.bin)")
    parser.add_argument("--expect-sha256", help="publish-geo/verify-geo: the manifest's SHA-256 the extension pins")
    parser.add_argument("--series", action="store_true",
                        help="publish-geo/verify-geo: the index is a series (content-named shards, manifest-<16 hex>.json) in "
                             "an existing folder; only missing shards and the manifest are uploaded")
    parser.add_argument("--folder", metavar="HEX16",
                        help="--series: the series folder under vision/geo/ (16 hex, named once after the series' first index)")
    parser.add_argument("--manifest", metavar="NAME",
                        help="--series: the manifest's file name in --dir (manifest-<16 hex>.json)")
    parser.add_argument("--new-series", action="store_true",
                        help="publish-geo --series: start a new series; the folder must be empty (an append omits this and goes into "
                             "the folder that holds its base's shards)")
    parser.add_argument("--fix-metadata", action="store_true",
                        help="publish-geo/publish-release: rewrite the metadata of objects already there with the right "
                             "bytes (bytes never change)")
    parser.add_argument("--release", help="publish-release: the release folder (named after its id; cardvision build-release)")
    parser.add_argument("--min-version", help="publish-release: the pointer's minimumExtensionVersion (x.y.z)")
    parser.add_argument("--max-version", help="publish-release: maximumExtensionVersion (exclusive); leave it out unless needed")
    parser.add_argument("--requires-webgpu", action="store_true",
                        help="publish-release: mark the release pointer with requiresWebGpu: true (WebGPU tier)")
    parser.add_argument("--legal", help="publish-release: LICENSE, NOTICE, PROVENANCE.md for this release "
                                        "(default: releases.legalDir)")
    parser.add_argument("--geometric", help="publish-release: the release's geometric settings file (index.path on this CDN)")
    parser.add_argument("--geo-manifest-sha256", help="publish-release: the SHA-256 of that index's manifest")
    parser.add_argument("--spatial", help="publish-release: the release's spatial.json settings file (index.path: spatial.bin)")
    parser.add_argument("--spatial-index", help="publish-release: optional path to spatial.bin (defaults to spatial.bin beside --spatial)")
    parser.add_argument("--set-pointer", action="store_true",
                        help="publish-release: write the pointer (and the data files' entries) into --config first")
    parser.add_argument("--verdict-r", help="publish-release: the update's VERDICT-R.json (cardvision refresh "
                                            "verdict replay); it must be a PASS that is not a rehearsal. Without --verdict-n it is "
                                            "accepted only when the candidate's catalog has no card id the live release's "
                                            "catalog lacks (checked after the live release is read, before any write). Needed with --config; "
                                            "without it, read the same way and recorded in the release index")
    parser.add_argument("--verdict-n", help="publish-release: the update's VERDICT-N.json (cardvision refresh "
                                            "verdict newcard), under the same rule; needed when the release adds cards")
    parser.add_argument("--no-refresh-gate", metavar="REASON",
                        help="publish-release, in place of the verdicts: why this release is not a gated card "
                             "refresh (a first release, new models); logged")
    parser.add_argument("--allow-settings-change", metavar="REASON",
                        help="publish/publish-release --config: allow a settings file that is behind the live config.json "
                             "(another release block, a live data file dropped or changed, a live namesOnly or "
                             "geometric: false undone): "
                             "a rollback or a deliberate switch; the reason is logged")
    parser.add_argument("--sessions", action="store_true", help="also start the ONNX Runtime sessions in Node (a new model)")
    parser.add_argument("--candidate", help="verify-release-live: a release id on the CDN, without a pointer")
    parser.add_argument("--config-url", help="verify-release-live: read the pointer from this config.json")
    parser.add_argument("--expect-id", help="verify-release-live: the id the pointer must name")


def run(args: argparse.Namespace) -> int:
    """Run one action; 0 done, 1 failed, 3 refused (nothing written)."""
    from cardvision.cdn.config import DEFAULT_CONFIG_PATH, Refused, load_cdn_config
    from cardvision.cdn.geo import geo_plan, geo_series_plan, publish_geo
    from cardvision.cdn.publish import plan_offline, plan_or_publish, publish_release
    from cardvision.cdn.target import load_env_file, r2_client, target_from_env
    from cardvision.cdn.verify import verify, verify_geo, verify_release_live

    args.command = args.action
    try:
        product = load_cdn_config(args.cdn_config or DEFAULT_CONFIG_PATH)
        if args.env_file:
            load_env_file(product, Path(args.env_file))
        if args.action == "verify":
            ids = None
            if args.catalog:
                from cardvision.cdn.art import catalog_card_ids
                ids = catalog_card_ids(args.catalog)
            return 1 if verify(product, target_from_env(product, need_secrets=False).public_base, args.samples,
                               card_ids=ids) else 0
        if args.action == "verify-release-live":
            base = target_from_env(product, need_secrets=False).public_base
            return 1 if verify_release_live(product, base, candidate=args.candidate, expect_id=args.expect_id,
                                            sessions=args.sessions, config_url=args.config_url) else 0
        if args.action == "publish-release":
            if not args.release:
                raise Refused("publish-release needs --release DIR")
            return publish_release(product, args, target_from_env(product))
        if args.action in ("publish-geo", "verify-geo"):
            if not product.geometric:
                raise Refused(f"{args.action}: this product has no geometric stage (cdn.config.json geometric: false)")
            if not args.dir:
                raise Refused(f"{args.action} needs --dir")
            if not args.series and (args.folder or args.manifest or args.new_series):
                raise Refused("--folder, --manifest and --new-series go with --series")
            if args.new_series and args.action != "publish-geo":
                raise Refused("--new-series is for publish-geo")
            if args.series:
                if not args.folder or not args.manifest:
                    raise Refused(f"{args.action} --series needs --folder and --manifest")
                folder, files = geo_series_plan(Path(args.dir), args.manifest, args.folder, args.expect_sha256 or "")
            else:
                folder, files = geo_plan(Path(args.dir), args.expect_sha256 or "")
            if args.action == "verify-geo":
                return 1 if verify_geo(product, target_from_env(product, need_secrets=False).public_base, folder, files) else 0
            t = target_from_env(product)
            print(f"target: bucket {t.bucket}, served at {t.public_base}; folder {folder}")
            return 1 if publish_geo(r2_client(t), t.bucket, folder, files, dry_run=args.dry_run, fix_metadata=args.fix_metadata,
                                           series=args.series, new_series=args.new_series) else 0
        if args.action == "plan" and args.offline:
            return plan_offline(product, args)
        return plan_or_publish(product, args, target_from_env(product))
    except Refused as e:
        print(f"REFUSED: {e}", file=sys.stderr)
        return 3


COMMANDS = {"cdn": (SUMMARY, add_arguments, run)}
