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
import unittest.mock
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


class FakeBatch:
    def __init__(self, batch_id: str, request: dict, library: "FakeLibrary"):
        self.batch_id = batch_id
        self.request = request
        self.library = library
        self.data_parts = []
        self.file_items = []
        self.pending_files = [dict(f) for f in library.pending_files_for(request)]
        self.uploaded_pending = []
        self.finished_calls = 0
        self.state = "collecting"
        self.result = None
        self.phase = None
        self.previewed = False
        self.running_previews = library.running_previews
        self.metadata_polls = library.metadata_polls
        self.report_items = [dict(i) for i in library.report_items_for(request)]
        self.report_summary = library.report_summary_for(request)

    def batch_obj(self):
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
            "batch_id": self.batch_id,
            "format": self.request.get("format"),
            "file_name": self.request.get("file_name"),
            "state": self.state,
            "result": self.result,
            "file_items": len(self.file_items),
            "recognition": rec,
            "progress": progress,
            "full_text": self.full_text_counts(),
        }

    def finish_recognition(self):
        self.state = "running"
        self.phase = "metadata"
        if self.metadata_polls == 0:
            self.finish_metadata()

    def finish_metadata(self):
        if self.pending_files and any(f["status"] == "pending" for f in self.pending_files):
            self.state = "running"
            self.phase = "files"
        else:
            self.state = "finished"
            self.phase = None
            self.recompute_result()

    def recompute_result(self):
        has_missing = any(f["status"] == "pending" for f in self.pending_files)
        has_problem = any(
            i.get("disposition") in ("conflict", "rejected", "excluded")
            for i in self.report_items
        ) or any(i.get("disposition") == "rejected" or i.get("unpaired") for i in self.file_items)
        self.result = "partial" if (has_missing or has_problem) else "completed"

    def full_text_counts(self):
        if self.report_summary and "full_text" in self.report_summary:
            return self.report_summary["full_text"]
        return {"total": 2, "obtained": 1, "missing": 1, "exhausted": 0}

    def build_summary(self):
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
        if self.request.get("format") != "file" and not self.file_items:
            created = max(1, len(self.data_parts))
        path_folders = (
            {"created": 2, "reused": 1, "placed": created}
            if self.request.get("path_folders")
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
                "uploaded": sum(1 for f in self.pending_files if f["status"] == "uploaded")
                + (len(self.file_items) - rejected),
                "existing": 0,
                "conflicts": 0,
                "missing": sum(1 for f in self.pending_files if f["status"] == "pending"),
                "unpaired": sum(1 for i in self.file_items if i.get("unpaired")),
            },
            "full_text": self.full_text_counts(),
            "excluded": [],
            "path_folders": path_folders,
        }


