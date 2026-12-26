# SPDX-License-Identifier: Apache-2.0
"""Housekeeping checks on the source tree and the shared constants."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from cardvision.core import constants

ROOT = Path(__file__).resolve().parents[1]
IDENTIFIER = "SPDX-License-Identifier: Apache-2.0"
HEADER = f"# {IDENTIFIER}"

# The folders whose files carry the license line, and how each kind of file writes it. JSON and
# CSV have no comments, so data files cannot carry one; any other kind of file has to be listed here.
LICENSED_FOLDERS = ("cardvision", "tests", "labeler", "games", "data", "examples", "browser", "docs", "playbooks", ".github")
SLASHES = f"// {IDENTIFIER}"
LICENSE_LINE = {
    ".py": HEADER, ".toml": HEADER, ".txt": HEADER, ".yml": HEADER, ".yaml": HEADER, ".cff": HEADER,
    ".js": SLASHES, ".mjs": SLASHES, ".ts": SLASHES, ".mts": SLASHES,
    ".css": f"/* {IDENTIFIER} */",
    ".md": f"<!-- {IDENTIFIER} -->",
    ".html": f"<!-- {IDENTIFIER} -->",
}
# The banner holds the RiftSight logo, which TRADEMARK.md keeps out of the license.
LICENSE_LINE_BY_NAME = {".gitignore": HEADER,
                        "banner.svg": "<!-- The RiftSight name and logo are not licensed by this repository: see TRADEMARK.md. -->"}
WITHOUT_COMMENTS = {".json", ".jsonl", ".csv"}
# Never scanned: caches, the packages npm installs under browser/, the build it writes there, and
# the OpenCV.js that browser/scripts/build-opencv.mjs writes to browser/vendor/.
NOT_SOURCE = {"__pycache__", ".pytest_cache", "node_modules", "dist", "vendor"}


def is_source(path: Path, root: Path = ROOT) -> bool:
    """Whether a file under ``root`` is one of the repository's own: no cache, installed
    package or build output on its way from the root."""
    return (path.is_file() and not NOT_SOURCE & set(path.relative_to(root).parts) and path.suffix != ".pyc"
            and path.name != ".DS_Store")


def license_line(path: Path) -> str | None:
    """The first-line comment a file must carry, or ``None`` for a kind of file with no rule."""
    return LICENSE_LINE_BY_NAME.get(path.name, LICENSE_LINE.get(path.suffix))


def python_files() -> list[Path]:
    return sorted(path for folder in ("cardvision", "tests", "labeler", "examples") for path in (ROOT / folder).rglob("*.py")
                  if is_source(path))


def licensed_files(root: Path = ROOT) -> list[Path]:
    """Every file of the licensed folders, and the files at the top of the repository."""
    inside = [path for folder in LICENSED_FOLDERS for path in (root / folder).rglob("*") if is_source(path, root)]
    top = [path for path in root.iterdir() if path.is_file() and license_line(path) is not None]
    return sorted([*inside, *top])


@pytest.mark.maintainer
def test_every_source_file_starts_with_the_license_identifier():
    files = python_files()
    assert files and {"labeler", "examples"} <= {path.parent.name for path in files}
    missing = [str(path.relative_to(ROOT)) for path in files
               if path.read_text(encoding="utf-8").splitlines()[:1] != [HEADER]]
    assert missing == []


@pytest.mark.maintainer
def test_every_file_of_the_licensed_folders_carries_the_license_line():
    """Python, TOML, YAML and text files, scripts in JavaScript and TypeScript, style sheets,
    pages and every Markdown page start with the identifier, written as that kind of file
    writes a comment. An HTML page keeps its doctype first and the identifier second. This
    covers the package, the tests, the labeling tool, the browser runtime under ``browser/``,
    the documents under ``docs/`` and the workflows and templates under ``.github/``."""
    files = licensed_files()
    seen = {path.suffix for path in files}
    assert {".py", ".toml", ".js", ".mjs", ".ts", ".css", ".md", ".html", ".yml", ".json"} <= seen
    unknown = sorted(str(path.relative_to(ROOT)) for path in files
                     if license_line(path) is None and path.suffix not in WITHOUT_COMMENTS)
    assert unknown == [], "a kind of file with no rule here"
    missing = []
    for path in files:
        if path.suffix in WITHOUT_COMMENTS:
            continue
        lines = path.read_text(encoding="utf-8").splitlines()
        first = lines[1:2] if path.suffix == ".html" else lines[:1]
        if first != [license_line(path)]:
            missing.append(str(path.relative_to(ROOT)))
    assert missing == []
    folders = {path.relative_to(ROOT).parts[0] for path in files if len(path.relative_to(ROOT).parts) > 1}
    assert folders == set(LICENSED_FOLDERS)
    names = {str(path.relative_to(ROOT)) for path in files}
    assert {"browser/src/pipeline.ts", "browser/scripts/build.mjs", "browser/examples/score-headless.mjs",
            "browser/demo/index.html", "browser/demo/demo.css",
            "browser/.gitignore", "docs/how-it-works.md", ".github/workflows/tests.yml", ".github/PULL_REQUEST_TEMPLATE.md",
            ".gitignore", "README.md"} <= names


@pytest.mark.maintainer
def test_installed_packages_and_build_output_are_never_scanned(tmp_path):
    """``browser/node_modules`` and ``browser/dist`` hold other people's files and generated
    ones. They are left out wherever they lie, and every other file of a licensed folder is in."""
    for name in ("browser/src/own.ts", "browser/scripts/own.mjs", "browser/node_modules/other/index.js",
                 "browser/node_modules/other/dist/index.mts", "browser/dist/cardvision.js", "browser/dist/demo/index.html",
                 "browser/test/__pycache__/x.py", "docs/page.md", ".github/workflows/check.yml", "top.md", "top.bin"):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_text("", encoding="utf-8")
    found = [str(path.relative_to(tmp_path)) for path in licensed_files(tmp_path)]
    assert found == [".github/workflows/check.yml", "browser/scripts/own.mjs", "browser/src/own.ts", "docs/page.md", "top.md"]
    assert [license_line(Path(name)) for name in ("a.ts", "a.mts", "a.mjs", "a.js", "a.yml")] == [SLASHES] * 4 + [HEADER]
    assert license_line(Path("a.css")) == f"/* {IDENTIFIER} */" and license_line(Path("a.html")) == f"<!-- {IDENTIFIER} -->"
    assert license_line(Path("browser/.gitignore")) == HEADER and license_line(Path("a.json")) is None


def test_the_package_s_data_files_are_declared_for_the_wheel():
    """Every file inside the package that is not Python is named under package-data, so that a
    wheel carries it; a file added without a declaration would be left out silently."""
    try:
        import tomllib
    except ImportError:
        import pytest

        tomllib = pytest.importorskip("tomli")
    declared = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["setuptools"]["package-data"]
    named = {(package, name) for package, names in declared.items() for name in names}
    found = {(".".join(path.parent.relative_to(ROOT).parts), path.name) for path in (ROOT / "cardvision").rglob("*")
             if is_source(path) and path.suffix != ".py"}
    assert named == found and len(found) == 4
    from importlib import resources

    for package, name in sorted(named):
        assert resources.files(package).joinpath(name).is_file(), (package, name)


def test_every_file_the_notice_names_is_packaged_with_it():
    """The wheel and the source archive carry the license files. NOTICE sends the reader to other
    files at the top of the repository; each must be packaged beside it, or the reference dangles."""
    try:
        import tomllib
    except ImportError:
        import pytest

        tomllib = pytest.importorskip("tomli")
    packaged = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["license-files"]
    named = {word for word in re.findall(r"[A-Z][A-Z-]*(?:\.md)?", (ROOT / "NOTICE").read_text(encoding="utf-8"))
             if (ROOT / word).is_file()}
    assert {"LICENSE", "PROVENANCE.md", "TRADEMARK.md"} <= named
    assert named | {"NOTICE", "LICENSE-DATA"} <= set(packaged), sorted(named - set(packaged))
    assert all((ROOT / name).is_file() for name in packaged)


def test_the_source_archive_leaves_the_tests_out():
    """setuptools adds tests/test*.py to a source archive by default, without the helpers they
    import; MANIFEST.in prunes the folder so that no half of it ships."""
    lines = [line.strip() for line in (ROOT / "MANIFEST.in").read_text(encoding="utf-8").splitlines()]
    assert "prune tests" in lines
    assert not [line for line in lines if line and not line.startswith("#") and line != "prune tests"]


def test_the_docs_give_each_manifest_s_current_sha256():
    """The data card and PROVENANCE.md give each published manifest's SHA-256. A manifest that
    changes without its hash changing there would leave a hash nobody can match."""
    import hashlib

    manifests = sorted((ROOT / "data").glob("riftbound-*.manifest.jsonl"))
    assert len(manifests) == 3
    for doc in ("docs/data-card.md", "PROVENANCE.md"):
        text = (ROOT / doc).read_text(encoding="utf-8")
        given = dict(re.findall(r"`(data/riftbound-[a-z]+\.manifest\.jsonl)`[^`]*`([0-9a-f]{64})`", text))
        actual = {f"data/{path.name}": hashlib.sha256(path.read_bytes()).hexdigest() for path in manifests}
        assert given == actual, doc


# An install command that names this package by name, as the package index holds it: "pip
# install", any options, then the name with or without a quote. The pattern is written so that
# this file does not contain what it looks for.
INSTALL_BY_NAME = re.compile(r"pip3?\s+install\s+(?:-\S+\s+)*[\"']?(?:tabletop" + r"cv|card" + "vision)", re.IGNORECASE)
# What such a command must name: exactly this package, its extras if any, a version if any.
REQUIREMENT = re.compile(r"pip3?\s+install\s+(?:-\S+\s+)*(?P<quote>[\"']?)(?:tabletop" + r"cv|card" + "vision)"
                         + r"(?:\[(?P<extras>[^\]]*)\])?(?:(?:===?|[<>!~]=|[<>])[0-9A-Za-z][0-9A-Za-z.*+!]*(?:,(?:===?|[<>!~]=|[<>])[0-9A-Za-z][0-9A-Za-z.*+!]*)*)?"
                         + r"(?P=quote)(?=\s|$|[`),.;])", re.IGNORECASE)
NOT_SCANNED = {"__pycache__", "build", "dist", "venv", "node_modules"}
TEXT_SUFFIXES = {".py", ".md", ".toml", ".txt", ".yml", ".yaml", ".json", ".jsonl", ".js", ".css", ".html", ".cff", ".cfg", ".csv", ""}


def text_files() -> list[Path]:
    """Every text file of the repository: the folders git would track, hidden folders left out
    except the workflows, and no environment or build output."""
    found = []
    for path in ROOT.rglob("*"):
        folders = path.relative_to(ROOT).parts[:-1]
        if any(part in NOT_SCANNED or part.endswith(".egg-info") or (part.startswith(".") and part != ".github")
               for part in folders):
            continue
        if path.is_file() and path.suffix in TEXT_SUFFIXES and path.name != ".DS_Store":
            found.append(path)
    return sorted(found)


def install_by_name_problem(line: str, extras: set[str]) -> str | None:
    """Why an install-by-name command in ``line`` would not install this package as written."""
    match = REQUIREMENT.search(line)
    if match is None:
        return "it does not name exactly this package (with its extras and a version, if any)"
    named = {extra.strip() for extra in (match["extras"] or "").split(",") if extra.strip()}
    if match["extras"] is not None and not named:
        return "its extras are empty"
    unknown = sorted(named - extras)
    return f"no such extra: {', '.join(unknown)}" if unknown else None


@pytest.mark.maintainer
def test_every_install_by_name_names_the_package_and_its_real_extras():
    """The package is on the package index as this name from 0.4.0, so a page may say to install
    it by name. An instruction that does must name exactly this package, and only extras that
    pyproject.toml declares: a misspelled extra installs the package without what it was asked
    for, with only a warning, and another name could install somebody else's package."""
    try:
        import tomllib
    except ImportError:
        import pytest

        tomllib = pytest.importorskip("tomli")

    extras = set(tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["optional-dependencies"])
    assert {"cdn", "video", "download", "train"} <= extras
    for name in ("tabletopcv", "cardvision"):
        for right in (f"python -m pip install {name}", f'python -m pip install "{name}[cdn]"', f"pip install {name}==1.2.3",
                      f'python -m pip install "{name}[cdn]>=0.5.0rc1"', f"pip install '{name}>=0.4,<1'",
                      f"pip3 install -U '{name}[video,download]'", f"`python -m pip install {name}` installs them"):
            assert INSTALL_BY_NAME.search(right) and install_by_name_problem(right, extras) is None, right
        for wrong in (f'pip install "{name}[videos]"', f"pip install {name}-tools", f"pip install '{name}[cdn,trian]'",
                      f'pip install "{name}[]"', f"pip install {name}x"):
            assert INSTALL_BY_NAME.search(wrong) and install_by_name_problem(wrong, extras), wrong
    for checkout in ('python -m pip install -e ".[video]"', "python -m pip install --no-deps -e .",
                     "python -m pip install -r requirements-lock.txt"):
        assert not INSTALL_BY_NAME.search(checkout), checkout
    files = text_files()
    names = {str(path.relative_to(ROOT)) for path in files}
    assert {"README.md", "AGENTS.md", "data/README.md", "docs/adapt-your-game.md", "cardvision/infer/frames.py",
            ".github/workflows/tests.yml", "tests/test_repository.py"} <= names
    found, problems = [], []
    for path in files:
        for number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), start=1):
            if INSTALL_BY_NAME.search(line):
                found.append(str(path.relative_to(ROOT)))
                problem = install_by_name_problem(line, extras)
                if problem:
                    problems.append(f"{path.relative_to(ROOT)}:{number}: {problem}")
    assert problems == []
    assert {"README.md", "docs/cdn.md"} <= set(found), "the pages that say to install by name were not scanned"


