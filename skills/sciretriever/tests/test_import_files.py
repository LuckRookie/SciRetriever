"""Offline tests of the unified import_files.py program against a fake library
on loopback; synthetic files only.

Run through apps/server/test/skill-upload-files.test.ts, or directly with:
python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_*.py'
"""
import importlib.util
import io
import json
import secrets
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "import_files", Path(__file__).resolve().parents[1] / "scripts" / "import_files.py"
)
imp = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(imp)

PDF = b"%PDF-1.7\nSynthetic paper\n%%EOF\n"
BATCH = "87654321-4321-4321-4321-cba987654321"
FOLDER_A = "11111111-1111-4111-8111-111111111111"
FOLDER_B = "22222222-2222-4222-8222-222222222222"
FOLDER_DUP1 = "33333333-3333-4333-8333-333333333333"
FOLDER_DUP2 = "44444444-4444-4444-8444-444444444444"


class FakeLibrary:
    """Synthetic intake HTTP server for testing import_files.py."""

    def __init__(self, root):
        self.secret = secrets.token_urlsafe(32)
        self.folders = [
            {"folder_id": FOLDER_A, "parent_id": None, "name": "课题组", "position": 0},
            {"folder_id": FOLDER_B, "parent_id": None, "name": "精读", "position": 1},
            {"folder_id": FOLDER_DUP1, "parent_id": FOLDER_A, "name": "共享名", "position": 0},
            {"folder_id": FOLDER_DUP2, "parent_id": FOLDER_B, "name": "共享名", "position": 0},
        ]
        self.created = []
        self.data_parts = []
        self.file_items = []
        self.pending_files = []
        self.uploaded_pending = []
        self.finished_calls = 0
        self.state = "none"
        self.result = None
        self.phase = None
        self.previewed = False
        self.running_previews = 0
        self.metadata_polls = 0
        self.report_items = []
        self.report_summary = None
        library = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.headers.get("Authorization") != "Bearer " + library.secret:
                    return self.send_json(401, {"code": "login-failed"})
                base = "/api/v1/intake/batches/" + BATCH
                if self.path == "/api/v1/intake/folders":
                    return self.ok({"items": list(library.folders)})
                if self.path == "/api/v1/intake/batches":
                    req = json.loads(raw)["request"]
                    if req.get("path_folders") and len(req.get("folder_ids") or []) > 1:
                        return self.send_json(400, {"code": "intake-path-folders-parent"})
                    library.created.append(req)
                    library.state = "collecting"
                    library.result = None
                    library.phase = None
                    library.previewed = False
                    return self.ok({"batch": library._batch_obj()})
                if self.path == base + "/data":
                    if library.previewed or library.state != "collecting":
                        return self.send_json(409, {"code": "intake-batch-state"})
                    req = json.loads(raw)["request"]
                    for existing in library.data_parts:
                        if existing["sequence"] == req["sequence"]:
                            if existing["data"] == req["data"]:
                                return self.ok({"batch": library._batch_obj()})
                            return self.send_json(409, {"code": "intake-data-conflict"})
                    library.data_parts.append(req)
                    return self.ok({"batch": library._batch_obj()})
                if self.path == base + "/file-items":
                    if library.previewed or library.state != "collecting":
                        return self.send_json(409, {"code": "intake-batch-state"})
                    name = urllib.parse.unquote(self.headers["X-Sciretriever-File-Name"])
                    relative = self.headers.get("X-Sciretriever-Relative-Path")
                    item_id = f"{len(library.file_items):08d}-0000-4000-8000-000000000000"
                    rejected = not raw.startswith(b"%PDF")
                    item = {
                        "item_id": item_id,
                        "origin": "file",
                        "external_id": "file:" + item_id,
                        "title": None,
                        "file_name": name,
                        "possible_duplicates": [],
                        "unpaired": False,
                        "disposition": "rejected" if rejected else None,
                        "recognition": None,
                        "relative": urllib.parse.unquote(relative) if relative else None,
                    }
                    if rejected:
                        item["reason"] = "pdf-invalid"
                    library.file_items.append(item)
                    return self.ok({"item": {k: v for k, v in item.items() if k != "relative"}})
                if self.path == base + "/items":
                    return self.ok(
                        {
                            "items": [
                                {k: v for k, v in i.items() if k != "relative"}
                                for i in library.file_items
                            ],
                            "next_cursor": None,
                        }
                    )
                if self.path == base + "/preview":
                    library.previewed = True
                    if library.running_previews > 0:
                        library.running_previews -= 1
                        return self.ok(
                            {
                                "batch": library._batch_obj(),
                                "recognition": {
                                    "state": "running",
                                    "recognized": 0,
                                    "total": max(1, len(library.file_items)),
                                },
                                "summary": {"records": {}},
                            }
                        )
                    library._finish_recognition()
                    return self.ok(
                        {
                            "batch": library._batch_obj(),
                            "recognition": {
                                "state": "done",
                                "recognized": len(library.file_items),
                                "total": len(library.file_items),
                            },
                            "summary": library._build_summary(),
                        }
                    )
                if self.path == base + "/status":
                    if library.state == "running" and library.phase == "metadata":
                        if library.metadata_polls > 0:
                            library.metadata_polls -= 1
                        else:
                            library._finish_metadata()
                    return self.ok({"batch": library._batch_obj()})
                if self.path == base + "/files":
                    req = json.loads(raw)["request"]
                    pending_only = req.get("pending", True)
                    listed = [
                        f for f in library.pending_files if (not pending_only or f["status"] == "pending")
                    ]
                    return self.ok({"items": listed, "next_cursor": None})
                if self.path.startswith(base + "/files/") and self.path.endswith("/bytes"):
                    file_id = urllib.parse.unquote(self.path.split("/")[-2])
                    for entry in library.pending_files:
                        if entry["file_id"] == file_id:
                            entry["status"] = "uploaded"
                            library.uploaded_pending.append(file_id)
                            return self.ok({"file": dict(entry)})
                    return self.send_json(404, {"code": "intake-file-missing"})
                if self.path == base + "/finish":
                    if library.state == "running" and library.phase == "metadata":
                        return self.send_json(409, {"code": "intake-metadata-pending"})
                    library.finished_calls += 1
                    library.state = "finished"
                    library.phase = None
                    library._recompute_result()
                    return self.ok({"batch": library._batch_obj()})
                if self.path == base + "/report":
                    return self.ok(
                        {
                            "batch": library._batch_obj(),
                            "estimated": False,
                            "summary": library._build_summary(),
                            "items": list(library.report_items),
                            "next_cursor": None,
                        }
                    )
                return self.send_json(404, {"code": "route-missing"})

            def ok(self, result):
                self.send_json(200, {"protocol_version": 1, "result": result})

            def send_json(self, status, value):
                data = json.dumps(value, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.config = Path(root) / "connection"
        self.config.mkdir(mode=0o700)
        (self.config / "address").write_text(
            "http://127.0.0.1:" + str(self.server.server_port), encoding="utf-8"
        )
        key_file = self.config / "web-key"
        key_file.write_text(self.secret, encoding="utf-8")
        key_file.chmod(0o600)
        (self.config / "connection.json").write_text(
            json.dumps({"version": 1, "key_file": str(key_file)}), encoding="utf-8"
        )
        (self.config / "connection.json").chmod(0o600)

    def _batch_obj(self):
        rec = None
        if self.state == "collecting":
            rec = {
                "state": "running" if self.previewed else "idle",
                "recognized": 0,
                "total": len(self.file_items),
            }
        progress = (
            {
                "phase": self.phase,
                "processed_items": 0 if self.phase == "metadata" else len(self.file_items),
                "total_items": max(1, len(self.file_items)),
            }
            if self.state == "running"
            else None
        )
        return {
            "batch_id": BATCH,
            "state": self.state,
            "result": self.result,
            "file_items": len(self.file_items),
            "recognition": rec,
            "progress": progress,
            "full_text": self._full_text_counts(),
        }

    def _finish_recognition(self):
        self.state = "running"
        self.phase = "metadata"
        if self.metadata_polls == 0:
            self._finish_metadata()

    def _finish_metadata(self):
        if self.pending_files and any(f["status"] == "pending" for f in self.pending_files):
            self.state = "running"
            self.phase = "files"
        else:
            self.state = "finished"
            self.phase = None
            self._recompute_result()

    def _recompute_result(self):
        has_missing = any(f["status"] == "pending" for f in self.pending_files)
        has_problem = any(
            i.get("disposition") in ("conflict", "rejected", "excluded")
            for i in self.report_items
        ) or any(i.get("disposition") == "rejected" or i.get("unpaired") for i in self.file_items)
        self.result = "partial" if (has_missing or has_problem) else "completed"

    def _full_text_counts(self):
        if self.report_summary and "full_text" in self.report_summary:
            return self.report_summary["full_text"]
        return {"total": 2, "obtained": 1, "missing": 1, "exhausted": 0}

    def _build_summary(self):
        if self.report_summary is not None:
            summary = json.loads(json.dumps(self.report_summary))
            summary.setdefault("files", {})
            summary["files"]["uploaded"] = sum(
                1 for f in self.pending_files if f["status"] == "uploaded"
            ) + summary["files"].get("paired_uploaded", 0)
            summary["files"]["missing"] = sum(
                1 for f in self.pending_files if f["status"] == "pending"
            )
            summary["files"].pop("paired_uploaded", None)
            return summary
        rejected = sum(1 for i in self.file_items if i.get("disposition") == "rejected")
        created = len(self.file_items) - rejected
        last_req = self.created[-1] if self.created else {}
        path_folders = (
            {"created": 2, "reused": 1, "placed": created}
            if last_req.get("path_folders")
            else None
        )
        return {
            "records": {
                "created": created,
                "enriched": 0,
                "matched": 1,
                "restored": 1,
                "conflicts": 0,
                "possible_duplicates": 1,
                "rejected": rejected,
                "needs_metadata": 1,
            },
            "files": {
                "upload": 0,
                "hash": 0,
                "uploaded": created,
                "existing": 0,
                "conflicts": 0,
                "missing": sum(1 for f in self.pending_files if f["status"] == "pending"),
                "unpaired": sum(1 for i in self.file_items if i.get("unpaired")),
            },
            "full_text": self._full_text_counts(),
            "excluded": [],
            "path_folders": path_folders,
        }

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class ImportFilesTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="sciretriever-skill-import-files-")
        self.root = Path(self.temporary.name)
        self.library = FakeLibrary(self.root)

    def tearDown(self):
        self.library.close()
        self.temporary.cleanup()

    def run_cli(self, *argv):
        output = io.StringIO()
        code = imp.main(["--config-dir", str(self.library.config), *argv], output=output)
        text = output.getvalue()
        self.assertNotIn(self.library.secret, text)
        self.assertNotIn(str(self.root), text)
        return code, text

    def test_pdfs_only_collects_without_symlinks_and_prints_full_report(self):
        folder = self.root / "papers"
        (folder / "sub").mkdir(parents=True)
        (folder / ".hidden_dir").mkdir(parents=True)
        (folder / ".hidden_dir" / "ignored.pdf").write_bytes(PDF)
        (folder / "sub" / "one.pdf").write_bytes(PDF)
        (folder / "two.PDF").write_bytes(PDF)
        (folder / "broken.pdf").write_bytes(b"not a pdf")
        (folder / ".DS_Store").write_bytes(b"ignored hidden")
        (folder / "readme.md").write_text("# ignored markdown", encoding="utf-8")
        (folder / "linked.pdf").symlink_to(folder / "two.PDF")
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "secret.pdf").write_bytes(PDF)
        (folder / "linked-dir").symlink_to(outside)

        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["format"], "file")
        self.assertIsNone(self.library.created[0]["source"])
        self.assertTrue(self.library.created[0].get("path_folders"))
        self.assertEqual(
            sorted(i["relative"] for i in self.library.file_items),
            ["papers/broken.pdf", "papers/sub/one.pdf", "papers/two.PDF"],
        )
        self.assertIn(f"批次编号：{BATCH}", text)
        self.assertIn("新增 2 篇", text)
        self.assertIn("已在库 1 篇", text)
        self.assertIn("恢复 1 篇", text)
        self.assertIn("疑似重复 1 篇", text)
        self.assertIn("不接纳 1 篇", text)
        self.assertIn("书目待补 1 篇", text)
        self.assertIn("未配对的文件 0 个，未交的文件 0 个", text)
        self.assertIn("层级文件夹：新建 2 个，沿用 1 个，放入 2 篇。", text)
        self.assertIn("全文取得情况：共 2 篇，已有全文 1 篇，缺全文 1 篇，已穷尽 0 篇", text)
        self.assertIn("broken.pdf（pdf-invalid）", text)
        self.assertIn("未识别的文件（未提交，共 1 个）", text)
        self.assertIn("  readme.md", text)
        self.assertNotIn(".DS_Store", text)
        self.assertNotIn(".hidden_dir", text)
        self.assertNotIn("ignored.pdf", text)
        self.assertNotIn("secret.pdf", text)
        # Local state is cleared once finished report has been printed.
        self.assertFalse((self.library.config / imp.STATE_FILE).exists())

    def test_export_with_pdfs_pairs_uploads_pending_and_finishes(self):
        bundle = self.root / "bundle"
        (bundle / "files").mkdir(parents=True)
        (bundle / "extra").mkdir(parents=True)
        bib = (
            "@article{a,title={Paired paper},file={PDF:files/paired.pdf:application/pdf}}\n"
            "@article{b,title={Pending found},file={PDF:extra/found_later.pdf:application/pdf}}\n"
            "@article{c,title={Missing attachment},file={PDF:files/missing.pdf:application/pdf}}\n"
        )
        (bundle / "refs.bib").write_text(bib, encoding="utf-8")
        (bundle / "files" / "paired.pdf").write_bytes(PDF)
        (bundle / "extra" / "found_later.pdf").write_bytes(PDF)
        (bundle / "extra" / "orphan.pdf").write_bytes(PDF)
        (bundle / "notes.docx").write_bytes(b"PK\x03\x04unknown")

        self.library.pending_files = [
            {
                "file_id": "aaaa0000-0000-4000-8000-000000000001",
                "external_id": "extra\\found_later.pdf",  # Windows backslash normalized by upload_files.find
                "file_name": "found_later.pdf",
                "size_bytes": len(PDF),
                "expected_sha256": None,
                "action": "upload",
                "status": "pending",
                "reason": None,
            },
            {
                "file_id": "aaaa0000-0000-4000-8000-000000000002",
                "external_id": "files/missing.pdf",
                "file_name": "missing.pdf",
                "size_bytes": None,
                "expected_sha256": None,
                "action": "upload",
                "status": "pending",
                "reason": None,
            },
        ]
        self.library.report_items = [
            {
                "sequence": 0,
                "record_index": 0,
                "external_id": "orphan-ext",
                "file_name": "orphan.pdf",
                "disposition": "excluded",
                "reason": "unpaired-file",
            },
            {
                "sequence": 0,
                "record_index": 1,
                "external_id": "bad-rec",
                "title": "Broken Record Title",
                "disposition": "conflict",
                "reason": "identity-conflict",
            },
        ]
        self.library.report_summary = {
            "records": {
                "created": 3,
                "enriched": 1,
                "matched": 0,
                "restored": 0,
                "conflicts": 1,
                "possible_duplicates": 0,
                "rejected": 0,
                "needs_metadata": 0,
            },
            "files": {
                "paired_uploaded": 1,
                "existing": 0,
                "conflicts": 0,
                "unpaired": 1,
            },
            "full_text": {"total": 4, "obtained": 2, "missing": 2, "exhausted": 0},
            "excluded": [],
        }

        code, text = self.run_cli(str(bundle))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.created[0]["format"], "bibtex")
        self.assertFalse(self.library.created[0].get("path_folders", False))
        self.assertNotIn("层级文件夹：", text)
        self.assertEqual(self.library.created[0]["file_name"], "refs.bib")
        self.assertEqual(len(self.library.data_parts), 1)
        self.assertEqual(self.library.data_parts[0]["data"], bib)
        # Pending file found in given paths was uploaded, missing one was NOT guessed, and /finish ran.
        self.assertEqual(self.library.uploaded_pending, ["aaaa0000-0000-4000-8000-000000000001"])
        self.assertEqual(self.library.finished_calls, 1)
        self.assertEqual(self.library.state, "finished")
        self.assertIn("未配对的文件 1 个，未交的文件 1 个", text)
        self.assertIn("orphan.pdf（unpaired-file）", text)
        self.assertIn("Broken Record Title（identity-conflict）", text)
        self.assertIn("missing.pdf（file-not-found）", text)
        self.assertIn("notes.docx", text)

    def test_folder_resolution_by_name_and_id_and_rejects_missing_or_duplicate(self):
        pdf = self.root / "single.pdf"
        pdf.write_bytes(PDF)

        # Missing folder -> error, NO batch created.
        code, text = self.run_cli("--folder", "不存在的文件夹", str(pdf))
        self.assertEqual(code, 2, text)
        self.assertIn("找不到指定的文件夹", text)
        self.assertEqual(self.library.created, [])

        # Duplicate folder name -> error, NO batch created.
        code, text = self.run_cli("--folder", "共享名", str(pdf))
        self.assertEqual(code, 2, text)
        self.assertIn("重名", text)
        self.assertEqual(self.library.created, [])

        # Multiple --folder: one by unique name, one by ID, plus duplicate spec deduplicated.
        code, text = self.run_cli(
            "--folder", "课题组", "--folder", FOLDER_B, "--folder", "课题组", str(pdf)
        )
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["folder_ids"], [FOLDER_A, FOLDER_B])

        # Ambiguous leaf name can be disambiguated by full tree path.
        self.library.created.clear()
        code, text = self.run_cli("--folder", "课题组/共享名", str(pdf))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.created[0]["folder_ids"], [FOLDER_DUP1])
        self.assertFalse(self.library.created[0].get("path_folders", False))

        # Folder import without export enables path_folders and rejects >1 --folder without creating a batch.
        self.library.created.clear()
        pdf_dir = self.root / "tree"
        pdf_dir.mkdir()
        (pdf_dir / "a.pdf").write_bytes(PDF)
        code, text = self.run_cli("--folder", "课题组", "--folder", FOLDER_B, str(pdf_dir))
        self.assertEqual(code, 2, text)
        self.assertIn("至多只能指定一个", text)
        self.assertEqual(self.library.created, [])

        # Single --folder with folder import succeeds and passes both folder_ids and path_folders: true.
        code, text = self.run_cli("--folder", "课题组", str(pdf_dir))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["folder_ids"], [FOLDER_A])
        self.assertTrue(self.library.created[0].get("path_folders"))

    def test_format_detection_gb18030_and_export_guards(self):
        # GB18030 CNKI NoteExpress .txt is detected and decoded cleanly.
        ne = self.root / "cnki_ne.txt"
        ne_text = "{Reference Type}: Journal Article\n{Title}: 中文测试论文\n{Author}: 张三\n"
        ne.write_bytes(ne_text.encode("gb18030"))
        code, text = self.run_cli(str(ne))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.created[-1]["format"], "noteexpress")
        self.assertEqual(self.library.data_parts[-1]["data"], ne_text)

        # Verify all other 6.4.14 formats in detect_bibliography_format.
        self.assertEqual(
            imp.detect_bibliography_format("cnki.txt", "%0 Journal Article\n%T Test\n"),
            "endnote-tagged",
        )
        self.assertEqual(
            imp.detect_bibliography_format("cnki.txt", "TY  - JOUR\nTI  - Test\nER  -\n"),
            "ris",
        )
        self.assertEqual(
            imp.detect_bibliography_format(
                "export.xml", '<?xml version="1.0"?><xml><records><record/></records></xml>'
            ),
            "endnote-xml",
        )
        self.assertEqual(
            imp.detect_bibliography_format("refs.bib", "@online{k,title={T},date={2025}}"),
            "biblatex",
        )
        self.assertEqual(
            imp.detect_bibliography_format("refs.json", '[{"type":"article","title":"T"}]'),
            "csl-json",
        )
        self.assertIsNone(imp.detect_bibliography_format("other.json", '{"hello": 1}'))

        # GB18030 CSL JSON is rejected before creating a batch.
        self.library.created.clear()
        bad_csl = self.root / "gb_csl.json"
        bad_csl.write_bytes('[{"type":"article","title":"中文"}]'.encode("gb18030"))
        code, text = self.run_cli(str(bad_csl))
        self.assertEqual(code, 2, text)
        self.assertIn("UTF-8", text)
        self.assertEqual(self.library.created, [])

        # Multiple export files rejected before creating a batch.
        e1 = self.root / "one.bib"
        e2 = self.root / "two.ris"
        e1.write_text("@article{a,title={A}}\n", encoding="utf-8")
        e2.write_text("TY  - JOUR\nTI  - B\nER  -\n", encoding="utf-8")
        code, text = self.run_cli(str(e1), str(e2))
        self.assertEqual(code, 2, text)
        self.assertIn("一次只接受一个导出文件", text)
        self.assertEqual(self.library.created, [])

        # Oversized export file (> 7 MiB) rejected before creating a batch.
        limit = imp.IMPORT_FILE_LIMIT
        imp.IMPORT_FILE_LIMIT = 10
        try:
            code, text = self.run_cli(str(e1))
        finally:
            imp.IMPORT_FILE_LIMIT = limit
        self.assertEqual(code, 2, text)
        self.assertIn("7 MiB", text)
        self.assertEqual(self.library.created, [])

    def test_resume_during_collecting_and_after_background_finish(self):
        folder = self.root / "resume_dir"
        folder.mkdir()
        (folder / "a.pdf").write_bytes(PDF)
        (folder / "b.pdf").write_bytes(PDF)
        (folder / "c.pdf").write_bytes(PDF)

        # 1) Interrupt after 1 file-item during collecting.
        client = imp.upload.Client(self.library.config)
        orig_post, count = client.post, [0]

        def interrupt_on_second(path, *args, **kwargs):
            if path.endswith("/file-items"):
                count[0] += 1
                if count[0] == 2:
                    raise KeyboardInterrupt()
            return orig_post(path, *args, **kwargs)

        client.post = interrupt_on_second
        with self.assertRaises(KeyboardInterrupt):
            imp.run(client, self.library.config, [str(folder)], output=io.StringIO())
        self.assertEqual(len(self.library.file_items), 1)
        state = json.loads((self.library.config / imp.STATE_FILE).read_text(encoding="utf-8"))
        self.assertEqual(sorted(state), ["batch_id", "paths"])
        self.assertNotIn(self.library.secret, json.dumps(state))

        # Re-run with --wait 0 while recognition is running -> finishes upload without duplicates, stops waiting.
        self.library.running_previews = 5
        code, text = self.run_cli("--wait", "0", str(folder))
        self.assertEqual(code, 1, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(len(self.library.file_items), 3)
        self.assertTrue((self.library.config / imp.STATE_FILE).exists())

        # 2) Server completes admission & finishes in background before user re-runs.
        self.library.running_previews = 0
        self.library.state = "finished"
        self.library.result = "completed"
        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        # No second batch created and no files re-uploaded; directly read and printed report.
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(len(self.library.file_items), 3)
        self.assertIn(f"批次编号：{BATCH}", text)
        self.assertFalse((self.library.config / imp.STATE_FILE).exists())

    def test_valid_relative_path_cross_platform_guards(self):
        self.assertEqual(imp.valid_relative_path("dir/a.pdf", "a.pdf"), "dir/a.pdf")
        self.assertIsNone(imp.valid_relative_path("C:/dir/a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("dir\\a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("../a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("dir/other.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("a/" * 600 + "a.pdf", "a.pdf"))


if __name__ == "__main__":
    unittest.main()
