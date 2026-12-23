"""Offline tests for `connection.py update`: an installed skill replaces itself with the
one its library has now, or stays exactly as it was.

Run directly:
  python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_update.py'
"""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

import test_connection as shared

SECRET = "update-secret-" + "u" * 29
OLD, NEW = "0a1b2c3d", "4e5f6a7b"


def _package(version: str | None, *, headers: bytes | None = None) -> bytes:
    """A skill package as the build makes it, whose contents name their version."""
    line = f"\nskill 版本：`{version}`\n" if version else ""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("sciretriever/SKILL.md", f"# Synthetic skill\n{line}\nbody of {version}\n")
        for name in ("connection.py", "mcp_headers.py"):
            data = (shared.SCRIPTS / name).read_bytes()
            if name == "mcp_headers.py" and headers is not None:
                data = headers
            zf.writestr(f"sciretriever/scripts/{name}", data)
    return buf.getvalue()


def _tree(root: Path) -> dict[str, tuple[bytes, int]]:
    return {
        str(path.relative_to(root)): (path.read_bytes(), path.stat().st_mtime_ns)
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }


class UpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="sciretriever-update-")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve() / "a home"
        self.library = shared._SyntheticAuthServer(SECRET, skill_zip=_package(OLD))
        self.addCleanup(self.library.close)

    def _run(self, script: Path, *args: str, cwd: Path | None = None):
        res = subprocess.run(
            [sys.executable, "-I", "-B", str(script), *args],
            env={
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
            },
            cwd=cwd,
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
        self.assertNotIn(SECRET, res.stdout + res.stderr)
        return res

    def _install(self, skill: str, config: str | None = None) -> tuple[Path, Path]:
        """What `setup` leaves for one Agent: its skill and its connection directory."""
        skill_dir = self.home / skill
        config_dir = self.home / (config or ".config/sciretriever")
        config_dir.mkdir(parents=True, mode=0o700)
        key = config_dir / "web-key"
        key.write_text(SECRET + "\n", encoding="utf-8")
        key.chmod(0o600)
        res = self._run(
            shared.SCRIPTS / "connection.py",
            "setup",
            *(["--config-dir", str(config_dir)] if config else []),
            "--address",
            self.library.address,
            "--key-file",
            str(key),
            "--skill-dir",
            str(skill_dir),
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return skill_dir, config_dir

    def _update(self, skill_dir: Path, cwd: Path | None = None):
        return self._run(skill_dir / "scripts" / "connection.py", "update", cwd=cwd)

    def test_replaces_itself_once_and_then_says_it_is_current(self):
        skill_dir, config_dir = self._install(".claude/skills/sciretriever")
        connection = _tree(config_dir)
        self.library.skill_zip = _package(NEW)

        # Also from inside the directory that is replaced.
        res = self._update(skill_dir, cwd=skill_dir)
        self.assertEqual((res.returncode, res.stderr), (0, ""))
        self.assertIn(f"从 {OLD} 更新到 {NEW}", res.stdout)
        self.assertIn(f"body of {NEW}", (skill_dir / "SKILL.md").read_text(encoding="utf-8"))
        self.assertEqual([p.name for p in skill_dir.parent.iterdir()], ["sciretriever"])

        installed = _tree(skill_dir)
        res = self._update(skill_dir)
        self.assertEqual((res.returncode, res.stderr), (0, ""))
        self.assertIn(f"已是最新（{NEW}）", res.stdout)
        self.assertEqual(_tree(skill_dir), installed)
        # Neither the key nor the rest of the connection was written.
        self.assertEqual(_tree(config_dir), connection)

    def test_a_skill_without_a_version_is_an_old_one(self):
        self.library.skill_zip = _package(None)
        skill_dir, _ = self._install(".claude/skills/sciretriever")
        self.library.skill_zip = _package(NEW)
        res = self._update(skill_dir)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f"从 没有版本号的旧版 更新到 {NEW}", res.stdout)

    def test_keeps_the_connection_directory_the_skill_recorded(self):
        # Another Agent on the same computer has the default connection.
        other, _ = self._install(".claude/skills/sciretriever")
        skill_dir, config_dir = self._install(
            ".agents/skills/sciretriever", ".config/sciretriever-codex"
        )
        untouched = _tree(other)
        self.library.skill_zip = _package(NEW)
        res = self._update(skill_dir)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(
            (skill_dir / "connection-dir").read_text(encoding="utf-8").strip(),
            str(config_dir),
        )
        self.assertEqual(_tree(other), untouched)
        helper = self._run_headers(skill_dir)
        self.assertEqual(helper, {"Authorization": "Bearer " + SECRET})

    def _run_headers(self, skill_dir: Path) -> dict:
        res = subprocess.run(
            [sys.executable, "-I", "-B", str(skill_dir / "scripts" / "mcp_headers.py")],
            env={"HOME": str(self.home), "USERPROFILE": str(self.home)},
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        return json.loads(res.stdout)

    def test_leaves_the_skill_as_it_was_when_anything_fails(self):
        skill_dir, config_dir = self._install(
            ".agents/skills/sciretriever", ".config/sciretriever-codex"
        )
        before = _tree(skill_dir)
        whole = _package(NEW)
        flipped = bytearray(whole)
        flipped[whole.index(b"body of")] ^= 0xFF
        cases = {
            "cut short": whole[: len(whole) // 2],
            "damaged": bytes(flipped),
            "not a package": b"<html></html>",
            "does not run once in place": _package(NEW, headers=b"raise SystemExit(1)\n"),
        }
        for label, data in cases.items():
            with self.subTest(label):
                self.library.skill_zip = data
                res = self._update(skill_dir)
                self.assertEqual(res.returncode, 1)
                self.assertIn("安装 skill 失败", res.stderr)
                self.assertEqual(res.stdout, "")
                self.assertEqual(_tree(skill_dir), before)
                self.assertFalse(skill_dir.with_name("sciretriever.old").exists())

        connection = _tree(config_dir)
        with self.subTest("refused key"):
            self.library.expected_key = "another-" + "k" * 35
            res = self._update(skill_dir)
            self.assertEqual(res.returncode, 1)
            self.assertIn("login-failed", res.stderr)
        with self.subTest("no library"):
            (config_dir / "address").write_text("http://127.0.0.1:9\n", encoding="utf-8")
            res = self._update(skill_dir)
            self.assertEqual(res.returncode, 1)
            self.assertIn("连不上文献库", res.stderr)
        self.assertEqual(_tree(skill_dir), before)
        self.assertEqual(_tree(config_dir)["web-key"], connection["web-key"])

    def test_refuses_to_replace_the_sources_or_a_program_on_its_own(self):
        repository = self.home / "repository"
        sources = repository / "skills" / "sciretriever"
        shutil.copytree(shared.SCRIPTS, sources / "scripts")
        (sources / "SKILL.md").write_text("# Sources\n", encoding="utf-8")
        (repository / "scripts").mkdir()
        (repository / "scripts" / "build-agent-access.mjs").touch()
        alone = self.home / "downloads" / "x" / "connection.py"
        alone.parent.mkdir(parents=True)
        shutil.copy2(shared.SCRIPTS / "connection.py", alone)
        for script in (sources / "scripts" / "connection.py", alone):
            res = self._run(script, "update")
            self.assertEqual(res.returncode, 2)
            self.assertIn("没有改动", res.stderr)
        self.assertEqual((sources / "SKILL.md").read_text(encoding="utf-8"), "# Sources\n")
        self.assertEqual(self.library.calls, [])


if __name__ == "__main__":
    unittest.main()