def test_core_imports_nothing_from_the_rest_of_the_package():
    for path in (ROOT / "cardvision" / "core").glob("*.py"):
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith(("import cardvision", "from cardvision")):
                assert line.startswith("from cardvision.core"), f"{path.name}: {line}"


def test_detector_constants():
    assert constants.DETECTOR_FACE_CLASS == 0
    assert constants.DETECTOR_BACK_CLASS == 1
    assert constants.DETECTOR_MIN_CROP_PX == 24


def _locked(name: str) -> dict[str, str]:
    lines = (ROOT / name).read_text(encoding="utf-8").splitlines()
    assert lines[0] == HEADER
    # A pin may carry its files' hashes on continuation lines (`name==version \`, then
    # `    --hash=sha256:…`); the pin is the first part.
    text = "\n".join(line for line in lines if not line.startswith("#")).replace(" \\\n", " ")
    pins = [line.split(" --hash=", 1)[0].strip() for line in text.splitlines() if line.strip()]
    assert all("==" in line for line in pins), "only exact versions; anything else is explained in a comment"
    # A package may be pinned twice, each line with a Python version marker (see the comment above
    # it); the value then holds both pins, so the two files still have to agree line for line.
    locked: dict[str, str] = {}
    for line in pins:
        requirement, _, marker = line.partition(";")
        name, version = requirement.strip().split("==")
        if marker.strip():
            version = f"{version}; {marker.strip()}"
            locked[name] = f"{locked[name]} | {version}" if name in locked else version
        else:
            assert name not in locked, f"{name} is pinned twice without a marker"
            locked[name] = version
    return locked


