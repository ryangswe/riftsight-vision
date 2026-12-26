# SPDX-License-Identifier: Apache-2.0
"""The commands the workflows under ``.github/workflows/`` run are run here, as written.

A workflow file is only tried when it is pushed, and a wrong command in one is found late. So
the steps that need no network are read out of the workflow files and run with ``bash``, on the
files of this repository:

* ``manifests.yml``: the steps a push runs must pass on the published ``data/`` folder, and the
  step a pull request adds must accept offered rows and refuse rows that claim a check;
* ``no-binaries.yml``: its check must pass on the tracked files and refuse a picture;
* ``dco.yml``: its check must tell a signed-off commit from one that is not;
* ``pages.yml``: the browser tests come before the build, the toy game's step and the build step
  write the hosted demo with its game picker, and the deploy job runs only when the
  repository's Pages deploy from GitHub Actions.
* ``publish.yml``: it runs only by hand, never on a published release, uploads to the real
  package index only when asked for that target on a tag, and then installs that version from
  the index with read-only power;
* ``quickstart.yml``: it runs ``tests/beginner_path.py``, which reads the beginner path out of
  the documents, on Linux and in Ubuntu under WSL 2, with an action that is not GitHub's own
  pinned to a full commit.

The steps are found by a small reader of the workflows' own layout, not by a YAML library. A
test fails when a step it expects is no longer found, so a rewritten workflow cannot leave
these tests checking nothing.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

from support_data import row_doc, write_lines

# How this repository is maintained, not whether the code works: a fork may leave these out
# with `python -m pytest -m "not maintainer"` (README, Forking).
pytestmark = pytest.mark.maintainer

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github" / "workflows"
STEP_INDENT = "      - "

pytestmark = pytest.mark.skipif(shutil.which("bash") is None, reason="the workflows' steps are bash scripts")


def steps_of(workflow: str) -> dict[str, dict[str, str]]:
    """The named steps of a workflow file that run a script: ``{name: {"run": script, "if":
    condition or ""}}``. A step starts at a line ``      - ``; ``run:`` is one line, or a block
    after ``run: |`` that ends where the indentation does."""
    lines = (WORKFLOWS / workflow).read_text(encoding="utf-8").splitlines()
    chunks: list[list[str]] = []
    for line in lines:
        if line.startswith(STEP_INDENT):
            chunks.append([line[len(STEP_INDENT):]])
        elif chunks and (line.startswith(" " * len(STEP_INDENT)) or not line.strip()):
            chunks[-1].append(line[len(STEP_INDENT):])
        elif chunks and line.strip():
            chunks.append([])      # a line outside any step ends the last one; nothing is added to this chunk
    steps: dict[str, dict[str, str]] = {}
    for chunk in chunks:
        fields = {"name": "", "if": "", "run": ""}
        for at, line in enumerate(chunk):
            for key in ("name", "if"):
                if line.startswith(f"{key}: "):
                    fields[key] = line[len(key) + 2:].strip()
            if line.startswith("run: |"):
                block = []
                for following in chunk[at + 1:]:
                    if following.strip() and not following.startswith("  "):
                        break
                    block.append(following)
                fields["run"] = textwrap.dedent("\n".join(block)).strip() + "\n"
            elif line.startswith("run: "):
                fields["run"] = line[5:].strip() + "\n"
        if fields["name"] and fields["run"]:
            steps[fields["name"]] = {"run": fields["run"], "if": fields["if"]}
    return steps


@pytest.fixture()
def tools(tmp_path) -> dict[str, str]:
    """An environment in which ``cardvision`` and ``python3`` are this interpreter's: the
    package under test, not whatever else is installed."""
    folder = tmp_path / "tools"
    folder.mkdir()
    for name, call in (("cardvision", f'exec "{sys.executable}" -m cardvision "$@"'), ("python3", f'exec "{sys.executable}" "$@"')):
        (folder / name).write_text(f"#!/bin/sh\n{call}\n", encoding="utf-8")
        (folder / name).chmod(0o755)
    environment = {key: value for key, value in os.environ.items() if key not in ("BASE", "HEAD")}
    environment["PATH"] = f"{folder}{os.pathsep}{environment.get('PATH', '')}"
    return environment


def run_step(script: str, cwd: Path, environment: dict[str, str]) -> subprocess.CompletedProcess:
    """Run a step's script as the workflow runner does when a step names no shell: with
    ``bash -e``, which stops at the first command that fails."""
    return subprocess.run(["bash", "-e", "-c", script], cwd=cwd, env=environment, capture_output=True, text=True, timeout=300)


# ------------------------------------------------------------------------------ manifests.yml
PUSH_STEPS = ("Every manifest, together", "The example, against the template catalog",
              "The Riftbound manifests, against the Riftbound catalog")
OFFER_STEP = "Rows added or changed by this pull request are offers"


def test_the_manifest_workflow_has_the_steps_these_tests_run():
    steps = steps_of("manifests.yml")
    assert [name for name in steps if "cardvision validate-manifest" in steps[name]["run"]] == [*PUSH_STEPS, OFFER_STEP]
    # The three steps of a push have no condition; the fourth runs for pull requests only.
    assert [steps[name]["if"] for name in PUSH_STEPS] == ["", "", ""]
    assert "github.event_name == 'pull_request'" in steps[OFFER_STEP]["if"]
    assert steps[PUSH_STEPS[0]]["run"] == "cardvision validate-manifest data --sources games/riftbound/sources.json\n"
    assert steps["Install"]["run"].splitlines() == ["python -m pip install --require-hashes -r requirements-lock.txt",
                                                    "python -m pip install --no-deps -e ."]


@pytest.mark.parametrize("name", PUSH_STEPS)
def test_each_validation_step_of_a_push_passes_on_the_published_data(name, tools):
    """The same invocation the workflow makes, on the tracked ``data/`` folder."""
    done = run_step(steps_of("manifests.yml")[name]["run"], ROOT, tools)
    assert done.returncode == 0, done.stdout + done.stderr
    assert done.stdout.startswith("valid: ") and "card ids" in done.stdout


def test_the_validation_steps_cover_every_published_manifest(tools):
    published = sorted(path.name for path in (ROOT / "data").glob("*.manifest.jsonl"))
    assert "example.manifest.jsonl" in published and len(published) >= 2
    steps = steps_of("manifests.yml")
    together = run_step(steps[PUSH_STEPS[0]]["run"], ROOT, tools).stdout
    assert f"in {len(published)} file(s)" in together
    riftbound = run_step(steps[PUSH_STEPS[2]]["run"], ROOT, tools).stdout
    assert f"in {len(published) - 1} file(s); card ids checked against the catalog" in riftbound


def test_a_validation_step_fails_when_a_manifest_is_wrong(tools, tmp_path):
    """The steps are live checks: on a copy of the repository's files with one bad row, the
    first step fails and names the row."""
    copy = tmp_path / "copy"
    shutil.copytree(ROOT / "data", copy / "data")
    shutil.copytree(ROOT / "games", copy / "games")
    target = copy / "data" / "example.manifest.jsonl"
    target.write_text(target.read_text(encoding="utf-8").replace('"role":"extra"', '"role":"elsewhere"', 1), encoding="utf-8")
    done = run_step(steps_of("manifests.yml")[PUSH_STEPS[0]]["run"], copy, tools)
    assert done.returncode != 0 and "example.manifest.jsonl" in done.stderr and "[schema] role" in done.stderr


# Made-up people for the commits of the test repositories, with addresses on a reserved example domain.
EXAMPLE_DOMAIN = "example.org"
PERSON = ("Example Person", f"person@{EXAMPLE_DOMAIN}")
SOMEBODY_ELSE = ("Somebody Else", f"else@{EXAMPLE_DOMAIN}")


def git(folder: Path, *arguments: str) -> str:
    identity = ["-c", f"user.name={PERSON[0]}", "-c", f"user.email={PERSON[1]}", "-c", "commit.gpgsign=false"]
    return subprocess.run(["git", *identity, *arguments], cwd=folder, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture()
def checkout(tmp_path) -> Path:
    """A small git repository with the files the manifest workflow reads, and one commit."""
    if shutil.which("git") is None:
        pytest.skip("git is not installed")
    folder = tmp_path / "checkout"
    shutil.copytree(ROOT / "games", folder / "games")
    (folder / "data").mkdir()
    shutil.copy(ROOT / "data" / "example.manifest.jsonl", folder / "data" / "example.manifest.jsonl")
    git(folder, "init", "--quiet")
    git(folder, "add", "-A")
    git(folder, "commit", "--quiet", "-m", "the files the workflow reads")
    return folder


def offered_row(**fields) -> dict:
    return row_doc(**{"role": "extra", "source_type": "physical/webcam", "boxes": [], "group": "g-offer-01", **fields})


def test_the_pull_request_step_takes_offered_rows_and_refuses_claimed_ones(checkout, tools):
    step = steps_of("manifests.yml")[OFFER_STEP]["run"]
    base = git(checkout, "rev-parse", "HEAD")

    def head_with(docs: list[dict], name: str = "data/new.manifest.jsonl") -> dict[str, str]:
        git(checkout, "checkout", "--quiet", "-B", "offer", base)
        write_lines(checkout / name, docs)
        git(checkout, "add", "-A")
        git(checkout, "commit", "--quiet", "-m", "labels")
        return {**tools, "BASE": base, "HEAD": git(checkout, "rev-parse", "HEAD")}

    done = run_step(step, checkout, head_with([offered_row(), offered_row(t=20.5)]))
    assert done.returncode == 0, done.stdout + done.stderr
    assert "data/new.manifest.jsonl: 2 row(s) added or changed" in done.stdout and "valid: 2 row(s)" in done.stdout

    done = run_step(step, checkout, head_with([offered_row(), offered_row(t=20.5, reachable=True, reachable_checked="2026-01-01")]))
    assert done.returncode != 0 and "[contribution] reachable is set" in done.stderr

    done = run_step(step, checkout, head_with([offered_row(platform="local", video_id="kitchen-table")]))
    assert done.returncode != 0 and '[contribution] platform is "local"' in done.stderr

    # A pull request that touches no manifest row passes, and says so.
    done = run_step(step, checkout, head_with([offered_row()], name="notes/labels.jsonl"))
    assert done.returncode == 0 and "adds or changes no manifest row" in done.stdout


# ---------------------------------------------------------------------------- no-binaries.yml
BINARY_STEP = "Refuse images, videos, weights and other binary files"


def test_the_binary_check_passes_on_the_tracked_files_and_refuses_a_picture(checkout, tools):
    step = steps_of("no-binaries.yml")[BINARY_STEP]["run"]
    assert '"ls-files"' in step and step.startswith("python3 - <<'PY'\n")
    if (ROOT / ".git").exists() and shutil.which("git"):
        done = run_step(step, ROOT, tools)       # on a push: every tracked file of this repository
        assert done.returncode == 0, done.stdout + done.stderr
        assert "file(s) in the repository checked" in done.stdout
    (checkout / "data" / "frame.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    (checkout / "weights.onnx").write_bytes(b"model")
    (checkout / "notes.txt").write_bytes(b"text with a zero byte \x00")
    git(checkout, "add", "-A")
    done = run_step(step, checkout, tools)
    assert done.returncode != 0
    for expected in ("data/frame.png: its name is that of an image", "weights.onnx: its name is that of a model or weights file",
                     "notes.txt: not a text file (it holds a zero byte)"):
        assert expected in done.stdout
    # In a pull request only the files it adds or changes are checked.
    base = git(checkout, "rev-parse", "HEAD")
    git(checkout, "commit", "--quiet", "-m", "files that do not belong")
    (checkout / "plain.txt").write_text("plain text\n", encoding="utf-8")
    git(checkout, "add", "-A")
    git(checkout, "commit", "--quiet", "-m", "a text file")
    head = git(checkout, "rev-parse", "HEAD")
    done = run_step(step, checkout, {**tools, "BASE": git(checkout, "rev-parse", "HEAD~1"), "HEAD": head})
    assert done.returncode == 0 and "1 file(s) added or changed by this pull request checked" in done.stdout
    assert run_step(step, checkout, {**tools, "BASE": base, "HEAD": head}).returncode != 0


def test_the_binary_check_lets_only_a_plain_vector_banner_through(checkout, tools):
    step = steps_of("no-binaries.yml")[BINARY_STEP]["run"]
    plain = '<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/></svg>\n'
    (checkout / ".github").mkdir(exist_ok=True)
    (checkout / ".github" / "banner.svg").write_text(plain, encoding="utf-8")
    git(checkout, "add", "-A")
    done = run_step(step, checkout, tools)
    assert done.returncode == 0, done.stdout + done.stderr

    # The same picture under any other name is refused.
    (checkout / "docs").mkdir(exist_ok=True)
    (checkout / "docs" / "banner.svg").write_text(plain, encoding="utf-8")
    git(checkout, "add", "-A")
    done = run_step(step, checkout, tools)
    assert done.returncode != 0 and "docs/banner.svg: its name is that of an image" in done.stdout
    (checkout / "docs" / "banner.svg").unlink()

    # The banner may not carry an embedded picture, a link or an outside reference.
    for inside, refused in (('<image href="card.png"/>', "<image"), ('<a href="https://example.org"><rect/></a>', "href"),
                            ('<rect fill="url(https://example.org/x.svg#p)"/>', "an outside url(...)"),
                            ('<script>alert(1)</script>', "<script")):
        (checkout / ".github" / "banner.svg").write_text(plain.replace("</svg>", inside + "</svg>"), encoding="utf-8")
        git(checkout, "add", "-A")
        done = run_step(step, checkout, tools)
        assert done.returncode != 0 and f".github/banner.svg: the banner may hold vector shapes only, not {refused}" in done.stdout


# ------------------------------------------------------------------------------------ dco.yml
def test_the_sign_off_check_tells_a_signed_commit_from_one_that_is_not(checkout, tools):
    step = steps_of("dco.yml")["Check Signed-off-by on every commit"]["run"]
    base = git(checkout, "rev-parse", "HEAD")

    def commit(message: str) -> None:
        with open(checkout / "notes.txt", "a", encoding="utf-8") as handle:
            handle.write(message + "\n")
        git(checkout, "add", "-A")
        git(checkout, "commit", "--quiet", "-m", message)

    commit(f"a change\n\nSigned-off-by: {PERSON[0]} <{PERSON[1]}>")
    signed = {**tools, "BASE": base, "HEAD": git(checkout, "rev-parse", "HEAD")}
    done = run_step(step, checkout, signed)
    assert done.returncode == 0, done.stdout + done.stderr
    assert "ok        " in done.stdout and "1 commit(s) checked" in done.stdout

    commit("a change nobody signed")
    commit(f"signed by another\n\nSigned-off-by: {SOMEBODY_ELSE[0]} <{SOMEBODY_ELSE[1]}>")
    done = run_step(step, checkout, {**tools, "BASE": base, "HEAD": git(checkout, "rev-parse", "HEAD")})
    assert done.returncode != 0 and "3 commit(s) checked" in done.stdout
    assert "MISSING   " in done.stdout and "MISMATCH  " in done.stdout and "git commit --amend --signoff" in done.stdout


def test_the_sign_off_check_exempts_only_commits_authored_by_dependabot(checkout, tools):
    step = steps_of("dco.yml")["Check Signed-off-by on every commit"]["run"]
    # The job name is a required status check in the repository's ruleset: renaming it blocks every PR.
    assert "\n    name: Every commit is signed off\n" in (WORKFLOWS / "dco.yml").read_text(encoding="utf-8")
    base = git(checkout, "rev-parse", "HEAD")

    def commit(email: str, message: str) -> None:
        with open(checkout / "notes.txt", "a", encoding="utf-8") as handle:
            handle.write(message + "\n")
        git(checkout, "add", "-A")
        git(checkout, "-c", "user.name=dependabot[bot]", "-c", f"user.email={email}", "commit", "--quiet", "-m", message)

    bot = "49699333+dependabot[bot]@users.noreply.github.com"
    commit(bot, "Bump a thing")
    done = run_step(step, checkout, {**tools, "BASE": base, "HEAD": git(checkout, "rev-parse", "HEAD")})
    assert done.returncode == 0, done.stdout + done.stderr
    assert "exempt    " in done.stdout
    # A name alone is not enough, and a lookalike address is not the bot's.
    commit(f"dependabot[bot]@{EXAMPLE_DOMAIN}", "Pretends to be the bot")
    done = run_step(step, checkout, {**tools, "BASE": base, "HEAD": git(checkout, "rev-parse", "HEAD")})
    assert done.returncode != 0 and "MISSING   " in done.stdout


# ---------------------------------------------------------------------------------- pages.yml
PAGES_STEPS = ("Install the browser runtime's locked dependencies", "Type-check and run the browser runtime's tests",
               "Install the Python package, for the toy game",
               "Write the toy game (stand-in models, colored-shape cards, the example table)", "Build the hosted demo")
PAGES_CHECK = "Ask GitHub how this repository's Pages are published"
BROWSER = ROOT / "browser"


def test_the_pages_workflow_tests_first_and_deploys_with_the_least_permissions():
    text = (WORKFLOWS / "pages.yml").read_text(encoding="utf-8")
    steps = steps_of("pages.yml")
    assert list(steps) == [*PAGES_STEPS, PAGES_CHECK]
    assert [steps[name]["run"] for name in PAGES_STEPS] == [
        "npm ci\n", "npm test\n",
        "python -m pip install --require-hashes -r requirements-lock.txt\npython -m pip install --no-deps -e .\n",
        'python tests/test_browser_fixtures.py --demo "${RUNNER_TEMP}/toy"\n',
        'npm run build:pages -- --games toy,one-piece,local --toy "${RUNNER_TEMP}/toy"\n']
    # The games are named in the workflow: no repository variable and no secret is read.
    assert "vars." not in text and "DEMO_RELEASE_URL" not in text
    assert "secrets." not in text
    # A push to main and a run by hand; never a pull request.
    assert "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\n\n" in text and "pull_request" not in text
    assert [line.strip() for line in text.splitlines() if line.strip().startswith("uses: ") or line.startswith("      - uses: ")] == [
        f"- uses: {CHECKOUT}", f"- uses: {SETUP_NODE}", f"- uses: {SETUP_PYTHON}",
        f"- uses: {UPLOAD_PAGES}",
        f"uses: {DEPLOY_PAGES}"]
    # Read-only at the top; Pages read for the check; Pages write and the OIDC token for the deploy job only.
    lines = text.splitlines()
    granted = []
    for at, line in enumerate(lines):
        if line.strip() == "permissions:":
            indent = len(line) - len(line.lstrip())
            block = []
            for following in lines[at + 1:]:
                if len(following) - len(following.lstrip()) <= indent:
                    break
                block.append(following.strip())
            granted.append(sorted(block))
    assert granted == [["contents: read"], ["pages: read"], ["id-token: write", "pages: write"]]
    deploy = text[text.index("\n  deploy:\n"):]
    assert "needs: [build, pages]" in deploy
    assert "if: needs.pages.outputs.enabled == 'true' && github.ref == 'refs/heads/main'" in deploy
    assert "path: browser/dist/pages" in text


@pytest.mark.parametrize(("answer", "enabled"), [("workflow", "true"), ("legacy", "false"), (None, "false")])
def test_the_pages_check_deploys_only_when_pages_deploy_from_actions(answer, enabled, tools, tmp_path):
    """The check asks GitHub with ``gh``, here a stand-in that answers as GitHub would: Pages
    that deploy from GitHub Actions, Pages that publish a branch, or no Pages at all (an error)."""
    fake = tmp_path / "gh"
    fake.mkdir()
    reply = "exit 1" if answer is None else f"echo {answer}"
    (fake / "gh").write_text(f'#!/bin/sh\n[ "$1 $2" = "api repos/example/repo/pages" ] || exit 9\n{reply}\n', encoding="utf-8")
    (fake / "gh").chmod(0o755)
    output = tmp_path / "output"
    environment = {**tools, "PATH": f"{fake}{os.pathsep}{tools['PATH']}", "GITHUB_REPOSITORY": "example/repo",
                   "GITHUB_OUTPUT": str(output)}
    done = run_step(steps_of("pages.yml")[PAGES_CHECK]["run"], tmp_path, environment)
    assert done.returncode == 0, done.stdout + done.stderr
    assert output.read_text(encoding="utf-8") == f"enabled={enabled}\n"
    assert ("::notice title=Hosted demo not deployed::" in done.stdout) == (enabled == "false")


@pytest.mark.skipif(shutil.which("node") is None or not (BROWSER / "node_modules").is_dir(),
                    reason="needs Node and browser/node_modules (npm ci in browser/)")
def test_the_pages_steps_write_the_toy_game_and_build_the_site_with_the_game_picker(tools, tmp_path):
    """The toy game's step, from the repository's root, and the build step, in browser/, as the
    workflow runs them (``RUNNER_TEMP`` is a folder of the test's): the site in dist/pages, the
    folder the next step uploads, offers the toy game and the One Piece Card Game."""
    shim = tmp_path / "python"
    shim.mkdir()
    (shim / "python").write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', encoding="utf-8")
    (shim / "python").chmod(0o755)
    environment = {**tools, "PATH": f"{shim}{os.pathsep}{tools['PATH']}", "RUNNER_TEMP": str(tmp_path)}
    steps = steps_of("pages.yml")
    written = run_step(steps["Write the toy game (stand-in models, colored-shape cards, the example table)"]["run"], ROOT, environment)
    assert written.returncode == 0, written.stdout + written.stderr
    assert (tmp_path / "toy" / "release" / "release.json").is_file() and (tmp_path / "toy" / "table.webm").is_file()
    done = run_step(steps["Build the hosted demo"]["run"], BROWSER, environment)
    assert done.returncode == 0, done.stdout + done.stderr
    site = BROWSER / "dist" / "pages"
    page = (site / "index.html").read_text(encoding="utf-8")
    assert '<meta name="cardvision-games" content="' in page and 'name="cardvision-release"' not in page
    assert "https://huggingface.co/JuicyKaraageNo1/kenbunshoku-onepiece/resolve/5526f531863381745780f4377f1cae767077ca77/" in page
    assert not (site / "score.html").exists()
    assert (site / "games" / "toy" / "release" / "release.json").is_file() and (site / "games" / "toy" / "table.png").is_file()
    assert len(list((site / "games" / "toy" / "images").glob("*.png"))) == 20
    assert "game toy: Toy game (practice)" in done.stdout and "game one-piece: One Piece Card Game (Kenbunshoku models)" in done.stdout
    assert "game local: Your game (files on this computer), its model from a folder the visitor chooses" in done.stdout


# ----------------------------------------------------------------------------- quickstart.yml
QUICKSTART_SCOPE = "Decide whether this change affects the beginner path"
QUICKSTART_LINUX = "Run the beginner path as the documents write it"
QUICKSTART_WSL = ("Let the user run sudo, as the user Ubuntu asks for on its first start can",
                  "Check that Ubuntu can resolve the servers the beginner path downloads from",
                  "Prepare Ubuntu with the quickstart's blocks for Windows", "Clone the repository into the Linux home",
                  "Run the beginner path as the documents write it, and open the demo from Windows")
QUICKSTART_GATE = "Every selected check passed"
SETUP_WSL = "Vampire/setup-wsl@4c48163d9f981914dd8caa0fc335fe19cca5bff4"
CHECKOUT = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1"
SETUP_NODE = "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0"
SETUP_PYTHON = "actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0"
UPLOAD_PAGES = "actions/upload-pages-artifact@fc324d3547104276b827a68afc52ff2a11cc49c9 # v5.0.0"
DEPLOY_PAGES = "actions/deploy-pages@368f82528645a54fb793d4d04e342629a3f51346 # v5.0.1"


def test_every_workflow_step_is_pinned_to_a_full_commit_with_its_version_beside_it():
    """A tag or a branch can be moved to other code after review; a full commit cannot. Dependabot
    keeps the pins current and the comment says which release each is."""
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for line in path.read_text(encoding="utf-8").splitlines():
            if "uses: " not in line or line.lstrip().startswith("#"):
                continue
            target = line.split("uses: ", 1)[1]
            assert re.fullmatch(r"[\w.-]+/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+){1,2}", target), f"{path.name}: {target}"


def test_the_quickstart_workflow_runs_the_documents_beginner_path_on_linux_and_in_wsl():
    """The commands are not in the workflow: ``tests/beginner_path.py`` reads them out of the
    documents (``tests/test_beginner_path.py``). The workflow runs it on Linux, and in Ubuntu
    under WSL 2 on Windows after preparing Ubuntu with the quickstart's own blocks."""
    text = (WORKFLOWS / "quickstart.yml").read_text(encoding="utf-8")
    steps = steps_of("quickstart.yml")
    assert list(steps) == [QUICKSTART_SCOPE, QUICKSTART_LINUX, *QUICKSTART_WSL, QUICKSTART_GATE]
    assert steps[QUICKSTART_LINUX]["run"] == "python3 tests/beginner_path.py\n"
    prepare = steps[QUICKSTART_WSL[2]]["run"]
    assert "--print windows-packages" in prepare and "--print windows-node" in prepare
    # The repository is cloned into the Linux home, not used from the Windows drive.
    clone = steps[QUICKSTART_WSL[3]]["run"]
    assert 'git init --quiet "$HOME/tabletopcv"' in clone and "git checkout --quiet --detach FETCH_HEAD" in clone
    run = steps[QUICKSTART_WSL[4]]["run"]
    assert run.startswith('cd "$HOME/tabletopcv"\n') and "python3 tests/beginner_path.py --while-serving '" in run
    assert '"${DEMO_URL/127.0.0.1/localhost}"' in run and "/mnt/c/Windows/System32/curl.exe" in run
    # A push to main, a pull request, a weekly schedule, a run by hand; no secret and no variable.
    assert "on:\n  push:\n    branches: [main]\n  pull_request:\n  schedule:\n" in text and "  workflow_dispatch:\n" in text
    assert "secrets." not in text and "vars." not in text
    assert "permissions:\n  contents: read\n" in text and text.count("permissions:") == 1
    # The system's python3 must be a supported one (3.11 to 3.14): Ubuntu 24.04's, not the newest.
    assert "runs-on: ubuntu-24.04" in text and "runs-on: ubuntu-latest" not in text and "runs-on: windows-latest" in text
    assert "          distribution: Ubuntu-24.04\n          wsl-version: 2\n" in text
    assert "    defaults:\n      run:\n        shell: wsl-bash {0}\n" in text
    used = [line.strip() for line in text.splitlines() if "uses: " in line]
    assert used == [f"- uses: {CHECKOUT}", f"- uses: {CHECKOUT}", f"- uses: {SETUP_NODE}",
                    f"- uses: {CHECKOUT}", f"- uses: {SETUP_WSL} # v7.2.0"]


def test_the_wsl_job_has_no_second_try_and_fails_fast():
    """A step that needs a second try hides a fault, and a hang must not hold the check for an
    hour: WSL is set up once, with a limit of 5 minutes, and the job stops after 15."""
    text = (WORKFLOWS / "quickstart.yml").read_text(encoding="utf-8")
    job = text.split("\n  windows-wsl:\n", 1)[1].split("\n  gate:\n", 1)[0]
    assert "continue-on-error" not in text and "outcome" not in text and text.count(SETUP_WSL) == 1
    assert job.startswith("    name: Beginner path on Windows, in Ubuntu under WSL 2\n    needs: scope\n"
                          "    if: needs.scope.outputs.run == 'true'\n    runs-on: windows-latest\n"
                          "    timeout-minutes: 15\n")
    assert f"      - uses: {SETUP_WSL} # v7.2.0\n        timeout-minutes: 5\n        with:\n" in job


def test_the_wsl_job_checks_dns_before_the_quickstart_downloads_anything():
    """When the runner's WSL cannot resolve names, the job fails at once and says that the
    documents are not at fault. Every server the beginner path downloads from is checked."""
    steps = steps_of("quickstart.yml")
    names = list(steps)
    check = QUICKSTART_WSL[1]
    assert names.index(check) < names.index(QUICKSTART_WSL[2])
    run = steps[check]["run"]
    for host in ("archive.ubuntu.com", "security.ubuntu.com", "raw.githubusercontent.com", "github.com", "nodejs.org",
                 "pypi.org", "files.pythonhosted.org", "registry.npmjs.org"):
        assert f" {host} " in run.replace("\\\n", " ").replace(";", " ")
    assert 'timeout 20 getent hosts "$host"' in run and "exit 1" in run and "The documents are not at fault." in run


def test_the_quickstart_workflow_s_windows_blocks_are_the_quickstart_s(tools):
    """The step that prepares Ubuntu prints the quickstart's blocks for Windows with the script; on
    this computer the printing is run, not the blocks."""
    for name, expected in (("windows-packages", "sudo apt install --yes python3-venv git curl\n"),
                           ("windows-node", "nvm install 24\n")):
        done = run_step(f"python3 tests/beginner_path.py --print {name}\n", ROOT, tools)
        assert done.returncode == 0, done.stderr
        assert expected in done.stdout


def test_publish_runs_only_by_hand():
    """Publishing to the package index is set up (trusted publishing, the environment `pypi` with
    a required reviewer and `v*` tags), and it stays a step taken by hand: a published GitHub
    release must upload nothing. The workflow runs only by hand, the test site is the default
    target, and the real index is reached only when that target is chosen, on a tag."""
    text = (WORKFLOWS / "publish.yml").read_text(encoding="utf-8")
    trigger = text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
    assert trigger.startswith("  workflow_dispatch:\n") and "release" not in trigger
    assert "push:" not in trigger and "pull_request" not in trigger and "schedule" not in trigger
    assert "options: [testpypi, pypi]\n        default: testpypi\n" in trigger
    assert "github.event_name" not in text
    assert "    if: inputs.target == 'testpypi'\n" in text
    assert "    if: inputs.target == 'pypi' && github.ref_type == 'tag'\n" in text


# ---------------------------------------------------------------------------------- release.yml
def test_the_release_workflow_decides_before_it_creates_or_dispatches_and_holds_little_power():
    """A push to main runs one job that decides first (``tests/release_plan.py``) and then creates the
    release and starts Publish with exactly these commands. It can write contents and start
    workflows, and nothing else: no token for the package index, no environment, no install."""
    text = (WORKFLOWS / "release.yml").read_text(encoding="utf-8")
    assert "\non:\n  push:\n    branches: [main]\n\npermissions:\n  contents: read\n" in text
    trigger = text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
    assert "paths" not in trigger and "pull_request" not in trigger and "workflow_dispatch" not in trigger
    assert text.count("\njobs:\n  release:\n") == 1
    assert "    if: github.repository == 'ryangswe/tabletopcv'\n" in text
    assert "    concurrency: release\n" in text and "cancel-in-progress" not in text
    # Read-only at the top, contents and actions write on the job, nothing else anywhere.
    lines = text.splitlines()
    granted = []
    for at, line in enumerate(lines):
        if line.strip() == "permissions:":
            indent = len(line) - len(line.lstrip())
            block = []
            for following in lines[at + 1:]:
                if len(following) - len(following.lstrip()) <= indent:
                    break
                block.append(following.strip())
            granted.append(sorted(block))
    assert granted == [["contents: read"], ["actions: write", "contents: write"]]
    assert "id-token" not in text and "environment:" not in text and "pip install" not in text and "secrets." not in text
    # The only action is the checkout, pinned to the commit the other workflows pin.
    assert [line.strip() for line in lines if "uses: " in line] == [f"- uses: {CHECKOUT}"]
    assert f"      - uses: {CHECKOUT}\n        with:\n          persist-credentials: false\n" in text
    # The decision comes first; every create and dispatch follows it and runs only on its outputs.
    steps = steps_of("release.yml")
    names = list(steps)
    assert names == [
        "Gather the facts",
        "Decide",
        "Create the release",
        "Start the PyPI upload, which waits for approval",
        "Start the npm upload, which waits for approval",
    ]
    assert steps["Decide"]["run"] == 'python3 tests/release_plan.py --notes "${RUNNER_TEMP}/notes.md"\n'
    create = steps["Create the release"]
    dispatch_pypi = steps["Start the PyPI upload, which waits for approval"]
    dispatch_npm = steps["Start the npm upload, which waits for approval"]
    assert create["if"] == "steps.plan.outputs.create == 'true'"
    assert dispatch_pypi["if"] == "steps.plan.outputs.dispatch == 'true'"
    assert dispatch_npm["if"] == "steps.plan.outputs.dispatch_npm == 'true'"
    assert "      - name: Decide\n        id: plan\n" in text
    for at, line in enumerate(lines):
        if "gh release create" in line or "gh workflow run" in line:
            assert at > text[:text.index("run: python3 tests/release_plan.py")].count("\n")
    assert text.count("gh release create") == 2 and text.count("gh workflow run") == 2
    assert 'gh release create "v${VERSION}" --title "v${VERSION}" --target "$GITHUB_SHA" --notes-file "${RUNNER_TEMP}/notes.md" --prerelease\n' in create["run"]
    assert 'gh release create "v${VERSION}" --title "v${VERSION}" --target "$GITHUB_SHA" --notes-file "${RUNNER_TEMP}/notes.md"\n' in create["run"]
    assert dispatch_pypi["run"] == 'gh workflow run publish.yml --ref "v${VERSION}" -f target=pypi\n'
    assert dispatch_npm["run"] == 'gh workflow run publish-npm.yml --ref "v${VERSION}" -f target=npm\n'
    # The facts it hands the decision.
    facts = steps["Gather the facts"]["run"]
    for expected in ("git ls-remote --tags origin 'refs/tags/v*'", "https://pypi.org/pypi/tabletopcv/${version}/json",
                     "https://registry.npmjs.org/@tabletopcv%2Fcore/${npm_version}",
                     'gh release view "v${version}"', "gh run list --workflow publish.yml --branch",
                     "gh run list --workflow publish-npm.yml --branch", "tomllib"):
        assert expected in facts


def test_publish_stays_a_dispatch_with_its_gate_and_names_the_workflow_that_starts_it():
    text = (WORKFLOWS / "publish.yml").read_text(encoding="utf-8")
    assert "    environment: pypi\n    permissions:\n      id-token: write\n" in text and "started by release.yml" in text


def release_facts_tools(tmp_path, tools, *, curl_fails=False, runs_fail=False, npm_runs_fail=False) -> dict[str, str]:
    """``tools`` with stand-ins for git, curl and gh, as the "Gather the facts" step calls them."""
    fake = tmp_path / "fake"
    fake.mkdir()
    gh_lines = ['[ "$1 $2" = "release view" ] && exit 1']
    if runs_fail:
        gh_lines.append('case "$*" in *publish.yml*) exit 1 ;; esac')
    if npm_runs_fail:
        gh_lines.append('case "$*" in *publish-npm.yml*) exit 1 ;; esac')
    gh_lines.append("echo 0")
    scripts = {
        "git": 'echo "0000000000000000000000000000000000000000\trefs/tags/v0.1.0"\n',
        "curl": "exit 6\n" if curl_fails else "printf 404\n",
        "gh": "\n".join(gh_lines) + "\n",
    }
    for name, body in scripts.items():
        (fake / name).write_text(f"#!/bin/sh\n{body}", encoding="utf-8")
        (fake / name).chmod(0o755)
    temp = tmp_path / "runner"
    temp.mkdir()
    return {**tools, "PATH": f"{fake}{os.pathsep}{tools['PATH']}", "RUNNER_TEMP": str(temp),
            "GITHUB_SHA": "a" * 40, "GITHUB_ENV": str(tmp_path / "env")}


def test_the_facts_step_records_an_unreachable_index_as_000(tmp_path, tools):
    environment = release_facts_tools(tmp_path, tools, curl_fails=True)
    done = run_step(steps_of("release.yml")["Gather the facts"]["run"], ROOT, environment)
    assert done.returncode == 0, done.stdout + done.stderr
    recorded = (tmp_path / "env").read_text(encoding="utf-8").splitlines()
    assert "PYPI_STATUS=000" in recorded and "NPM_STATUS=000" in recorded
    assert "RELEASE_EXISTS=false" in recorded and "PUBLISH_RUNS=0" in recorded and "NPM_PUBLISH_RUNS=0" in recorded
    # With a working curl both registries' answers are recorded as they came.
    (tmp_path / "ok").mkdir()
    working = release_facts_tools(tmp_path / "ok", tools)
    done = run_step(steps_of("release.yml")["Gather the facts"]["run"], ROOT, working)
    assert done.returncode == 0, done.stdout + done.stderr
    ok_recorded = (tmp_path / "ok" / "env").read_text(encoding="utf-8").splitlines()
    assert "PYPI_STATUS=404" in ok_recorded and "NPM_STATUS=404" in ok_recorded


@pytest.mark.parametrize("fail_flag", [{"runs_fail": True}, {"npm_runs_fail": True}])
def test_the_facts_step_fails_when_the_publish_runs_cannot_be_listed(tmp_path, tools, fail_flag):
    environment = release_facts_tools(tmp_path, tools, **fail_flag)
    done = run_step(steps_of("release.yml")["Gather the facts"]["run"], ROOT, environment)
    assert done.returncode != 0 and not (tmp_path / "env").exists()


def test_publish_installs_the_uploaded_version_from_the_index_with_read_only_power():
    text = (WORKFLOWS / "publish.yml").read_text(encoding="utf-8")
    job = text.split("\n  installed:\n", 1)[1]
    assert "    needs: [build, pypi]\n" in job and "    if: inputs.target == 'pypi' && github.ref_type == 'tag'\n" in job
    assert "    permissions:\n      contents: read\n" in job
    for forbidden in ("id-token", "environment:", "secrets.", "contents: write"):
        assert forbidden not in job
    assert "PROJECT: ${{ needs.build.outputs.name }}" in job and 'requirement="${PROJECT}==${version}"' in job
    assert 'pip install --no-cache-dir "$requirement"' in job and "importlib.metadata.version(sys.argv[1])" in job
    assert '[ "$installed" = "$version" ]' in job
    assert "for attempt in 1 2 3 4 5" in job and "sleep 60" in job
    assert "The upload of ${version} succeeded; only this check failed." in job and "GITHUB_STEP_SUMMARY" in job
    assert all(re.search(r"uses: \S+@[0-9a-f]{40} # v", line) for line in job.splitlines() if "uses: " in line)


def test_publish_npm_runs_only_by_hand_uses_oidc_and_verifies_install():
    """Publishing `@cardvision/core` to npm mirrors `publish.yml`: manual dispatch only, dry-run
    by default, real publish only on a `v*` tag inside the protected `npm` environment via OIDC
    trusted publishing (zero static secrets), and a read-only post-publish install check."""
    text = (WORKFLOWS / "publish-npm.yml").read_text(encoding="utf-8")
    trigger = text.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
    assert trigger.startswith("  workflow_dispatch:\n") and "release" not in trigger
    assert "push:" not in trigger and "pull_request" not in trigger and "schedule" not in trigger
    assert "options: [dry-run, npm]\n        default: dry-run\n" in trigger
    assert "secrets." not in text and "NODE_AUTH_TOKEN" not in text and "NPM_TOKEN" not in text
    assert "    if: inputs.target == 'npm' && github.ref_type == 'tag'\n" in text
    assert "    environment: npm\n    permissions:\n      id-token: write\n" in text
    assert "started by\n# release.yml" in text or "started by release.yml" in text
    assert "npm publish --access public --provenance" in text
    installed = text.split("\n  installed:\n", 1)[1]
    assert "    needs: [build, npm]\n" in installed
    assert "    permissions:\n      contents: read\n" in installed
    assert "--prefer-online --cache \"/tmp/fresh-npm-cache-${attempt}\"" in installed
    assert 'import("@tabletopcv/core")' in installed and 'import("@tabletopcv/core/wasm")' in installed
    for forbidden in ("id-token", "environment:", "secrets.", "contents: write"):
        assert forbidden not in installed


# ---------------------------------------------------------------------------------- browser.yml
def test_the_host_browser_job_runs_the_harness_on_the_fixture_with_pinned_tools_and_no_secrets():
    """The job builds the fixture twice, runs the hover browser test and the rollback check on
    it in a pinned Chrome for Testing, and keeps the reports. It reads the repository and nothing else."""
    text = (WORKFLOWS / "browser.yml").read_text(encoding="utf-8")
    job = text[text.index("\n  host-browser:"):]
    assert re.search(r"^permissions:\n  contents: read\n", text, re.M) and "secrets." not in text and "pull_request_target" not in text
    assert all(re.search(r"uses: \S+@[0-9a-f]{40} # v", line) for line in job.splitlines() if "uses: " in line)
    assert "persist-credentials: false" in job
    assert "puppeteer-core@25.17.0" in job and "chrome@157.0.8103.78" in job and "@puppeteer/browsers@3.2.7" in job
    # The install pipes into tee, so a failed download must fail this step, not a later one.
    assert "set -euo pipefail" in job
    assert "sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0" in job and "apt-get" not in job
    assert job.count("node scripts/build-fixture.mjs") == 2 and "--idle-unload-ms" in job
    assert "node harness/hover-browser.mjs --product fixture-extension/product.mjs" in job
    assert "node harness/rollback-check.mjs --product fixture-extension/product.mjs" in job
    assert "if: always()" in job and "actions/upload-artifact@" in job
    assert "if: ${{ !cancelled() && steps.fixture-build.outcome == 'success' && steps.chrome-install.outcome == 'success' }}" in job and "--version 0.0.2" in job


# ------------------------------------------------------------------------------ canary.yml
CANARY = ROOT / "browser" / "scripts" / "canary.mjs"
needs_node = pytest.mark.skipif(shutil.which("node") is None, reason="the canary helper is a Node script")
PRODUCT_SHA = "0123456789abcdef0123456789abcdef01234567"


def targets_text(**changes) -> str:
    import json

    target = {"repo": "example/product", "sha": PRODUCT_SHA, "vendorDir": "vendor/cardvision-browser", "steps": ["npm run vendor-check", "npm test"]}
    return json.dumps([{**target, **changes}])


def following(branch: str | None) -> str:
    """An entry that follows a branch instead of naming a commit; None leaves both out."""
    import json

    target = json.loads(targets_text())[0]
    del target["sha"]
    return json.dumps([target if branch is None else {**target, "branch": branch}])


def canary(*args: str, targets: str | None = None, cwd: Path = ROOT, **extra: str) -> subprocess.CompletedProcess:
    environment = {key: value for key, value in os.environ.items() if not key.startswith(("GITHUB_", "CANARY_"))}
    if targets is not None:
        environment["CANARY_TARGETS"] = targets
    environment.update(extra)
    return subprocess.run(["node", str(CANARY), *args], cwd=cwd, env=environment, capture_output=True, text=True, timeout=120)


def test_the_canary_workflow_is_read_only_and_names_no_product():
    """It runs on the pull request's own power, reads no secret and keeps no credentials."""
    text = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    assert re.search(r"^on:\n  push:\n    branches: \[main\]\n  pull_request:\n", text, re.M)
    assert "pull_request_target" not in text and "secrets." not in text
    assert re.search(r"^permissions:\n  contents: read\n\nconcurrency:", text, re.M)
    assert re.search(r"^concurrency:\n  group: canary-", text, re.M)
    checkouts = text.count("actions/checkout@")
    assert checkouts == 3 and text.count("persist-credentials: false") == checkouts
    assert "vars.CANARY_TARGETS" in text
    assert not re.search(r"kenbunshoku|duelsight|riftsight-vision|tabletopcv", text, re.I)


def test_the_canary_workflow_builds_the_toolkit_then_the_product_then_vendors_and_checks():
    steps = steps_of("canary.yml")
    order = [name for name in steps]
    wanted = ["Borrow the product's OpenCV.js (it is not in the repository and takes long to build)", "Build the toolkit's browser runtime at this checkout", "Install the product's locked dependencies",
              "Vendor the new build into the product, with the options its manifest records", "Run the product's own checks"]
    assert all(name in steps for name in wanted)
    assert [order.index(name) for name in wanted] == sorted(order.index(name) for name in wanted)
    assert "canary.mjs seed-opencv toolkit product" in steps[wanted[0]]["run"]
    assert "npm run build" in steps[wanted[1]]["run"]
    assert "canary.mjs vendor toolkit product" in steps[wanted[3]]["run"]
    assert steps["Install Chrome for Testing and puppeteer-core"]["if"] == "matrix.chrome && steps.install.outcome == 'success'"


@needs_node
def test_an_empty_variable_is_a_neutral_skip_shown_in_the_job_summary(tmp_path):
    for text in (None, "", "  \n", "[]"):
        summary, out = tmp_path / "summary.md", tmp_path / "output.txt"
        for file in (summary, out):
            file.unlink(missing_ok=True)
        done = canary("plan", ".", targets=text, GITHUB_STEP_SUMMARY=str(summary), GITHUB_OUTPUT=str(out))
        assert done.returncode == 0, done.stderr
        assert "Skipped (neutral)" in summary.read_text(encoding="utf-8") and "CANARY_TARGETS" in summary.read_text(encoding="utf-8")
        assert "run=false" in out.read_text(encoding="utf-8")


@needs_node
@pytest.mark.parametrize("text, problem", [
    ("not json", "not JSON"),
    ('{"repo": "a/b"}', "must be a JSON list"),
    (targets_text(sha="main"), "full 40-character commit"),
    (targets_text(repo="no-slash"), '"account/name"'),
    (targets_text(vendorDir="../outside"), "relative folder"),
    (targets_text(vendorDir="/abs"), "relative folder"),
    (targets_text(steps=[]), "non-empty list of commands"),
    (targets_text(token="x"), 'unknown field "token"'),
    (targets_text(branch="main"), "exactly one of branch and sha"),
    (following(None), "exactly one of branch and sha"),
    (following("-upload-pack=x"), "plain branch name"),
    (following("a..b"), "plain branch name"),
    (following("a b"), "plain branch name"),
    (following("main.lock"), "plain branch name"),
    (following(""), "plain branch name"),
])
def test_a_malformed_variable_fails_the_plan_and_says_why(text, problem, tmp_path):
    summary = tmp_path / "summary.md"
    done = canary("plan", ".", targets=text, GITHUB_STEP_SUMMARY=str(summary))
    assert done.returncode == 1 and problem in done.stderr and problem in summary.read_text(encoding="utf-8")


def read_outputs(file: Path) -> dict[str, str]:
    return dict(line.split("=", 1) for line in file.read_text(encoding="utf-8").splitlines() if "=" in line)


@needs_node
def test_the_marker_key_follows_the_targets_and_the_files_that_decide_a_run(tmp_path):
    import json

    def plan_of(text: str, root: Path = ROOT) -> dict[str, str]:
        out = tmp_path / "output.txt"
        out.unlink(missing_ok=True)
        done = canary("plan", ".", targets=text, cwd=root, GITHUB_OUTPUT=str(out))
        assert done.returncode == 0, done.stderr
        return read_outputs(out)

    first = plan_of(targets_text())
    assert first["run"] == "true" and re.fullmatch(r"[0-9a-f]{64}", first["key"])
    assert json.loads(first["matrix"])["include"][0]["repo"] == "example/product"
    assert plan_of(targets_text())["key"] == first["key"]
    assert plan_of(targets_text(sha="f" * 40))["key"] != first["key"]

    # A throwaway repository: a change under browser/ or to the spec moves the key, one elsewhere does not.
    repo = tmp_path / "repo"
    (repo / "browser").mkdir(parents=True)
    (repo / "docs").mkdir()
    (repo / "browser" / "a.ts").write_text("one\n")
    (repo / "docs" / "hover-spec.md").write_text("spec\n")
    (repo / "README.md").write_text("readme\n")
    git(repo, "init", "--quiet")
    git(repo, "add", "-A")
    base = plan_of(targets_text(), repo)["key"]
    (repo / "README.md").write_text("changed\n")
    git(repo, "add", "-A")
    assert plan_of(targets_text(), repo)["key"] == base
    (repo / "docs" / "hover-spec.md").write_text("new spec\n")
    git(repo, "add", "-A")
    assert plan_of(targets_text(), repo)["key"] != base
    spec_key = plan_of(targets_text(), repo)["key"]
    (repo / ".github" / "workflows").mkdir(parents=True)
    (repo / ".github" / "workflows" / "canary.yml").write_text("one\n")
    git(repo, "add", "-A")
    workflow_key = plan_of(targets_text(), repo)["key"]
    assert workflow_key != spec_key
    (repo / ".github" / "workflows" / "canary.yml").write_text("two\n")
    git(repo, "add", "-A")
    assert plan_of(targets_text(), repo)["key"] != workflow_key


@pytest.fixture()
def product_remote(tmp_path) -> tuple[Path, Path]:
    """A local stand-in for github.com: <base>/example/product.git, with a commit on main."""
    base, work = tmp_path / "remote", tmp_path / "work"
    bare = base / "example" / "product.git"
    bare.mkdir(parents=True)
    work.mkdir()
    git(bare, "init", "--quiet", "--bare", "--initial-branch=main")
    git(work, "init", "--quiet", "--initial-branch=main")
    (work / "a.txt").write_text("one\n")
    git(work, "add", "a.txt")
    git(work, "commit", "--quiet", "-m", "one")
    git(work, "remote", "add", "origin", str(bare))
    git(work, "push", "--quiet", "origin", "main")
    return base, work


@needs_node
def test_a_target_that_follows_a_branch_runs_at_that_branch_s_current_commit(product_remote, tmp_path):
    import json

    base, work = product_remote
    out = tmp_path / "output.txt"

    def plan() -> dict[str, str]:
        out.unlink(missing_ok=True)
        done = canary("plan", ".", targets=following("main"), GITHUB_OUTPUT=str(out), CANARY_REPO_BASE=f"file://{base}")
        assert done.returncode == 0, done.stderr
        return read_outputs(out)

    first = plan()
    entry = json.loads(first["matrix"])["include"][0]
    assert entry["sha"] == git(work, "rev-parse", "HEAD") and "branch" not in entry
    assert plan()["key"] == first["key"]

    (work / "a.txt").write_text("two\n")
    git(work, "commit", "--quiet", "-am", "two")
    git(work, "push", "--quiet", "origin", "main")
    moved = plan()
    assert json.loads(moved["matrix"])["include"][0]["sha"] == git(work, "rev-parse", "HEAD")
    assert moved["key"] != first["key"], "a product that moved is tried again"


@needs_node
def test_only_the_exact_branch_counts_not_one_whose_name_ends_the_same(product_remote, tmp_path):
    import json

    base, work = product_remote
    first = git(work, "rev-parse", "HEAD")
    (work / "a.txt").write_text("two\n")
    git(work, "commit", "--quiet", "-am", "two")
    git(work, "push", "--quiet", "origin", "HEAD:refs/heads/x/refs/heads/main")
    out = tmp_path / "output.txt"
    done = canary("plan", ".", targets=following("main"), GITHUB_OUTPUT=str(out), CANARY_REPO_BASE=f"file://{base}")
    assert done.returncode == 0, done.stderr
    assert json.loads(read_outputs(out)["matrix"])["include"][0]["sha"] == first


@needs_node
def test_a_branch_that_is_gone_is_left_out_with_a_warning_and_the_rest_still_run(product_remote, tmp_path):
    import json

    base, work = product_remote
    summary, out = tmp_path / "summary.md", tmp_path / "output.txt"
    both = json.dumps(json.loads(following("gone")) + json.loads(following("main")))
    done = canary("plan", ".", targets=both, GITHUB_STEP_SUMMARY=str(summary), GITHUB_OUTPUT=str(out), CANARY_REPO_BASE=f"file://{base}")
    assert done.returncode == 0, done.stderr
    assert "::warning title=Downstream canary::target 1: example/product has no branch gone" in done.stdout
    assert "has no branch gone" in summary.read_text(encoding="utf-8")
    outputs = read_outputs(out)
    assert outputs["run"] == "true" and [t["sha"] for t in json.loads(outputs["matrix"])["include"]] == [git(work, "rev-parse", "HEAD")]


@needs_node
def test_a_failed_lookup_is_tried_three_times_then_skipped_without_going_red(tmp_path):
    log = tmp_path / "git.log"
    fake = tmp_path / "bin" / "git"
    fake.parent.mkdir()
    fake.write_text(f'#!/bin/sh\necho "$1" >> "{log}"\necho "fatal: unable to access" >&2\nexit 128\n')
    fake.chmod(0o755)
    summary, out = tmp_path / "summary.md", tmp_path / "output.txt"
    done = canary("plan", ".", targets=following("main"), GITHUB_STEP_SUMMARY=str(summary), GITHUB_OUTPUT=str(out),
                  PATH=f"{fake.parent}{os.pathsep}{os.environ['PATH']}")
    assert done.returncode == 0, done.stderr
    assert log.read_text().split() == ["ls-remote"] * 3
    assert "could not read branch main of example/product: fatal: unable to access" in summary.read_text(encoding="utf-8")
    assert read_outputs(out)["run"] == "false"
    assert "is empty" not in summary.read_text(encoding="utf-8"), "the variable is not empty"


@needs_node
def test_a_fixed_commit_is_used_as_written_with_no_lookup(tmp_path):
    import json

    out = tmp_path / "output.txt"
    done = canary("plan", ".", targets=targets_text(), GITHUB_OUTPUT=str(out), CANARY_REPO_BASE=f"file://{tmp_path}/nowhere")
    assert done.returncode == 0, done.stderr
    assert json.loads(read_outputs(out)["matrix"])["include"][0]["sha"] == PRODUCT_SHA


NEEDS_THE_OLD_BUILD = "test -f old-build.txt"


def run_beside_a_copy(tmp_path: Path, steps: list[str]) -> tuple[subprocess.CompletedProcess, str, Path]:
    """The product as vendored, beside a copy from before vendoring that holds old-build.txt."""
    import json

    product, copy, summary = tmp_path / "product", tmp_path / "copy", tmp_path / "summary.md"
    product.mkdir(parents=True)
    copy.mkdir()
    (copy / "old-build.txt").write_text("old\n")
    done = canary("run", str(product), STEPS=json.dumps(steps), TARGET_REPO="example/product", TARGET_SHA=PRODUCT_SHA,
                  BASELINE_DIR=str(copy), GITHUB_STEP_SUMMARY=str(summary))
    return done, summary.read_text(encoding="utf-8"), copy


@needs_node
def test_a_product_that_passes_runs_its_checks_once(tmp_path):
    done, shown, copy = run_beside_a_copy(tmp_path, ["echo ran >> ran.txt"])
    assert done.returncode == 0 and "clean=true" in done.stdout
    assert not (copy / "ran.txt").exists() and "Without this change" not in shown


@needs_node
def test_a_step_that_only_fails_with_the_new_build_is_red(tmp_path):
    done, shown, _ = run_beside_a_copy(tmp_path, [NEEDS_THE_OLD_BUILD])
    assert done.returncode == 1 and "1 of 1 step(s) failed" in shown and "| failed (1) | passed |" in shown
    assert "::warning" not in done.stdout and "clean=false" in done.stdout


@needs_node
def test_a_step_that_also_fails_on_the_copy_is_a_warning_that_says_it_could_not_judge(tmp_path):
    done, shown, _ = run_beside_a_copy(tmp_path, ["exit 3"])
    assert done.returncode == 0, done.stderr
    wanted = "1 of 1 step(s) already fail without this change, so it could not be checked there"
    assert wanted in shown and f"::warning title=Downstream canary::example/product at 0123456789ab: {wanted}" in done.stdout
    assert "clean=false" in done.stdout, "a warning is not a pass: no marker follows it"


@needs_node
def test_one_step_broken_by_the_new_build_stays_red_beside_one_that_already_failed(tmp_path):
    done, _, _ = run_beside_a_copy(tmp_path, ["exit 3", NEEDS_THE_OLD_BUILD])
    assert done.returncode == 1 and "::warning" not in done.stdout


@needs_node
def test_what_a_failed_step_leaves_running_is_stopped_before_the_copy_runs(tmp_path):
    """A background process that outlives a failed step, as a server holds a port, must be gone
    before the copy runs, or a real break would pass as a product that was already failing."""
    pid_file = tmp_path / "left-running.txt"
    step = f'test -f old-build.txt || {{ sleep 60 & echo $! > "{pid_file}"; exit 3; }}; kill -0 "$(cat "{pid_file}")" 2>/dev/null && exit 4; exit 0'
    done, shown, _ = run_beside_a_copy(tmp_path, [step])
    assert done.returncode == 1 and "| failed (3) | passed |" in shown, shown


@needs_node
def test_the_real_run_and_the_copy_do_not_share_a_temporary_folder(tmp_path):
    seen = tmp_path / "seen.txt"
    done, _, _ = run_beside_a_copy(tmp_path, [f'echo "$TMPDIR" >> "{seen}"; exit 3'])
    assert done.returncode == 0, done.stderr
    first, second = seen.read_text(encoding="utf-8").split()
    assert first != second


@needs_node
def test_with_no_copy_a_failed_step_is_red(tmp_path):
    import json

    product = tmp_path / "product"
    product.mkdir()
    done = canary("run", str(product), STEPS=json.dumps(["exit 3"]), BASELINE_DIR=str(tmp_path / "nowhere"), GITHUB_STEP_SUMMARY=str(tmp_path / "summary.md"))
    assert done.returncode == 1 and "Without this change" not in (tmp_path / "summary.md").read_text(encoding="utf-8")


def test_the_copy_is_taken_before_vendoring_and_a_rerun_always_tests():
    steps = steps_of("canary.yml")
    order = list(steps)
    keep = "Keep a copy of the product without the new build"
    vendor = "Vendor the new build into the product, with the options its manifest records"
    assert order.index(keep) < order.index(vendor) and steps[keep]["run"].strip() == 'cp -a product "$RUNNER_TEMP/product-baseline"'
    text = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    assert "BASELINE_DIR: ${{ runner.temp }}/product-baseline" in text
    assert "id: restore\n        if: steps.plan.outputs.run == 'true' && github.run_attempt == '1'\n" in text


def test_only_a_run_in_which_every_product_passed_outright_saves_the_marker():
    steps = steps_of("canary.yml")
    text = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    assert steps["Note that this product passed outright"]["if"] == "steps.checks.outputs.clean == 'true'"
    assert "name: canary-clean-${{ needs.plan.outputs.key }}-${{ strategy.job-index }}" in text, "a pass counts for these inputs alone"
    assert "pattern: canary-clean-${{ needs.plan.outputs.key }}-*" in text
    assert re.search(r"actions/upload-artifact@\S+ # \S+\n        if: steps\.checks\.outputs\.clean == 'true'\n        continue-on-error: true\n", text)
    write = steps["Write the marker when every product passed outright"]["run"]
    assert 'if ! [ "$passed" -eq "$COUNT" ]' in write and write.index("-eq") < write.index("mkdir canary-marker") < write.index("save=true")
    assert "COUNT: ${{ needs.plan.outputs.count }}" in text
    assert re.search(r"actions/cache/save@\S+ # \S+\n        if: steps\.write\.outputs\.save == 'true'\n", text)


def test_a_product_that_cannot_be_prepared_is_a_warning_and_is_not_tried():
    steps = steps_of("canary.yml")
    text = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    assert "id: seed\n        continue-on-error: true\n" in text
    assert "id: install\n        if: steps.seed.outcome == 'success'\n        continue-on-error: true\n" in text
    assert "::warning" in steps["Warn when the product could not be prepared"]["run"]
    for name in ("Keep a copy of the product without the new build", "Vendor the new build into the product, with the options its manifest records", "Run the product's own checks"):
        assert steps[name]["if"] == "steps.install.outcome == 'success'"


@needs_node
def test_a_later_run_with_nothing_changed_finds_the_marker_and_skips(tmp_path):
    """The record job writes ``canary-marker/note.txt``; the plan job restores it from the cache
    on the next run with the same key. Here the folder is put where the cache would put it."""
    summary, out = tmp_path / "summary.md", tmp_path / "output.txt"
    environment = {"GITHUB_STEP_SUMMARY": str(summary), "GITHUB_OUTPUT": str(out)}
    note = tmp_path / "canary-marker" / "note.txt"

    done = canary("marker-note", str(note), **environment)          # first run: no marker
    assert done.returncode == 0 and read_outputs(out)["skip"] == "false" and not summary.exists()

    steps = steps_of("canary.yml")
    write = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    assert "canary-marker/note.txt" in write and "key: canary-ok-${{ needs.plan.outputs.key }}" in write
    assert steps["Skip when the marker is found"]["run"].strip() == "node browser/scripts/canary.mjs marker-note canary-marker/note.txt"
    note.parent.mkdir()
    note.write_text("https://github.com/example/toolkit/actions/runs/42 (commit abc)\n", encoding="utf-8")
    out.unlink()
    done = canary("marker-note", str(note), **environment)          # the re-run: marker restored
    assert done.returncode == 0 and read_outputs(out)["skip"] == "true"
    shown = summary.read_text(encoding="utf-8")
    assert "Skipped (neutral)" in shown and "actions/runs/42" in shown


@needs_node
def test_the_vendor_step_passes_the_options_the_product_recorded(tmp_path):
    """Run against a fake toolkit whose vendor script prints its arguments."""
    import json

    toolkit, product = tmp_path / "toolkit", tmp_path / "product"
    (toolkit / "browser" / "scripts").mkdir(parents=True)
    (toolkit / "browser" / "scripts" / "vendor.mjs").write_text("console.log(JSON.stringify(process.argv.slice(2)));\n")
    folder = product / "vendor" / "cardvision-browser"
    folder.mkdir(parents=True)
    manifest = {"options": {"opencv": True, "ortWasm": False, "nodeTools": True, "host": True, "harness": False}, "unmanaged": ["notes/"]}
    (folder / "cardvision-vendor.json").write_text(json.dumps(manifest))
    done = canary("vendor", str(toolkit), str(product), "vendor/cardvision-browser")
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout.strip().splitlines()[-1]) == ["--into", str(folder), "--no-ort-wasm", "--node-tools", "--host", "--unmanaged", "notes/"]
    # A product on the WebAssembly-only runtime is vendored on it again; the default runtime adds no flag.
    for runtime, flags in (("wasm", ["--runtime", "wasm"]), ("all", [])):
        (folder / "cardvision-vendor.json").write_text(json.dumps({"options": {"opencv": True, "ortWasm": True, "nodeTools": False, "runtime": runtime}}))
        done = canary("vendor", str(toolkit), str(product), "vendor/cardvision-browser")
        assert done.returncode == 0, done.stderr
        assert json.loads(done.stdout.strip().splitlines()[-1]) == ["--into", str(folder), *flags]
    missing = canary("vendor", str(toolkit), str(product), "elsewhere")
    assert missing.returncode == 1 and "no vendored runtime" in missing.stderr


