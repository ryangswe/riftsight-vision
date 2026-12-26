# SPDX-License-Identifier: Apache-2.0
"""The released weight files of this repository: what each is called, how large it is and
its SHA-256. ``cardvision fetch-weights`` checks every download against this table, and a test
holds it equal to the table in ``docs/release-files.md``.

Default assets are the universal zero-shot v0.20.0 weights (``universal_dinov2_s_spatial.onnx``,
4-corner quad YOLOX-S int8w, and 4-corner quad YOLOX-Nano fp16w). The legacy v0.1.0 Riftbound
bundle (``201478a00d6ef6ba``) stays pinned under ``LEGACY_*`` for ``fetch-weights --release v0.1.0``.
"""

from __future__ import annotations

from typing import NamedTuple

RELEASE_TAG = "v0.20.0"
MODEL_RELEASE_ID = "universal-v0.20.0"
BASE_URL = "https://github.com/ryangswe/tabletopcv/releases/download/v0.20.0/"

UNIVERSAL_RECOGNIZER_NAME = "universal_dinov2_s_spatial.onnx"
UNIVERSAL_DETECTOR_NAME = "yolox_s_quad_v3_960x544-int8w.onnx"
UNIVERSAL_DETECTOR_NANO_NAME = "yolox_nano_quad_v3_640x384-fp16w.onnx"
UNIVERSAL_ACCEPT: dict[str, object] = {"tau": 0.56, "delta": 0.05, "rotationRetry": True}


class Asset(NamedTuple):
    name: str
    bytes: int
    sha256: str


# SHA256SUMS lists the ONNX weight files in the form ``shasum -c`` reads.
SUMS_NAME = "SHA256SUMS"
ASSETS: tuple[Asset, ...] = (
    Asset(UNIVERSAL_RECOGNIZER_NAME, 22331558, "bd3415e78207d38d8144239aa5b9eb445e1c5d124a600b6f62618d4540ed2e06"),
    Asset(UNIVERSAL_DETECTOR_NAME, 9117668, "ff70a77cf4422baf2eff77f7d927f8315b116185003079d4ed58286451c32f03"),
    Asset(UNIVERSAL_DETECTOR_NANO_NAME, 1927509, "6964140bbabac250b97b87d1cd62c488749675505de6a0f70bc63bac09b797ae"),
    Asset(SUMS_NAME, 303, "f0f937afb7d295690b57ae21661a232715373b8a2e11c46fd956e90cbefc461f"),
)

# Legacy v0.1.0 Riftbound-specific bundle (MobileNetV3-Small + AABB YOLOX-Nano).
LEGACY_RELEASE_TAG = "v0.1.0"
LEGACY_MODEL_RELEASE_ID = "201478a00d6ef6ba"
LEGACY_BASE_URL = "https://github.com/ryangswe/tabletopcv/releases/download/v0.1.0/"
LEGACY_ASSETS: tuple[Asset, ...] = (
    Asset("release.json", 2601, "5054fc41bc3d85a66d934e494ef9f114a7b27ac08eca0a6328c95750428e0a73"),
    Asset("detector.onnx", 3701029, "dd9dc32b74756d83316bf8347784f09fad69d6f54c55384c1d093cb312727185"),
    Asset("recognizer.onnx", 4015458, "a65ee03103893c39f8a0bbde9b3d18b8540130205df7883c4467b2673c47fd3b"),
    Asset("bank.json", 628787, "8dd173a237a19bcd86c52b3cdb88b54f726e690c1d9e19f1bec6d75e63ce969e"),
    Asset("identity-groups.json", 20029, "1c4cf595abc76aa71a338e4ca16344f7a652b8023416d7cd57a1555148cefc61"),
    Asset("catalog.json", 163727, "75e563c8aa39cda85e6f24b683dbb1311cc7c4c18d809df2808a5f36fbfc855d"),
    Asset("accept.json", 57, "b3a3ec47fcfdaafc0923707218eeb056684e5b1407611a6e716c47fdb8b26dc3"),
    Asset(SUMS_NAME, 561, "c8e5555b2aa6d11dbd78962e2502eac010ead82804c78233d9f5699f91d5b126"),
)