def test_the_lock_files_agree_with_each_other_and_with_the_package():
    base, train = _locked("requirements-lock.txt"), _locked("requirements-lock-train.txt")
    # The training environment is the base one and more: no shared package at two versions.
    assert {name: train.get(name) for name in base} == base
    assert {"numpy", "onnxruntime", "pillow", "pytest", "onnx"} <= set(base)
    # The base environment has OpenCV and jsonschema, so no test is skipped for want of a Python
    # package other than PyTorch. (The check against the browser runtime needs Node, not a package.)
    assert {"opencv-python-headless", "jsonschema"} <= set(base)
    assert not {"torch", "torchvision", "safetensors"} & set(base)
    assert {"torch", "torchvision", "safetensors", "opencv-python-headless", "pycocotools"} <= set(train)
    # YOLOX is installed in a step of its own, stated in a comment with the verified revision.
    from cardvision.export.detector import YOLOX_INSTALL, YOLOX_REVISION

    text = (ROOT / "requirements-lock-train.txt").read_text(encoding="utf-8")
    assert "yolox" not in {name.lower() for name in train}
    assert f"python -m {YOLOX_INSTALL}" in text and YOLOX_REVISION in text


def test_onnx_runtime_below_python_3_14_keeps_its_intel_mac_builds():
    # ONNX Runtime 1.24 and later publish no Intel or macOS 13 builds, so the line for Python 3.11 to
    # 3.13 stays on 1.23 whatever an automated update does to the 3.14 line.
    for name in ("requirements-lock.txt", "requirements-lock-train.txt"):
        text = (ROOT / name).read_text(encoding="utf-8")
        assert re.search(r'^onnxruntime==1\.23\.\d+ ; python_version < "3\.14"', text, re.MULTILINE), name