class FakeLibrary:
    """Synthetic multi-batch intake HTTP server for testing import_files.py."""

    def __init__(self, root):
        self.secret = secrets.token_urlsafe(32)
        self.folders = [
            {"folder_id": FOLDER_A, "parent_id": None, "name": "课题组", "position": 0},
            {"folder_id": FOLDER_B, "parent_id": None, "name": "精读", "position": 1},
            {"folder_id": FOLDER_DUP1, "parent_id": FOLDER_A, "name": "共享名", "position": 0},
            {"folder_id": FOLDER_DUP2, "parent_id": FOLDER_B, "name": "共享名", "position": 0},
        ]
        self.created = []
        self.batches: dict[str, FakeBatch] = {}
        self.batch_order: list[str] = []
        self._next_seq = 1
        self.pending_files = []
        self.pending_files_by_format: dict[str, list[dict]] = {}
        self.running_previews = 0
        self.metadata_polls = 0
        self.report_items = []
        self.report_items_by_format: dict[str, list[dict]] = {}
        self.report_summary = None
        self.report_summary_by_format: dict[str, dict] = {}
        library = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.headers.get("Authorization") != "Bearer " + library.secret:
                    return self.send_json(401, {"code": "login-failed"})
                if self.path == "/api/v1/intake/folders":
                    return self.ok({"items": list(library.folders)})
                if self.path == "/api/v1/intake/batches":
                    req = json.loads(raw)["request"]
                    if req.get("path_folders") and len(req.get("folder_ids") or []) > 1:
                        return self.send_json(400, {"code": "intake-path-folders-parent"})
                    library.created.append(req)
                    bid = library._alloc_batch_id()
                    batch = FakeBatch(bid, req, library)
                    library.batches[bid] = batch
                    library.batch_order.append(bid)
                    return self.ok({"batch": batch.batch_obj()})

                prefix = "/api/v1/intake/batches/"
                if not self.path.startswith(prefix):
                    return self.send_json(404, {"code": "route-missing"})
                rest = self.path[len(prefix) :]
                parts = rest.split("/")
                bid = parts[0]
                tail = "/" + "/".join(parts[1:])
                batch = library.batches.get(bid)
                if batch is None:
                    return self.send_json(404, {"code": "intake-batch-missing"})

                if tail == "/data":
                    if batch.previewed or batch.state != "collecting":
                        return self.send_json(409, {"code": "intake-batch-state"})
                    req = json.loads(raw)["request"]
                    for existing in batch.data_parts:
                        if existing["sequence"] == req["sequence"]:
                            if existing["data"] == req["data"]:
                                return self.ok({"batch": batch.batch_obj()})
                            return self.send_json(409, {"code": "intake-data-conflict"})
                    batch.data_parts.append(req)
                    return self.ok({"batch": batch.batch_obj()})
                if tail == "/file-items":
                    if batch.previewed or batch.state != "collecting":
                        return self.send_json(409, {"code": "intake-batch-state"})
                    name = urllib.parse.unquote(self.headers["X-Sciretriever-File-Name"])
                    relative = self.headers.get("X-Sciretriever-Relative-Path")
                    item_id = f"{len(batch.file_items):08d}-0000-4000-8000-000000000000"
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
                    batch.file_items.append(item)
                    return self.ok({"item": {k: v for k, v in item.items() if k != "relative"}})
                if tail == "/items":
                    return self.ok(
                        {
                            "items": [
                                {k: v for k, v in i.items() if k != "relative"}
                                for i in batch.file_items
                            ],
                            "next_cursor": None,
                        }
                    )
                if tail == "/preview":
                    batch.previewed = True
                    if batch.running_previews > 0:
                        batch.running_previews -= 1
                        return self.ok(
                            {
                                "batch": batch.batch_obj(),
                                "recognition": {
                                    "state": "running",
                                    "recognized": 0,
                                    "total": max(1, len(batch.file_items)),
                                },
                                "summary": {"records": {}},
                            }
                        )
                    batch.finish_recognition()
                    return self.ok(
                        {
                            "batch": batch.batch_obj(),
                            "recognition": {
                                "state": "done",
                                "recognized": len(batch.file_items),
                                "total": len(batch.file_items),
                            },
                            "summary": batch.build_summary(),
                        }
                    )
                if tail == "/status":
                    if batch.state == "running" and batch.phase == "metadata":
                        if batch.metadata_polls > 0:
                            batch.metadata_polls -= 1
                        else:
                            batch.finish_metadata()
                    return self.ok({"batch": batch.batch_obj()})
                if tail == "/files":
                    req = json.loads(raw)["request"]
                    pending_only = req.get("pending", True)
                    listed = [
                        f for f in batch.pending_files if (not pending_only or f["status"] == "pending")
                    ]
                    return self.ok({"items": listed, "next_cursor": None})
                if tail.startswith("/files/") and tail.endswith("/bytes"):
                    file_id = urllib.parse.unquote(tail.split("/")[-2])
                    for entry in batch.pending_files:
                        if entry["file_id"] == file_id:
                            entry["status"] = "uploaded"
                            batch.uploaded_pending.append(file_id)
                            return self.ok({"file": dict(entry)})
                    return self.send_json(404, {"code": "intake-file-missing"})
                if tail == "/finish":
                    if batch.state == "running" and batch.phase == "metadata":
                        return self.send_json(409, {"code": "intake-metadata-pending"})
                    batch.finished_calls += 1
                    batch.state = "finished"
                    batch.phase = None
                    batch.recompute_result()
                    return self.ok({"batch": batch.batch_obj()})
                if tail == "/report":
                    return self.ok(
                        {
                            "batch": batch.batch_obj(),
                            "estimated": False,
                            "summary": batch.build_summary(),
                            "items": list(batch.report_items),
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

    def _alloc_batch_id(self) -> str:
        seq = self._next_seq
        self._next_seq += 1
        if seq == 1:
            return BATCH
        return f"87654321-4321-4321-4321-cba987654{seq:03d}"

    def pending_files_for(self, req: dict):
        fmt = req.get("format")
        if fmt in self.pending_files_by_format:
            return self.pending_files_by_format[fmt]
        return self.pending_files

    def report_items_for(self, req: dict):
        fmt = req.get("format")
        if fmt in self.report_items_by_format:
            return self.report_items_by_format[fmt]
        return self.report_items

    def report_summary_for(self, req: dict):
        fmt = req.get("format")
        if fmt in self.report_summary_by_format:
            return self.report_summary_by_format[fmt]
        return self.report_summary

    def register_existing_batch(self, batch_id: str, request: dict) -> FakeBatch:
        batch = FakeBatch(batch_id, request, self)
        self.batches[batch_id] = batch
        if batch_id not in self.batch_order:
            self.batch_order.append(batch_id)
        return batch

    @property
    def last_batch(self) -> FakeBatch:
        return self.batches[self.batch_order[-1]]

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

    def test_export_mentions_file_matches_spec_6_4_19_boundaries(self):
        # Preceded by '/', '\\', ':', '{', whitespace, or start of line; case-insensitive.
        self.assertTrue(imp.export_mentions_file("file = {PDF:files/Paper.PDF:application/pdf}", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file(r"L1  - C:\Users\Docs\Paper.pdf", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file("file = {PDF:paper.pdf:application/pdf}", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file("file = {paper.pdf}", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file("L1  - paper.pdf\n", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file("paper.pdf\n@article{a,title={T}}", "paper.pdf"))
        self.assertTrue(imp.export_mentions_file("header\npaper.pdf\n", "PAPER.PDF"))
        self.assertTrue(imp.export_mentions_file("<url>files/My Paper (2024).pdf</url>", "my paper (2024).pdf"))
        self.assertTrue(imp.export_mentions_file("file = {a.pdf;b.pdf}", "a.pdf"))
        self.assertTrue(imp.export_mentions_file("file = {a.pdf;b.pdf}", "b.pdf") is False)  # preceded by ';' not in spec

        # Must NOT match when not preceded by allowed delimiters or not the final path segment.
        self.assertFalse(imp.export_mentions_file("file = {files/extra_paper.pdf}", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("file = {files/paper.pdf/sub.txt}", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("file = {files/paper.pdf.bak}", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("file = {files/paper.pdf2}", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("title = {A note about something else}", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("", "paper.pdf"))
        self.assertFalse(imp.export_mentions_file("paper.pdf", ""))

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
        batch = self.library.batches[BATCH]
        self.assertEqual(
            sorted(i["relative"] for i in batch.file_items),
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
        self.assertIn("已跳过 1 个非 PDF 文件（md 1）：", text)
        self.assertIn("  readme.md", text)
        self.assertNotIn(".DS_Store", text)
        self.assertNotIn(".hidden_dir", text)
        self.assertNotIn("ignored.pdf", text)
        self.assertNotIn("secret.pdf", text)
        self.assertFalse((self.library.config / imp.STATE_FILE).exists())

    def test_folder_with_pdfs_non_pdfs_and_two_unrelated_bibs_creates_single_file_batch_with_path_folders(self):
        folder = self.root / "courseware"
        (folder / "topic").mkdir(parents=True)
        (folder / "topic" / "paper1.pdf").write_bytes(PDF)
        (folder / "paper2.pdf").write_bytes(PDF)
        # Two unrelated .bib files inside the folder (mention neither PDF nor other files).
        (folder / "old_refs.bib").write_text("@article{k1,title={Unrelated One}}\n", encoding="utf-8")
        (folder / "topic" / "extra.bib").write_text("@article{k2,title={Unrelated Two}}\n", encoding="utf-8")
        # 24 non-PDF files across 5 extensions to exercise top-3 + 其他 + 20-name truncation.
        for i in range(10):
            (folder / f"doc_{i:02d}.caj").write_bytes(b"caj")
        for i in range(6):
            (folder / f"slide_{i:02d}.ppt").write_bytes(b"ppt")
        for i in range(4):
            (folder / f"arc_{i:02d}.rar").write_bytes(b"rar")
        for i in range(2):
            (folder / f"sheet_{i:02d}.xlsx").write_bytes(b"xlsx")
        for i in range(2):
            (folder / f"note_{i:02d}.docx").write_bytes(b"docx")

        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["format"], "file")
        self.assertTrue(self.library.created[0].get("path_folders"))
        batch = self.library.batches[BATCH]
        self.assertEqual(
            sorted(i["relative"] for i in batch.file_items),
            ["courseware/paper2.pdf", "courseware/topic/paper1.pdf"],
        )
        self.assertIn("已跳过 24 个非 PDF 文件（caj 10 · ppt 6 · rar 4 · 其他 4）：", text)
        self.assertIn("  以及另外 4 个", text)
        self.assertIn(
            "未使用的书目导出文件（共 2 个，未提交）：old_refs.bib、topic/extra.bib",
            text,
        )
        self.assertNotIn(imp.MULTIPLE_MENTIONING_NOTE, text)

    def test_zotero_folder_export_creates_only_export_batch_and_pairs_pdfs_and_attachments(self):
        bundle = self.root / "zotero_export"
        (bundle / "files" / "101").mkdir(parents=True)
        (bundle / "files" / "102").mkdir(parents=True)
        bib = (
            "@article{a,title={Zotero Paper A},file={PDF:files/101/paper_a.pdf:application/pdf;Notes:files/101/supplement.xlsx:application/vnd.ms-excel}}\n"
            "@article{b,title={Zotero Paper B},file={PDF:files/102/paper_b.pdf:application/pdf}}\n"
        )
        (bundle / "My Library.bib").write_text(bib, encoding="utf-8")
        (bundle / "files" / "101" / "paper_a.pdf").write_bytes(PDF)
        (bundle / "files" / "101" / "supplement.xlsx").write_bytes(b"PK\x03\x04xlsx")
        (bundle / "files" / "102" / "paper_b.pdf").write_bytes(PDF)
        (bundle / "readme.md").write_text("unrelated note", encoding="utf-8")

        self.library.pending_files = [
            {
                "file_id": "aaaa0000-0000-4000-8000-000000000011",
                "external_id": "files/101/supplement.xlsx",
                "file_name": "supplement.xlsx",
                "size_bytes": len(b"PK\x03\x04xlsx"),
                "expected_sha256": None,
                "action": "upload",
                "status": "pending",
                "reason": None,
            },
        ]

        code, text = self.run_cli(str(bundle))
        self.assertEqual(code, 0, text)
        # Only the export batch is created (no file batch, no path_folders).
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["format"], "bibtex")
        self.assertEqual(self.library.created[0]["file_name"], "My Library.bib")
        self.assertFalse(self.library.created[0].get("path_folders", False))
        batch = self.library.batches[BATCH]
        self.assertEqual(len(batch.data_parts), 1)
        self.assertEqual(batch.data_parts[0]["data"], bib)
        self.assertEqual(
            sorted(i["relative"] for i in batch.file_items),
            [
                "zotero_export/files/101/paper_a.pdf",
                "zotero_export/files/102/paper_b.pdf",
            ],
        )
        # Mentioned non-PDF attachment is uploaded via pending files and NOT counted as skipped.
        self.assertEqual(batch.uploaded_pending, ["aaaa0000-0000-4000-8000-000000000011"])
        self.assertEqual(batch.finished_calls, 1)
        self.assertNotIn("supplement.xlsx", text)
        self.assertIn("已跳过 1 个非 PDF 文件（md 1）：", text)
        self.assertIn("  readme.md", text)

    def test_two_standalone_ris_files_create_two_batches_with_shared_folders(self):
        ris_b = self.root / "b_second.ris"
        ris_a = self.root / "a_first.ris"
        ris_a_text = "TY  - JOUR\nTI  - Paper Alpha\nER  -\n"
        ris_b_text = "TY  - JOUR\nTI  - Paper Beta\nER  -\n"
        ris_a.write_text(ris_a_text, encoding="utf-8")
        ris_b.write_text(ris_b_text, encoding="utf-8")

        code, text = self.run_cli("--folder", "课题组", "--folder", FOLDER_B, str(ris_b), str(ris_a))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 2)
        # Sorted by export file name: a_first.ris before b_second.ris; --folder applies to both.
        self.assertEqual([c["file_name"] for c in self.library.created], ["a_first.ris", "b_second.ris"])
        self.assertEqual([c["format"] for c in self.library.created], ["ris", "ris"])
        for c in self.library.created:
            self.assertEqual(c["folder_ids"], [FOLDER_A, FOLDER_B])
            self.assertFalse(c.get("path_folders", False))
        self.assertEqual(len(self.library.batch_order), 2)
        self.assertIn("批次 1/2（导出文件 a_first.ris）", text)
        self.assertIn("批次 2/2（导出文件 b_second.ris）", text)
        for bid in self.library.batch_order:
            self.assertIn(f"批次编号：{bid}", text)

    def test_two_exports_mentioning_pdfs_do_not_pair_and_print_spec_note(self):
        # Case A: Two exports inside a folder both mention a PDF -> neither pairs,
        # both folder exports are unused, PDF goes to file batch with path_folders, note printed.
        folder = self.root / "ambiguous_dir"
        folder.mkdir()
        (folder / "shared.pdf").write_bytes(PDF)
        (folder / "first.bib").write_text(
            "@article{a,title={A},file={PDF:shared.pdf:application/pdf}}\n", encoding="utf-8"
        )
        (folder / "second.ris").write_text(
            "TY  - JOUR\nTI  - B\nL1  - shared.pdf\nER  -\n", encoding="utf-8"
        )

        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(self.library.created[0]["format"], "file")
        self.assertTrue(self.library.created[0].get("path_folders"))
        self.assertEqual(
            [i["relative"] for i in self.library.batches[self.library.batch_order[0]].file_items],
            ["ambiguous_dir/shared.pdf"],
        )
        self.assertIn(imp.MULTIPLE_MENTIONING_NOTE, text)
        self.assertIn("未使用的书目导出文件（共 2 个，未提交）：first.bib、second.ris", text)

        # Case B: Two standalone exports + a standalone PDF mentioned by both ->
        # file batch first (no path_folders), then both standalone exports without PDFs, note printed.
        self.library.created.clear()
        self.library.batch_order.clear()
        self.library.batches.clear()
        pdf = self.root / "solo.pdf"
        pdf.write_bytes(PDF)
        exp1 = self.root / "x.bib"
        exp2 = self.root / "y.ris"
        exp1.write_text("@article{x,title={X},file={solo.pdf}}\n", encoding="utf-8")
        exp2.write_text("TY  - JOUR\nTI  - Y\nL1  - solo.pdf\nER  -\n", encoding="utf-8")

        code, text = self.run_cli(str(exp2), str(pdf), str(exp1))
        self.assertEqual(code, 0, text)
        self.assertEqual([c["format"] for c in self.library.created], ["file", "bibtex", "ris"])
        self.assertEqual([c.get("file_name") for c in self.library.created], [None, "x.bib", "y.ris"])
        b_file, b_bib, b_ris = [self.library.batches[bid] for bid in self.library.batch_order]
        self.assertEqual([i["file_name"] for i in b_file.file_items], ["solo.pdf"])
        self.assertEqual(b_bib.file_items, [])
        self.assertEqual(b_ris.file_items, [])
        self.assertIn(imp.MULTIPLE_MENTIONING_NOTE, text)

    def test_paired_export_plus_extra_pdfs_splits_into_file_batch_and_export_batch(self):
        bundle = self.root / "bundle"
        (bundle / "files").mkdir(parents=True)
        (bundle / "extra").mkdir(parents=True)
        bib = (
            "@article{a,title={Paired paper},file={PDF:files/paired.pdf:application/pdf}}\n"
            "@article{b,title={Missing attachment},file={PDF:files/missing.pdf:application/pdf}}\n"
        )
        (bundle / "refs.bib").write_text(bib, encoding="utf-8")
        (bundle / "files" / "paired.pdf").write_bytes(PDF)
        (bundle / "extra" / "other.pdf").write_bytes(PDF)
        (bundle / "notes.docx").write_bytes(b"PK\x03\x04unknown")

        self.library.pending_files_by_format["bibtex"] = [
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

        code, text = self.run_cli(str(bundle))
        self.assertEqual(code, 0, text)
        # File batch first (with path_folders for extra/other.pdf), then export batch (with files/paired.pdf).
        self.assertEqual([c["format"] for c in self.library.created], ["file", "bibtex"])
        self.assertTrue(self.library.created[0].get("path_folders"))
        self.assertFalse(self.library.created[1].get("path_folders", False))
        b_file, b_bib = [self.library.batches[bid] for bid in self.library.batch_order]
        self.assertEqual([i["relative"] for i in b_file.file_items], ["bundle/extra/other.pdf"])
        self.assertEqual([i["relative"] for i in b_bib.file_items], ["bundle/files/paired.pdf"])
        self.assertEqual(b_bib.finished_calls, 1)
        self.assertIn("missing.pdf（file-not-found）", text)
        self.assertIn("已跳过 1 个非 PDF 文件（docx 1）：", text)
        self.assertIn("  notes.docx", text)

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

        # Folder import with file batch enables path_folders and rejects >1 --folder without creating a batch.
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
        self.assertEqual(self.library.last_batch.data_parts[-1]["data"], ne_text)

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

        # GB18030 CSL JSON alone is rejected before creating a batch.
        self.library.created.clear()
        bad_csl = self.root / "gb_csl.json"
        bad_csl.write_bytes('[{"type":"article","title":"中文"}]'.encode("gb18030"))
        code, text = self.run_cli(str(bad_csl))
        self.assertEqual(code, 2, text)
        self.assertIn("UTF-8", text)
        self.assertEqual(self.library.created, [])

        # Oversized standalone export file (> 7 MiB) alone is rejected, but alongside a PDF only blocks the export.
        e1 = self.root / "one.bib"
        e1.write_text("@article{a,title={A}}\n", encoding="utf-8")
        pdf = self.root / "ok.pdf"
        pdf.write_bytes(PDF)
        limit = imp.IMPORT_FILE_LIMIT
        imp.IMPORT_FILE_LIMIT = 10
        try:
            code, text = self.run_cli(str(e1))
            self.assertEqual(code, 2, text)
            self.assertIn("7 MiB", text)
            self.assertEqual(self.library.created, [])

            code, text = self.run_cli(str(e1), str(pdf))
            self.assertEqual(code, 0, text)
            self.assertEqual(len(self.library.created), 1)
            self.assertEqual(self.library.created[0]["format"], "file")
            self.assertIn("未导入的导出文件（共 1 个）：", text)
            self.assertIn("one.bib", text)
        finally:
            imp.IMPORT_FILE_LIMIT = limit

    def test_resume_during_collecting_multi_batch_and_legacy_state_file(self):
        folder = self.root / "resume_dir"
        folder.mkdir()
        (folder / "a.pdf").write_bytes(PDF)
        (folder / "b.pdf").write_bytes(PDF)
        (folder / "c.pdf").write_bytes(PDF)

        # 1) Legacy single-batch state file format ({"batch_id": ..., "paths": [...]}) still resumes cleanly.
        legacy_batch = self.library.register_existing_batch(
            BATCH, {"format": "file", "file_name": None, "path_folders": True}
        )
        legacy_batch.file_items.append(
            {
                "item_id": "00000000-0000-4000-8000-000000000000",
                "origin": "file",
                "external_id": "file:00000000-0000-4000-8000-000000000000",
                "title": None,
                "file_name": "a.pdf",
                "possible_duplicates": [],
                "unpaired": False,
                "disposition": None,
                "recognition": None,
                "relative": "resume_dir/a.pdf",
            }
        )
        state_path = self.library.config / imp.STATE_FILE
        state_path.write_text(
            json.dumps({"batch_id": BATCH, "paths": [str(folder.resolve())]}),
            encoding="utf-8",
        )
        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.created, [])  # Reused legacy batch, did NOT create a new one.
        self.assertEqual(sorted(i["file_name"] for i in legacy_batch.file_items), ["a.pdf", "b.pdf", "c.pdf"])
        self.assertIn(f"批次编号：{BATCH}", text)
        self.assertFalse(state_path.exists())

        # 2) Multi-batch resume: batch 1 already finished on server while batch 2 interrupted mid-collecting.
        self.library.created.clear()
        self.library.batches.clear()
        self.library.batch_order.clear()
        self.library._next_seq = 1
        ris1 = self.root / "part1.ris"
        ris2 = self.root / "part2.ris"
        ris1.write_text("TY  - JOUR\nTI  - One\nER  -\n", encoding="utf-8")
        ris2.write_text("TY  - JOUR\nTI  - Two\nER  -\n", encoding="utf-8")

        client = imp.upload.Client(self.library.config)
        orig_post, data_posts = client.post, [0]

        def interrupt_on_second_export(path, *args, **kwargs):
            if path.endswith("/data"):
                data_posts[0] += 1
                if data_posts[0] == 2:
                    raise KeyboardInterrupt()
            return orig_post(path, *args, **kwargs)

        client.post = interrupt_on_second_export
        with self.assertRaises(KeyboardInterrupt):
            imp.run(client, self.library.config, [str(ris1), str(ris2)], output=io.StringIO())

        saved = json.loads(state_path.read_text(encoding="utf-8"))
        self.assertEqual(sorted(saved), ["batches", "folder_ids", "paths"])
        self.assertEqual(len(saved["batches"]), 2)
        self.assertNotIn(self.library.secret, json.dumps(saved))

        # Suppose batch 1 already finished in background before re-run, while batch 2 is still collecting.
        b1, b2 = [self.library.batches[bid] for bid in self.library.batch_order]
        b1.state = "finished"
        b1.result = "completed"
        b1.previewed = True

        code, text = self.run_cli(str(ris1), str(ris2))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 2)  # No extra batches created on resume.
        self.assertEqual(len(b1.data_parts), 1)
        self.assertEqual(len(b2.data_parts), 1)
        self.assertIn(f"批次编号：{b1.batch_id}", text)
        self.assertIn(f"批次编号：{b2.batch_id}", text)
        self.assertFalse(state_path.exists())

    def test_valid_relative_path_cross_platform_guards(self):
        self.assertEqual(imp.valid_relative_path("dir/a.pdf", "a.pdf"), "dir/a.pdf")
        self.assertIsNone(imp.valid_relative_path("C:/dir/a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("dir\\a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("../a.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("dir/other.pdf", "a.pdf"))
        self.assertIsNone(imp.valid_relative_path("a/" * 600 + "a.pdf", "a.pdf"))

    def test_s01_resume_same_name_different_content_does_not_skip_missing_file(self):
        folder = self.root / "same_name_dir"
        (folder / "a").mkdir(parents=True)
        (folder / "b").mkdir(parents=True)
        pdf_a = PDF + b"content-A"
        pdf_b = PDF + b"content-B"
        (folder / "a" / "paper.pdf").write_bytes(pdf_a)
        (folder / "b" / "paper.pdf").write_bytes(pdf_b)

        # Run 1: a/paper.pdf fails with a non-disconnect RequestFailure, b/paper.pdf succeeds,
        # then process is interrupted right before /preview.
        client = imp.upload.Client(self.library.config)
        orig_post = client.post
        orig_call = client.call

        def flaky_post(path, *args, **kwargs):
            if path.endswith("/file-items"):
                extra = args[3] if len(args) > 3 else kwargs.get("extra")
                rel = urllib.parse.unquote((extra or {}).get("X-Sciretriever-Relative-Path", ""))
                if rel.endswith("a/paper.pdf"):
                    raise imp.upload.RequestFailure(400, "intake-pdf-invalid")
            return orig_post(path, *args, **kwargs)

        def interrupt_preview(path, payload, **kwargs):
            if path.endswith("/preview"):
                raise KeyboardInterrupt()
            return orig_call(path, payload, **kwargs)

        client.post = flaky_post
        client.call = interrupt_preview
        with self.assertRaises(KeyboardInterrupt):
            imp.run(client, self.library.config, [str(folder)], output=io.StringIO())

        batch = self.library.batches[self.library.batch_order[0]]
        self.assertEqual(len(batch.file_items), 1)
        self.assertEqual(batch.file_items[0]["relative"], "same_name_dir/b/paper.pdf")

        # Run 2: re-run cleanly; a/paper.pdf MUST be uploaded and b/paper.pdf MUST NOT be resent.
        code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.created), 1)
        self.assertEqual(
            sorted(i["relative"] for i in batch.file_items),
            ["same_name_dir/a/paper.pdf", "same_name_dir/b/paper.pdf"],
        )

        # Also verify server-provided sha256 on /items skips ONLY matching content when no local list exists.
        self.library.created.clear()
        self.library.batches.clear()
        self.library.batch_order.clear()
        self.library._next_seq = 1
        existing = self.library.register_existing_batch(
            BATCH, {"format": "file", "file_name": None, "path_folders": True}
        )
        existing.file_items.append(
            {
                "item_id": "00000000-0000-4000-8000-000000000001",
                "origin": "file",
                "external_id": "file:1",
                "title": None,
                "file_name": "paper.pdf",
                "sha256": imp.upload.sha256(folder / "b" / "paper.pdf"),
                "possible_duplicates": [],
                "unpaired": False,
                "disposition": None,
                "recognition": None,
                "relative": "same_name_dir/b/paper.pdf",
            }
        )
        state_path = self.library.config / imp.STATE_FILE
        state_path.write_text(
            json.dumps({"batch_id": BATCH, "paths": [str(folder.resolve())]}),
            encoding="utf-8",
        )
        code2, text2 = self.run_cli(str(folder))
        self.assertEqual(code2, 0, text2)
        self.assertEqual(len(self.library.created), 0)
        self.assertEqual(
            sorted(i["relative"] for i in existing.file_items),
            ["same_name_dir/a/paper.pdf", "same_name_dir/b/paper.pdf"],
        )

    def test_s02_changing_folder_refuses_active_old_batch_and_restarts_after_finished(self):
        fid_a = "11111111-1111-4111-8111-111111111111"
        fid_b = "22222222-2222-4222-8222-222222222222"
        self.library.folders = [
            {"folder_id": fid_a, "name": "FolderA", "parent_id": None},
            {"folder_id": fid_b, "name": "FolderB", "parent_id": None},
        ]
        folder = self.root / "folder_switch"
        folder.mkdir()
        (folder / "one.pdf").write_bytes(PDF)

        # Interrupt Run 1 targeting FolderA before preview.
        client = imp.upload.Client(self.library.config)
        orig_call = client.call

        def interrupt_preview(path, payload, **kwargs):
            if path.endswith("/preview"):
                raise KeyboardInterrupt()
            return orig_call(path, payload, **kwargs)

        client.call = interrupt_preview
        with self.assertRaises(KeyboardInterrupt):
            imp.run(
                client,
                self.library.config,
                [str(folder)],
                folders=["FolderA"],
                output=io.StringIO(),
            )

        self.assertEqual(len(self.library.created), 1)
        batch_a = self.library.batches[self.library.batch_order[0]]
        self.assertFalse(batch_a.previewed)

        # Run 2 with FolderB MUST refuse to resume FolderA's active batch.
        code_mismatch, text_mismatch = self.run_cli(str(folder), "--folder", "FolderB")
        self.assertEqual(code_mismatch, 1, text_mismatch)
        self.assertIn("目标文件夹与本次 --folder 不同", text_mismatch)
        self.assertEqual(len(self.library.created), 1)
        self.assertFalse(batch_a.previewed)

        # Run 3 with original FolderA resumes cleanly and finishes.
        code_ok, text_ok = self.run_cli(str(folder), "--folder", "FolderA")
        self.assertEqual(code_ok, 0, text_ok)
        self.assertEqual(len(self.library.created), 1)
        self.assertTrue(batch_a.previewed)

        # If state still points to a finished FolderA batch, changing to FolderB creates a new batch.
        state_path = self.library.config / imp.STATE_FILE
        state_path.write_text(
            json.dumps(
                {
                    "batches": [{"key": "file", "batch_id": batch_a.batch_id}],
                    "paths": [str(folder.resolve())],
                    "folder_ids": [fid_a],
                }
            ),
            encoding="utf-8",
        )
        code_new, text_new = self.run_cli(str(folder), "--folder", "FolderB")
        self.assertEqual(code_new, 0, text_new)
        self.assertEqual(len(self.library.created), 2)
        self.assertEqual(self.library.created[1]["folder_ids"], [fid_b])


    def test_save_state_atomic_and_throttled_with_flush(self):
        # Atomic write preserves previous valid state if replace/dump fails mid-write.
        imp.save_state(self.library.config, [{"key": "file", "batch_id": "b-old"}], ["/a"])
        state_path = self.library.config / imp.STATE_FILE
        before = state_path.read_text(encoding="utf-8")
        with unittest.mock.patch.object(imp.json, "dump", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                imp.save_state(self.library.config, [{"key": "file", "batch_id": "b-new"}], ["/a"])
        self.assertEqual(state_path.read_text(encoding="utf-8"), before)
        self.assertEqual(
            [p.name for p in self.library.config.iterdir() if ".tmp." in p.name],
            [],
        )

        # Uploading 12 PDFs with interval=5 throttles save_state instead of writing per file,
        # and flushes remaining records at loop end.
        folder = self.root / "throttled"
        folder.mkdir()
        for i in range(12):
            (folder / f"p{i:02d}.pdf").write_bytes(PDF + f"%{i}\n".encode("ascii"))
        calls = []
        orig_save = imp.save_state

        def spy_save(*args, **kwargs):
            calls.append(len(args[1][0].get("uploaded_files") or []))
            return orig_save(*args, **kwargs)

        with unittest.mock.patch.object(imp, "STATE_FLUSH_INTERVAL_FILES", 5), \
             unittest.mock.patch.object(imp, "STATE_FLUSH_INTERVAL_SECONDS", 3600.0), \
             unittest.mock.patch.object(imp, "save_state", side_effect=spy_save):
            code, text = self.run_cli(str(folder))
        self.assertEqual(code, 0, text)
        # 1 initial create + 2 throttled flushes (at 5 and 10) + 1 final flush (at 12) = 4 (far fewer than 13).
        self.assertEqual(calls, [0, 5, 10, 12])

    def test_finally_save_state_error_does_not_mask_original_exception(self):
        folder = self.root / "mask-check"
        folder.mkdir()
        (folder / "p1.pdf").write_bytes(PDF + b"%1\n")
        (folder / "p2.pdf").write_bytes(PDF + b"%2\n")
        client = imp.upload.Client(self.library.config)
        orig_post = client.post
        posted = 0

        def fail_second(*args, **kwargs):
            nonlocal posted
            if args and str(args[0]).endswith("/file-items"):
                posted += 1
                if posted == 2:
                    raise imp.upload.ConnectionLost("login-failed")
            return orig_post(*args, **kwargs)

        orig_save = imp.save_state
        save_calls = 0

        def fail_second_save(*args, **kwargs):
            nonlocal save_calls
            save_calls += 1
            if save_calls >= 2:
                raise OSError("disk full")
            return orig_save(*args, **kwargs)

        client.post = fail_second
        with unittest.mock.patch.object(imp, "STATE_FLUSH_INTERVAL_FILES", 50), \
             unittest.mock.patch.object(imp, "STATE_FLUSH_INTERVAL_SECONDS", 3600.0), \
             unittest.mock.patch.object(imp, "save_state", side_effect=fail_second_save):
            with self.assertRaises(imp.upload.ConnectionLost):
                imp.run(client, self.library.config, [str(folder)], output=io.StringIO())
        self.assertEqual(save_calls, 2)


if __name__ == "__main__":
    unittest.main()