@needs_node
def test_the_product_s_opencv_files_are_borrowed_only_when_it_vendors_them(tmp_path):
    import json

    toolkit, product = tmp_path / "toolkit", tmp_path / "product"
    folder = product / "v"
    folder.mkdir(parents=True)
    manifest = folder / "cardvision-vendor.json"
    manifest.write_text(json.dumps({"options": {"opencv": False}}))
    done = canary("seed-opencv", str(toolkit), str(product), "v")
    assert done.returncode == 0 and not (toolkit / "browser" / "vendor").exists()
    manifest.write_text(json.dumps({"options": {"opencv": True}}))
    assert canary("seed-opencv", str(toolkit), str(product), "v").returncode == 1      # files missing
    for name in ("opencv.mjs", "opencv_js.wasm", "opencv.mjs.LEGAL.txt"):
        (folder / name).write_text(name)
    done = canary("seed-opencv", str(toolkit), str(product), "v")
    assert done.returncode == 0 and (toolkit / "browser" / "vendor" / "opencv" / "opencv.mjs").read_text() == "opencv.mjs"


@needs_node
def test_the_run_step_reports_every_step_and_fails_when_one_fails(tmp_path):
    summary = tmp_path / "summary.md"
    product = tmp_path / "product"
    product.mkdir()
    import json

    steps = json.dumps(["echo fine", "exit 3", "echo still runs > ran.txt", 'test "$CARDVISION_CANARY" = 1'])
    done = canary("run", str(product), STEPS=steps, TARGET_REPO="example/product", TARGET_SHA=PRODUCT_SHA, GITHUB_STEP_SUMMARY=str(summary))
    shown = summary.read_text(encoding="utf-8")
    assert done.returncode == 1 and (product / "ran.txt").exists()
    assert "example/product at 0123456789ab: 1 of 4 step(s) failed" in shown
    assert "| <code>echo fine</code> | passed |" in shown and "| <code>exit 3</code> | failed (3) |" in shown
    # Each step can tell it runs in the canary.
    assert "| <code>test &#34;$CARDVISION_CANARY&#34; = 1</code> | passed |" in shown
    done = canary("run", str(product), STEPS=json.dumps(["true"]), TARGET_SHA=PRODUCT_SHA, GITHUB_STEP_SUMMARY=str(tmp_path / "ok.md"))
    assert done.returncode == 0