def test_dependabot_does_not_offer_the_onnx_runtime_that_drops_intel_macs():
    text = (ROOT / ".github/dependabot.yml").read_text(encoding="utf-8")
    assert re.search(r'dependency-name: onnxruntime\n\s+versions: \[">=1\.24"\]', text)


def test_the_training_job_runs_every_test_file_that_needs_pytorch():
    workflow = (ROOT / ".github/workflows/tests.yml").read_text(encoding="utf-8")
    chosen = re.search(r"files=\$\(grep -lE '([^']+)' tests/test_\*\.py\)", workflow).group(1)
    # Wider than the job's search, which reads one line at a time: a file that asks in a form the
    # search would miss fails here, and does not go on being skipped unnoticed.
    package = r"(?:torch|torchvision|yolox)\b"
    needs = rf"^\s*import\s+(?:[\w.]+\s*,\s*)*{package}|^\s*from\s+{package}|importorskip\(\s*[\"']{package}"
    files = {path.name: path.read_text(encoding="utf-8") for path in (ROOT / "tests").glob("test_*.py")}
    needing = {name for name, text in files.items() if re.search(needs, text, re.MULTILINE)}
    assert "test_train_recognizer_loop.py" in needing
    assert needing <= {name for name, text in files.items() if any(re.search(chosen, line) for line in text.splitlines())}


