# SPDX-License-Identifier: Apache-2.0
"""The downloads that read a link: each stops at an overall deadline and a size cap, and a reply
cut off in the middle is reported like any other failed request. No test here reaches the
network: the servers are stand-ins that answer from memory, with a clock that moves by hand."""

from __future__ import annotations

import http.client
import importlib
import json
import types
import urllib.request

import pytest

from cardvision.bank import build as bank_build
from cardvision.composites import fetch as textures
from cardvision.core import body
from cardvision.import_catalog import importer
from cardvision.train_detector import model as detector_model

contact_sheet = importlib.import_module("cardvision.infer.contact_sheet")  # the package re-exports a function of that name
URL = "https://cards.example/art/a.png"


class Endless:
    """A response whose body never ends. Each read takes ``seconds`` on the test's clock, and a read
    with no size would never return, so it is a failure of the test."""

    def __init__(self, clock: list[float], seconds: float) -> None:
        self.clock, self.seconds = clock, seconds
        self.headers: dict[str, str] = {}

    def _chunk(self, size: int) -> bytes:
        assert size is not None and size >= 0, "an unbounded read of a body that never ends"
        self.clock[0] += self.seconds
        return b"x" * size

    def read(self, size: int = -1) -> bytes:
        return self._chunk(size)

    def read1(self, size: int = -1) -> bytes:
        return self._chunk(size)

    def __enter__(self) -> Endless:
        return self

    def __exit__(self, *exc) -> bool:
        return False


@pytest.fixture
def clock(monkeypatch) -> list[float]:
    now = [0.0]
    monkeypatch.setattr(body, "time", types.SimpleNamespace(monotonic=lambda: now[0]))
    return now


def serve(monkeypatch, response) -> None:
    monkeypatch.setattr(urllib.request, "urlopen", lambda *args, **kwargs: response)


# ---------------------------------------------------------------------- the deadline and the cap
def test_read_body_stops_at_the_deadline_and_at_the_cap(clock):
    with pytest.raises(body.BodyTooSlow, match="too slow"):
        body.read_body(Endless(clock, seconds=10.0), 10_000_000_000)
    clock[0] = 0.0
    assert len(body.read_body(Endless(clock, seconds=0.0), 1000)) == 1001   # one past the cap, never more
    with pytest.raises(body.BodyTooLarge, match="larger than 1000 bytes"):
        body.read_capped(Endless(clock, seconds=0.0), 1000)


def test_the_bank_build_does_not_read_art_without_end(clock, monkeypatch):
    serve(monkeypatch, Endless(clock, seconds=0.0))
    with pytest.raises(body.BodyTooLarge):
        bank_build.read_art(URL)
    serve(monkeypatch, Endless(clock, seconds=10.0))
    with pytest.raises(body.BodyTooSlow):
        bank_build.read_art(URL)


def test_the_contact_sheet_does_not_read_art_without_end(clock, monkeypatch):
    serve(monkeypatch, Endless(clock, seconds=0.0))
    with pytest.raises(body.BodyTooLarge):
        contact_sheet._fetch(URL, 10.0)
    serve(monkeypatch, Endless(clock, seconds=10.0))
    with pytest.raises(body.BodyTooSlow):
        contact_sheet._fetch(URL, 10.0)


def test_fetch_textures_gives_up_on_a_scan_that_never_finishes(clock, monkeypatch, tmp_path):
    serve(monkeypatch, Endless(clock, seconds=10.0))
    asset = {"source": "toy", "assetId": "slow", "category": "wood", "split": "train", "page": "https://example.invalid/a",
             "license": "CC0 1.0", "licenseUrl": "https://example.invalid/l", "bytes": 10_000_000_000,
             "sha256": "0" * 64, "url": "https://scans.example/slow.jpg"}
    index = tmp_path / "assets.json"
    index.write_text(json.dumps({"assets": [asset]}), encoding="utf-8")
    summary = textures.fetch_textures(index, tmp_path / "out", delay=0)
    assert [item["assetId"] for item in summary["failed"]] == ["slow"] and "too slow" in summary["failed"][0]["reason"]


def test_the_catalog_importer_gives_up_on_an_image_that_never_finishes(clock, monkeypatch):
    downloader = importer._Downloader(importer.ImportOptions(game="toy"), importer.ImportReport(), lambda seconds: None)
    downloader.opener = types.SimpleNamespace(open=lambda request, timeout=None: Endless(clock, seconds=10.0))
    with pytest.raises(importer._Failure, match="too slow"):
        downloader.fetch("https://cards.example/a.png")
    downloader.opener = types.SimpleNamespace(open=lambda request, timeout=None: Endless(clock, seconds=0.0))
    with pytest.raises(importer._Failure, match="larger than"):
        downloader.fetch("https://cards.example/a.png")


# ---------------------------------------------------------------------- a reply cut off
def cut_off(*args, **kwargs):
    raise http.client.IncompleteRead(b"partial", 100)


def test_fetch_textures_lists_a_cut_off_scan_as_failed(monkeypatch, tmp_path):
    monkeypatch.setattr(urllib.request, "urlopen", cut_off)
    asset = {"source": "toy", "assetId": "cut", "category": "wood", "split": "train", "page": "https://example.invalid/a",
             "license": "CC0 1.0", "licenseUrl": "https://example.invalid/l", "bytes": 100,
             "sha256": "0" * 64, "url": "https://scans.example/cut.jpg"}
    index = tmp_path / "assets.json"
    index.write_text(json.dumps({"assets": [asset]}), encoding="utf-8")
    summary = textures.fetch_textures(index, tmp_path / "out", delay=0)
    assert [item["assetId"] for item in summary["failed"]] == ["cut"] and "IncompleteRead" in summary["failed"][0]["reason"]


def test_a_cut_off_download_of_the_pretrained_weights_is_an_init_error_and_leaves_no_part_file(monkeypatch, tmp_path):
    monkeypatch.setattr(urllib.request, "urlopen", cut_off)
    target = tmp_path / "yolox_nano.pth"
    with pytest.raises(detector_model.InitError, match="could not download"):
        detector_model.fetch_pretrained(download=True, path=target)
    assert list(tmp_path.iterdir()) == []


def test_a_body_that_ends_before_its_promised_length_is_an_incomplete_read():
    import socket
    import threading

    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(1)

    def answer() -> None:
        connection, _ = server.accept()
        connection.recv(65536)
        connection.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n" + b"x" * 5000)
        connection.close()

    thread = threading.Thread(target=answer, daemon=True)
    thread.start()
    with urllib.request.urlopen(f"http://127.0.0.1:{server.getsockname()[1]}/a.png", timeout=5) as response:
        with pytest.raises(http.client.IncompleteRead):
            body.read_capped(response, 50_000_000)
    thread.join(timeout=5)
    server.close()