@needs_node
def test_a_step_is_written_into_the_summary_table_as_text(tmp_path):
    """A backslash, a pipe, markup or a line break in a step's command cannot end its cell,
    escape the next character or become HTML: each is written as an entity inside <code>."""
    summary = tmp_path / "summary.md"
    product = tmp_path / "product"
    product.mkdir()
    import json

    step = "echo 'a\\|b <i>c</i> & `d`'\ntrue"
    done = canary("run", str(product), STEPS=json.dumps([step]), TARGET_SHA=PRODUCT_SHA, GITHUB_STEP_SUMMARY=str(summary))
    assert done.returncode == 0
    row = next(line for line in summary.read_text(encoding="utf-8").splitlines() if line.startswith("| <code>"))
    assert row == "| <code>echo &#39;a&#92;&#124;b &#60;i&#62;c&#60;/i&#62; &#38; &#96;d&#96;&#39; true</code> | passed |"


def test_the_canary_skip_criteria_are_wired_through_the_marker():
    """The restore and the save name one folder and one key; the plan job's ``run`` output holds
    the marker skip, which only a cache hit can set; the targets run only when ``run`` is true; and
    the marker is recorded only when every target passed."""
    text = (WORKFLOWS / "canary.yml").read_text(encoding="utf-8")
    restore = re.search(r"actions/cache/restore@\S+ # \S+\n\s+with:\n\s+path: (\S+)\n\s+key: (.+)\n", text)
    save = re.search(r"actions/cache/save@\S+ # \S+\n\s+if: .+\n\s+with:\n\s+path: (\S+)\n\s+key: (.+)\n", text)
    assert restore and save and restore.group(1) == save.group(1) == "canary-marker"
    assert restore.group(2) == "canary-ok-${{ steps.plan.outputs.key }}"
    assert save.group(2) == "canary-ok-${{ needs.plan.outputs.key }}"
    assert "run: ${{ steps.plan.outputs.run == 'true' && steps.marker.outputs.skip != 'true' }}" in text
    steps = steps_of("canary.yml")
    assert steps["Skip when the marker is found"]["if"] == "steps.plan.outputs.run == 'true' && steps.restore.outputs.cache-hit == 'true'"
    assert re.search(r"name: Look for an earlier passing run of the same inputs\n\s+id: restore\n", text)
    assert "    needs: plan\n    if: needs.plan.outputs.run == 'true'\n" in text
    assert re.search(r"    needs: \[plan, targets\]\n    if: .*needs\.targets\.result == 'success'", text)