def test_the_base_lock_and_the_publish_and_lint_tools_are_pinned_by_hash():
    """pip checks every downloaded file against these hashes; with hashes in a file it asks for one
    on every pin, so a pin without one would fail the install rather than go unchecked."""
    for name in ("requirements-lock.txt", "requirements-publish.txt", "requirements-lint.txt"):
        text = (ROOT / name).read_text(encoding="utf-8")
        body = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
        pins = [chunk for chunk in body.replace(" \\\n", " ").splitlines() if chunk.strip()]
        assert pins and all(re.search(r"==\S+(\s+;[^\\]*?)?(\s+--hash=sha256:[0-9a-f]{64})+\s*$", pin) for pin in pins), name
    publish = (ROOT / ".github/workflows/publish.yml").read_text(encoding="utf-8")
    assert "python -m pip install --require-hashes -r requirements-publish.txt" in publish
    assert "pip install --upgrade" not in publish
    tests = (ROOT / ".github/workflows/tests.yml").read_text(encoding="utf-8")
    assert "python -m pip install --require-hashes -r requirements-lint.txt" in tests


def test_the_dev_extra_can_run_every_test_that_needs_no_pytorch():
    """The ``dev`` extra names the video extra's package and jsonschema, the two things tests
    ask for (``pytest.importorskip``) beside PyTorch and the packages installed with it."""
    try:
        import tomllib
    except ImportError:
        import pytest

        tomllib = pytest.importorskip("tomli")
    extras = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["optional-dependencies"]

    def names(extra: str) -> set[str]:
        return {re.split(r"[<>=!~; ]", requirement, maxsplit=1)[0] for requirement in extras[extra]}

    assert names("video") == {"opencv-python-headless"} and names("video") <= names("dev")
    # The optional geometric stage needs OpenCV alone, and the tests have it through "dev".
    assert names("geometric") == {"opencv-python-headless"} and names("geometric") <= names("dev")
    # pytest-xdist runs the tests on every core (tests.yml); a plain "python -m pytest" needs it not.
    assert names("dev") == {"pytest", "pytest-xdist", "onnx", "opencv-python-headless", "jsonschema"}
    assert not {"torch", "torchvision", "safetensors"} & names("dev")
    # What the tests may skip for: these modules only. cv2 and jsonschema come with "dev"; the
    # rest come with "train" (tomli stands in for tomllib on Python 3.10) and with YOLOX.
    asked = set()
    for path in (ROOT / "tests").glob("*.py"):
        asked |= set(re.findall(r"importorskip\(\"([a-z0-9_]+)", path.read_text(encoding="utf-8")))
    assert asked == {"cv2", "jsonschema", "onnx", "safetensors", "tomli", "torch", "torchvision", "yolox"}


