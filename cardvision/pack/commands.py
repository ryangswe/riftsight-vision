# SPDX-License-Identifier: Apache-2.0
"""The ``tabletopcv pack`` subcommand: build and verify portable Game Pack v1 bundles.

::

    tabletopcv pack build --release DIR --out DIR [--base-url https://host/prefix/]
                          [--pack-id SLUG] [--display-name NAME] [--short-name NAME]
                          [--version VER] [--card-format standard|japanese]
                          [--language CODE] [--model-profile PROFILE]
                          [--twitch-category NAME] [--youtube-pattern TEXT]
                          [--homepage https://...] [--license SPDX]
                          [--spatial FILE] [--overwrite] [--json]
    tabletopcv pack verify TARGET [--model-profile PROFILE] [--expected-pack-id SLUG]
                           [--allow-opt-in-art] [--manifest-only] [--no-cors-check] [--json]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

SUMMARY = "Build and verify portable TabletopCV Game Pack v1 bundles."


def add_arguments(parser: argparse.ArgumentParser) -> None:
    """Declare ``pack build`` and ``pack verify`` subparsers."""
    sub = parser.add_subparsers(dest="pack_action", metavar="ACTION")

    build_p = sub.add_parser(
        "build",
        help="Convert a try or release folder into a portable tabletopcv-pack.json folder.",
        description="Convert a try or release folder into a portable tabletopcv-pack.json folder.",
    )
    build_p.add_argument(
        "--release",
        required=True,
        type=Path,
        metavar="DIR",
        help="release folder (containing release.json) or tabletopcv try output folder",
    )
    build_p.add_argument(
        "--out",
        required=True,
        type=Path,
        metavar="DIR",
        help="destination folder for tabletopcv-pack.json and copied catalog/bank/spatial files",
    )
    build_p.add_argument(
        "--base-url",
        metavar="HTTPS_URL",
        help="optional HTTPS base URL for a hosted remote pack (omit for a local folder pack)",
    )
    build_p.add_argument("--pack-id", metavar="SLUG", help="stable lowercase pack slug (default: slugified game name)")
    build_p.add_argument("--display-name", metavar="NAME", help="human-readable game name shown on install cards")
    build_p.add_argument("--short-name", metavar="NAME", help="short badge label (max 24 chars)")
    build_p.add_argument("--version", metavar="VER", help="pack version string (default: 1.0.0+<release id>)")
    build_p.add_argument(
        "--card-format",
        choices=("standard", "japanese"),
        default="standard",
        help="physical card aspect format (default: standard)",
    )
    build_p.add_argument(
        "--language",
        action="append",
        dest="languages",
        metavar="CODE",
        help="BCP-47 language tag included in this pack (repeatable; default: release locale)",
    )
    build_p.add_argument(
        "--model-profile",
        metavar="PROFILE",
        help="target universal model profile key (default: inferred from recognizer, e.g. universal-v0.20)",
    )
    build_p.add_argument(
        "--twitch-category",
        action="append",
        dest="twitch_categories",
        default=[],
        metavar="NAME",
        help="Twitch category substring matcher (repeatable; max 10 total matchers, min 4 chars)",
    )
    build_p.add_argument(
        "--youtube-pattern",
        action="append",
        dest="youtube_patterns",
        default=[],
        metavar="TEXT",
        help="YouTube title substring matcher (repeatable; max 10 total matchers, min 4 chars)",
    )
    build_p.add_argument("--homepage", metavar="HTTPS_URL", help="optional HTTPS project homepage URL")
    build_p.add_argument("--license", dest="license_id", default="Apache-2.0", metavar="SPDX", help="pack data license (default: Apache-2.0)")
    build_p.add_argument("--spatial", type=Path, metavar="FILE", help="optional explicit spatial.bin file")
    build_p.add_argument("--overwrite", action="store_true", help="replace an existing tabletopcv-pack.json in --out")
    build_p.add_argument("--json", action="store_true", help="print machine-readable JSON output")

    verify_p = sub.add_parser(
        "verify",
        help="Validate a local pack folder or live HTTPS tabletopcv-pack.json URL.",
        description="Validate a local pack folder or live HTTPS tabletopcv-pack.json URL.",
    )
    verify_p.add_argument(
        "target",
        metavar="PATH_OR_HTTPS_URL",
        help="local pack folder, local tabletopcv-pack.json file, or live https:// URL",
    )
    verify_p.add_argument(
        "--model-profile",
        metavar="PROFILE",
        help="require and verify a specific modelProfile entry (default: verify every bank entry)",
    )
    verify_p.add_argument(
        "--expected-pack-id",
        metavar="SLUG",
        help="fail with PACK_ID_SPOOF if the manifest packId does not match this slug",
    )
    verify_p.add_argument(
        "--allow-opt-in-art",
        action="store_true",
        help='allow reserved opt-in art modes beyond "namesOnly"',
    )
    verify_p.add_argument(
        "--manifest-only",
        action="store_true",
        help="local targets only: validate tabletopcv-pack.json schema/URLs without reading local asset files",
    )
    verify_p.add_argument(
        "--no-cors-check",
        action="store_true",
        help="remote targets only: skip requiring Access-Control-Allow-Origin: * on responses",
    )
    verify_p.add_argument("--json", action="store_true", help="print machine-readable JSON output")


def run(args: argparse.Namespace) -> int:
    """Execute ``pack build`` or ``pack verify``; returns process exit code."""
    action = getattr(args, "pack_action", None)
    if action is None:
        print("usage: tabletopcv pack {build,verify} ...", file=sys.stderr)
        return 2

    if action == "build":
        from cardvision.pack.build import build_pack
        from cardvision.pack.schema import PackError, pack_origins

        try:
            built = build_pack(
                args.release,
                args.out,
                base_url=args.base_url,
                pack_id=args.pack_id,
                display_name=args.display_name,
                short_name=args.short_name,
                version=args.version,
                card_format=args.card_format,
                languages=args.languages,
                model_profile=args.model_profile,
                twitch_categories=args.twitch_categories,
                youtube_title_patterns=args.youtube_patterns,
                homepage=args.homepage,
                license_id=args.license_id,
                spatial_path=args.spatial,
                overwrite=args.overwrite,
            )
        except PackError as err:
            if args.json:
                print(json.dumps({"ok": False, "issues": [i.to_json() for i in err.issues]}, indent=2))
            else:
                print("tabletopcv pack build: failed", file=sys.stderr)
                for issue in err.issues:
                    print(f"  [{issue.code}] {issue.path}: {issue.message}", file=sys.stderr)
            return 1

        if args.json:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "manifestPath": str(built.manifest_path),
                        "packId": built.manifest["packId"],
                        "copiedFiles": list(built.copied_files),
                        "origins": list(pack_origins(built.manifest)),
                    },
                    indent=2,
                )
            )
        else:
            mode = "remote" if args.base_url else "local"
            print(f"wrote {built.manifest_path} ({built.manifest['packId']}, {mode} pack)")
        return 0

    if action == "verify":
        from cardvision.pack.verify import verify_local_pack, verify_remote_pack

        target_str: str = args.target
        is_remote = target_str.startswith(("https://", "http://"))
        if is_remote:
            report = verify_remote_pack(
                target_str,
                expected_pack_id=args.expected_pack_id,
                model_profile=args.model_profile,
                allow_opt_in_art=args.allow_opt_in_art,
                require_cors=not args.no_cors_check,
            )
        else:
            report = verify_local_pack(
                Path(target_str),
                expected_pack_id=args.expected_pack_id,
                model_profile=args.model_profile,
                allow_opt_in_art=args.allow_opt_in_art,
                manifest_only=args.manifest_only,
            )

        if args.json:
            print(json.dumps(report.to_json(), indent=2))
        elif report.ok:
            profiles = ", ".join(report.checked_profiles) or "none"
            print(f"OK: {report.pack_id} ({report.mode} pack, profiles: {profiles})")
        else:
            print(f"FAILED: {report.target}", file=sys.stderr)
            for issue in report.issues:
                print(f"  [{issue.code}] {issue.path}: {issue.message}", file=sys.stderr)
        return 0 if report.ok else 1

    return 2


COMMANDS = {"pack": (SUMMARY, add_arguments, run)}