def test_the_canary_chrome_step_stops_on_a_failed_pipe():
    assert "set -euo pipefail" in steps_of("canary.yml")["Install Chrome for Testing and puppeteer-core"]["run"]


def test_every_workflow_installs_the_same_pinned_ffmpeg_within_a_time_limit():
    """A slow package server can hold a job for many minutes, so no workflow
    installs ffmpeg from Ubuntu's packages, and a stalled download stops the step early."""
    names = ("tests.yml", "browser.yml", "canary.yml")
    scripts = {steps_of(name)["Install ffmpeg"]["run"] for name in names}
    assert len(scripts) == 1
    script = scripts.pop()
    assert "sha256sum --check --strict" in script and "--max-time 120" in script and "--retry 3" in script
    # A binary that cannot run must fail the step: the version line is read through a pipe.
    assert script.startswith("set -euo pipefail\n") or "\nset -euo pipefail\n" in script
    for name in names:
        text = (WORKFLOWS / name).read_text(encoding="utf-8")
        assert "apt-get" not in text, name
        assert re.search(r"- name: Install ffmpeg\n(?:        if: .*\n)?        timeout-minutes: 5\n", text), name


def test_every_pull_request_workflow_cancels_superseded_runs():
    """Pushing a newer commit to a pull request cancels in-progress runs of every PR workflow."""
    for name in ("tests.yml", "browser.yml", "quickstart.yml", "manifests.yml", "dco.yml", "no-binaries.yml", "canary.yml"):
        text = (WORKFLOWS / name).read_text(encoding="utf-8")
        assert re.search(r"^concurrency:\n  group: ", text, re.M), name
        assert re.search(r"  cancel-in-progress: (true|\$\{\{ github\.event_name == 'pull_request' \}\})\n", text), name