THEME_FILES = ("labeler/theme.css", "browser/demo/theme.css")


def shared_theme(text: str) -> list[tuple[str, str]]:
    """The properties of a theme file's first ``:root`` block, in order, as (name, value)."""
    block = re.search(r":root\s*\{(.*?)\}", text, re.S)
    assert block, "no :root block"
    body = re.sub(r"/\*.*?\*/", "", block.group(1), flags=re.S)
    return [(name.strip(), " ".join(value.split())) for name, value in
            (declaration.split(":", 1) for declaration in body.split(";") if declaration.strip())]


def test_the_tools_share_one_set_of_theme_values():
    # The labeling tool takes no build step and the browser pages are bundled apart from it, so
    # each carries its own theme file. Their first blocks are the shared look and must not drift.
    labeler, demo = (shared_theme((ROOT / name).read_text(encoding="utf-8")) for name in THEME_FILES)
    assert labeler and labeler == demo
    assert all(name.startswith("--") for name, _ in labeler)


def test_shared_theme_reads_the_first_block_only():
    text = ":root {\n  --a: 1px; /* note */\n  --b: linear-gradient(1deg, #000,\n    #fff);\n}\n:root { --c: 2px; }\n"
    assert shared_theme(text) == [("--a", "1px"), ("--b", "linear-gradient(1deg, #000, #fff)")]


