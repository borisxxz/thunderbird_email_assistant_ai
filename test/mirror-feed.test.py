"""Run the release mirror on two disposable file remotes. Requires Bash and Git."""
import json
import os
import sys
from pathlib import Path
import runpy
import shutil
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile


SOURCE = Path(__file__).resolve().parent
MAIN = "refs/heads/main"
FEED = "updates-cnb.json"

# The real promote command must validate the downloaded bytes on every retry.
OFFLINE = """
from pathlib import Path
import io, sys, urllib.request
base = Path(__file__).parent
def download(url, timeout):
    assert url == (base / 'url').read_text()
    (base / 'downloaded').touch()
    reply = io.BytesIO((base / 'served.xpi').read_bytes())
    reply.url, reply.status = url, 200
    return reply
def audit(event, args):
    if event in ('socket.connect', 'socket.getaddrinfo'):
        raise AssertionError('Network disabled')
sys.addaudithook(audit)
urllib.request.urlopen = download
"""


def test(tmp):
    env = dict(PATH="/usr/bin:/bin", HOME=str(tmp), GIT_ALLOW_PROTOCOL="file",
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0",
               GIT_AUTHOR_NAME="Fixture", GIT_AUTHOR_EMAIL="test@localhost",
               GIT_COMMITTER_NAME="Fixture", GIT_COMMITTER_EMAIL="test@localhost",
               PYTHONPATH=str(tmp), PYTHONDONTWRITEBYTECODE="1")

    # The WindowsApps bash launcher expects Linux paths and starts WSL.
    # Use Git for Windows with the current interpreter and the same offline
    # audit hook as CI. Keep the child environment isolated from credentials.
    shell = 'bash'
    if os.name == 'nt':
        root = Path(shutil.which('git')).resolve().parents[1]
        shell = root / 'bin' / 'bash.exe'
        if not shell.exists():
            raise RuntimeError('Run this test with Git for Windows on PATH')
        init = tmp / 'bash-init'
        init.write_bytes(b'python3() { "$TEST_PYTHON" "$@"; }\n')
        env.update(SystemRoot=os.environ['SystemRoot'], PATH=os.pathsep.join(
            str(root / d) for d in ('bin', 'usr/bin', 'cmd')),
            BASH_ENV=init.as_posix(), TEST_PYTHON=Path(sys.executable).as_posix(),
            TEMP=str(tmp), TMP=str(tmp), PYTHONUTF8='1')

    def git(repo, *args, data=None):
        return subprocess.check_output(["git", *args], cwd=repo, env=env, input=data.encode() if data is not None else None,
                                       timeout=60).decode().strip()

    origin, cnb, seed = (tmp / x for x in ("origin", "cnb", "seed"))
    for path in (origin, cnb):
        git(tmp, "init", "-q", "--bare", "--initial-branch=main", path)
    git(tmp, "init", "-q", "--initial-branch=main", seed)
    (seed / "test").mkdir()
    for name in ("mirror-tag.sh", "release-check.py"):
        (seed / "test" / name).write_bytes((SOURCE / name).read_bytes().replace(b'\r\n', b'\n'))
    shutil.copyfile(SOURCE.parent / "manifest.json", seed / "manifest.json")
    tool = runpy.run_path(str(seed / "test/release-check.py"))
    tag = tool["TAG"]
    ref = "refs/tags/" + tag
    expected = tool["update"]("cnb")
    entry = expected["addons"][tool["GECKO"]["id"]]["updates"][0]
    (tmp / "url").write_text(entry["update_link"])
    (tmp / "sitecustomize.py").write_text(OFFLINE)
    downloaded = tmp / "downloaded"
    reference = tmp / tool["asset"]("cnb")
    manifest = tool["MANIFEST"]
    tool["GECKO"]["update_url"] = tool["CNB"]
    files = set(manifest["icons"].values()) | set(manifest["background"].get("scripts", []))
    if "page" in manifest["background"]:
        files.update([manifest["background"]["page"], "background-bundle.js"])
    for api in manifest.get("experiment_apis", {}).values():
        files.update([api["parent"]["script"], api["schema"]])

    def package(path, payload):
        with ZipFile(path, "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
            for name in sorted(files):
                archive.writestr(name, payload)

    package(reference, "fixture")
    served = tmp / "served.xpi"
    package(served, "fixture")
    current = json.dumps(expected, indent=2) + "\n"
    entry["version"] = "0.0.0"
    (seed / FEED).write_text(json.dumps(expected))
    git(seed, "add", ".")
    git(seed, "commit", "-qm", "previous")
    previous = git(seed, "rev-parse", "HEAD")
    git(seed, "push", "-q", cnb, "main")
    git(seed, "commit", "-qm", "release", "--allow-empty")
    tip = git(seed, "rev-parse", "HEAD")
    git(seed, "tag", "-a", tag, "-m", "release")
    obj = git(seed, "rev-parse", ref)
    git(seed, "push", "-q", origin, "main", ref)

    def refs():
        return tuple(git(remote, "show-ref") for remote in (origin, cnb))

    def attempt(label, success=False, writes=False, verify=False):
        before = refs()
        downloaded.unlink(missing_ok=True)
        with TemporaryDirectory(dir=tmp) as folder:
            git(tmp, "clone", "-q", "--no-local", origin, folder)
            git(folder, "remote", "add", "cnb", cnb)
            git(folder, "switch", "-q", "--detach", tag)
            def commits():
                objects = git(folder, "cat-file", "--batch-all-objects",
                              "--batch-check=%(objecttype) %(objectname)")
                return {line for line in objects.splitlines() if line.startswith("commit ")}
            known = commits()
            result = subprocess.run([shell, "test/mirror-tag.sh", tag, reference],
                                    cwd=folder, env=env, capture_output=True, text=True, timeout=240 if os.name == "nt" else 30)
            assert (result.returncode == 0) == success, (label, result.stdout, result.stderr)
            if label != "interrupt":
                assert commits() == known, label
            if not writes:
                assert refs() == before, label
            if verify:
                assert downloaded.exists(), label
            print("ok:", label)

    # Reject the final push only. GitHub now has a verified feed, CNB has the tag.
    hook = cnb / "hooks/pre-receive"
    hook.write_bytes((f'#!/bin/sh\nread old new ref\nif [ "$ref" = "{MAIN}" ] && '
                    f'[ "$old" = "{tip}" ]; then touch interrupted; exit 1; fi\n').encode())
    hook.chmod(0o755)
    attempt("interrupt", writes=True, verify=True)
    assert (cnb / "interrupted").exists()
    hook.unlink()
    promoted = git(origin, "rev-parse", MAIN)
    assert git(origin, "show", "-s", "--format=%P", promoted) == tip
    assert git(origin, "diff", "--name-only", tip, promoted) == FEED
    assert git(origin, "rev-parse", f"{promoted}:{FEED}") == git(origin, "hash-object", "--stdin", data=current)
    assert git(cnb, "rev-parse", MAIN) == tip and git(cnb, "rev-parse", ref) == obj

    package(served, "changed")
    attempt("mismatched asset", verify=True)
    package(served, "fixture")
    git(cnb, "update-ref", "-d", ref)
    attempt("missing CNB tag")
    git(cnb, "update-ref", ref, tip)
    attempt("different tag object, same commit")
    git(cnb, "update-ref", ref, obj)
    git(cnb, "update-ref", MAIN, previous)
    attempt("CNB behind release")
    other = git(cnb, "commit-tree", tip + "^{tree}", "-p", tip, "-m", "divergent")
    git(cnb, "update-ref", MAIN, other)
    attempt("divergent CNB main")
    git(cnb, "update-ref", MAIN, tip)

    def reject(label, content=current, mode="100644", extra=False, parents=(tip,)):
        blob = git(origin, "hash-object", "-w", "--stdin", data=content)
        tree = [line for line in git(origin, "ls-tree", tip).splitlines() if not line.endswith("\t" + FEED)]
        tree.append(f"{mode} blob {blob}\t{FEED}")
        if extra:
            tree.append(f"100644 blob {blob}\tother")
        oid = git(origin, "mktree", data="\n".join(tree) + "\n")
        args = [item for parent in parents for item in ("-p", parent)]
        commit = git(origin, "commit-tree", oid, *args, "-m", label)
        git(origin, "update-ref", MAIN, commit)
        attempt(label)

    reject("different feed", current.replace("https:", "http:"))
    reject("same JSON, different bytes", current.rstrip())
    reject("file mode changed", mode="100755")
    reject("extra file changed", extra=True)
    reject("merge commit", parents=(tip, previous))
    reject("later commit with identical tree", parents=(promoted,))
    git(origin, "update-ref", MAIN, promoted)
    attempt("retry", success=True, writes=True, verify=True)
    assert refs() == (f"{promoted} {MAIN}\n{obj} {ref}",) * 2
    attempt("already synchronized", success=True, verify=True)
    package(served, "changed")
    attempt("synchronized but asset changed", verify=True)


if __name__ == "__main__":
    with TemporaryDirectory() as directory:
        test(Path(directory))