def test_the_scope_scripts_route_pr_changes_accurately(tmp_path, tools):
    """Run the real scope steps from tests.yml, browser.yml, quickstart.yml and manifests.yml
    against synthetic pull-request commits in a temporary git repository."""
    if shutil.which("git") is None:
        pytest.skip("git is not installed")
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "README.md").write_text("base\n", encoding="utf-8")
    git(repo, "init", "--quiet")
    git(repo, "add", "-A")
    git(repo, "commit", "--quiet", "-m", "base")
    base = git(repo, "rev-parse", "HEAD")

    def run_scope(workflow: str, step_name: str, changed: list[str], event: str = "pull_request") -> dict[str, str]:
        git(repo, "checkout", "--quiet", "-B", "pr", base)
        for rel in changed:
            target = repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("changed\n", encoding="utf-8")
        git(repo, "add", "-A")
        git(repo, "commit", "--quiet", "-m", "change")
        out = tmp_path / "out.txt"
        out.unlink(missing_ok=True)
        done = run_step(steps_of(workflow)[step_name]["run"], repo, {**tools, "EVENT": event, "GITHUB_OUTPUT": str(out)})
        assert done.returncode == 0, done.stdout + done.stderr
        return read_outputs(out)

    tests_step = "Decide which Python checks this change needs"
    # Docs-only PR skips full Python shards, lint and training.
    assert run_scope("tests.yml", tests_step, ["docs/guide.md"]) == {
        "lint": "false", "python": "false", "training": "false", "all_versions": "false",
    }
    # Non-training Python PR runs lint + Python 3.12 only (no PyTorch, no 3.11/3.13/3.14).
    assert run_scope("tests.yml", tests_step, ["cardvision/try_game/run.py"]) == {
        "lint": "true", "python": "true", "training": "false", "all_versions": "false",
    }
    # Augmentation/training PR runs lint + Python 3.12 + Training tests.
    assert run_scope("tests.yml", tests_step, ["cardvision/augment/crop.py"]) == {
        "lint": "true", "python": "true", "training": "true", "all_versions": "false",
    }
    # Lockfile / packaging PR runs all four Python versions + training.
    assert run_scope("tests.yml", tests_step, ["requirements-lock.txt"]) == {
        "lint": "false", "python": "true", "training": "true", "all_versions": "true",
    }
    # Push to main always runs everything.
    assert run_scope("tests.yml", tests_step, ["docs/guide.md"], event="push") == {
        "lint": "true", "python": "true", "training": "true", "all_versions": "true",
    }

    # Browser, quickstart and manifests scope checks.
    browser_step = "Decide whether this change affects the browser runtime"
    assert run_scope("browser.yml", browser_step, ["docs/guide.md"]) == {"run": "false"}
    assert run_scope("browser.yml", browser_step, ["browser/src/pipeline.ts"]) == {"run": "true"}

    qs_step = "Decide whether this change affects the beginner path"
    assert run_scope("quickstart.yml", qs_step, ["cardvision/spatial/index.py"]) == {"run": "false"}
    assert run_scope("quickstart.yml", qs_step, ["docs/quickstart.md"]) == {"run": "true"}

    man_step = "Decide whether this change affects label manifests"
    assert run_scope("manifests.yml", man_step, ["browser/src/index.ts"]) == {"run": "false"}
    assert run_scope("manifests.yml", man_step, ["data/example.manifest.jsonl"]) == {"run": "true"}


def test_the_gate_jobs_pass_on_skipped_and_fail_on_failure_or_cancelled(tmp_path, tools):
    """Gate jobs accept skipped scoped jobs, but fail on any failure, cancellation or failed scope."""
    script = steps_of("tests.yml")["Every selected check passed"]["run"]
    ok = run_step(script, tmp_path, {**tools, "RESULTS": "scope=success lint=success repo-checks=skipped tests-3-12=success training=skipped"})
    assert ok.returncode == 0, ok.stdout + ok.stderr
    for bad in (
        "scope=success lint=failure tests-3-12=success",
        "scope=success lint=success tests-3-12=cancelled",
        "scope=skipped lint=skipped tests-3-12=skipped",
        "scope=failure lint=skipped tests-3-12=skipped",
    ):
        done = run_step(script, tmp_path, {**tools, "RESULTS": bad})
        assert done.returncode != 0, bad