def test_the_release_files_table_equals_the_pins_in_code():
    """``fetch-weights`` checks downloads against ``cardvision/release_assets.py``; the tables in
    ``docs/release-files.md`` must give the same files and hashes (for both universal v0.20.0 and
    legacy v0.1.0), and the download block the same address and file list."""
    from cardvision import release_assets

    text = (ROOT / "docs" / "release-files.md").read_text(encoding="utf-8")
    sections = text.split("## Legacy v0.1.0", 1)
    assert len(sections) == 2, "docs/release-files.md must separate universal weights and Legacy v0.1.0"
    universal_section, legacy_section = sections

    uni_table = dict(re.findall(r"^\| `([^`]+)` \|[^|]*\| `([0-9a-f]{64})` \|$", universal_section, re.MULTILINE))
    assert uni_table == {asset.name: asset.sha256 for asset in release_assets.ASSETS}
    assert f"releases/download/{release_assets.RELEASE_TAG}/" in universal_section
    assert release_assets.BASE_URL.endswith(f"/releases/download/{release_assets.RELEASE_TAG}/")
    assert f"`{release_assets.MODEL_RELEASE_ID}`" in universal_section
    uni_block = re.search(r"for name in ([^;\n]+); do", universal_section)
    assert uni_block and set(uni_block.group(1).split()) == set(uni_table)

    legacy_table = dict(re.findall(r"^\| `([^`]+)` \|[^|]*\| `([0-9a-f]{64})` \|$", legacy_section, re.MULTILINE))
    assert legacy_table == {asset.name: asset.sha256 for asset in release_assets.LEGACY_ASSETS}
    assert f"releases/download/{release_assets.LEGACY_RELEASE_TAG}/" in legacy_section
    assert f"`{release_assets.LEGACY_MODEL_RELEASE_ID}`" in legacy_section
    legacy_block = re.search(r"for name in ([^;\n]+); do", legacy_section)
    assert legacy_block and set(legacy_block.group(1).split()) == set(legacy_table)


def test_the_hand_block_s_release_document_hash_is_the_pinned_one():
    """Every Markdown file that checks ``SHA256SUMS`` (universal v0.20.0) or ``release.json``
    (legacy v0.1.0) by hand must use the exact hash pinned in ``cardvision/release_assets.py``."""
    import subprocess

    from cardvision import release_assets

    pinned_sums = next(a.sha256 for a in release_assets.ASSETS if a.name == release_assets.SUMS_NAME)
    pinned_legacy_rel = next(a.sha256 for a in release_assets.LEGACY_ASSETS if a.name == "release.json")
    sums_pattern = re.compile(r'echo "([0-9a-f]{64})  SHA256SUMS"')
    rel_pattern = re.compile(r'echo "([0-9a-f]{64})  release\.json"')
    text = (ROOT / "docs" / "release-files.md").read_text(encoding="utf-8")
    assert sums_pattern.findall(text) == [pinned_sums]
    assert rel_pattern.findall(text) == [pinned_legacy_rel]
    try:
        listed = subprocess.run(["git", "ls-files", "*.md"], cwd=ROOT, capture_output=True, text=True, check=True)
        pages = [ROOT / name for name in listed.stdout.splitlines()]
    except (OSError, subprocess.CalledProcessError):
        pages = [path for path in text_files() if path.suffix == ".md"]
    assert len(pages) > 10
    sums_found = {str(page.relative_to(ROOT)): sums_pattern.findall(page.read_text(encoding="utf-8")) for page in pages
                  if page.is_file()}
    rel_found = {str(page.relative_to(ROOT)): rel_pattern.findall(page.read_text(encoding="utf-8")) for page in pages
                 if page.is_file()}
    assert {page: hashes for page, hashes in sums_found.items() if set(hashes) - {pinned_sums}} == {}
    assert {page: hashes for page, hashes in rel_found.items() if set(hashes) - {pinned_legacy_rel}} == {}
    assert sums_found.get("docs/release-files.md") == [pinned_sums]
    assert rel_found.get("docs/release-files.md") == [pinned_legacy_rel]


def test_a_fork_can_leave_out_the_maintainer_checks_as_the_readme_says():
    """The README tells a fork how to run only the tests of the code. The marker it names must be
    registered, or pytest refuses it under ``--strict-markers``."""
    import tomllib

    options = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["tool"]["pytest"]["ini_options"]
    assert "--strict-markers" in options["addopts"]
    assert any(line.startswith("maintainer:") for line in options["markers"])
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    forking = readme.split("\n## Forking\n", 1)[1].split("\n## ", 1)[0]
    assert '`python -m pytest -m "not maintainer"`' in forking
