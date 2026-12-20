"""Offline tests of the Zotero import program against a fake Zotero local API
and a fake library, both on loopback; synthetic data only (the same items as
apps/server/test/zotero-fixture.ts, trimmed).

Run through apps/server/test/skill-upload-files.test.ts, or directly with:
python3 -I -B -m unittest discover -s skills/sciretriever/tests -p 'test_*.py'
"""
import importlib.util
import io
import json
import os
import secrets
import socket
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "zotero_import", Path(__file__).resolve().parents[1] / "scripts" / "zotero_import.py"
)
zi = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(zi)
PDF = b"%PDF-1.7\nSynthetic attachment\n%%EOF\n"
BATCH = "12345678-1234-1234-1234-123456789abc"
GROUP = 2000001
SECRET_WORDS = ["Synthetic tetrazole salt A", "Lin", "Okafor", "Lin 2024 synthetic.pdf", "untitled scan.pdf",
                "Energetic materials", "Tetrazoles", "tetrazole", "Crystal structure", "synthetic note",
                "synthetic-group", "2000001", "synthetic highlighted sentence"]


def item(key, data, parent=None, attachment=None, enclosure=None, csl=None, library=None):
    links = {"self": {"href": f"http://localhost:23119/api/users/0/items/{key}", "type": "application/json"}}
    if attachment:
        links["attachment"] = {"href": f"http://localhost:23119/api/users/0/items/{attachment}",
                               "type": "application/json", "attachmentType": "application/pdf",
                               "attachmentSize": len(PDF)}
    if enclosure:
        links["enclosure"] = {"type": "application/pdf", "href": "http://x.invalid", "length": len(PDF)}
    value = {"key": key, "version": 120, "library": library or {"type": "user", "id": 0, "name": "x"},
             "links": links, "meta": {},
             "data": {"key": key, "version": 120, "dateAdded": "2026-01-05T08:00:00Z", "tags": [],
                      "relations": {}, **({"parentItem": parent} if parent else {}), **data}}
    if csl is not None:
        value["csljson"] = csl
    return value


def user_items():
    a = item("AAAA0001", {"itemType": "journalArticle", "title": "Synthetic tetrazole salt A",
                          "creators": [{"creatorType": "author", "firstName": "Yue", "lastName": "Lin"},
                                       {"creatorType": "author", "firstName": "Ada", "lastName": "Okafor"}],
                          "DOI": "10.5555/synth.0001", "collections": ["COLL0002", "COLL0003"],
                          "tags": [{"tag": "tetrazole"}, {"tag": "Crystal structure", "type": 1}]},
             attachment="PDFA0001", csl={"id": "0/AAAA0001", "type": "article-journal",
                                         "title": "Synthetic tetrazole salt A"})
    return [
        a,
        item("PDFA0001", {"itemType": "attachment", "linkMode": "imported_file",
                          "contentType": "application/pdf", "filename": "Lin 2024 synthetic.pdf",
                          "md5": "0f343b0931126a20f133d67c2b018a3b"}, parent="AAAA0001", enclosure=True),
        item("PDFA0002", {"itemType": "attachment", "linkMode": "imported_url",
                          "contentType": "application/pdf", "filename": "si.pdf"}, parent="AAAA0001"),
        item("NOTEA003", {"itemType": "note", "note": "<p>synthetic note</p>"}, parent="AAAA0001"),
        item("ANNO0001", {"itemType": "annotation", "annotationType": "highlight",
                          "annotationText": "synthetic highlighted sentence",
                          "annotationPosition": json.dumps({"pageIndex": 2, "rects": [[1, 2, 3, 4]]})},
             parent="PDFA0001"),
        item("BBBB0002", {"itemType": "preprint", "title": "Synthetic furazan preprint B",
                          "extra": "arXiv: 2501.01234", "collections": ["COLL0001"]}),
        item("LINKB001", {"itemType": "attachment", "linkMode": "linked_file",
                          "contentType": "application/pdf", "path": "attachments:x.pdf"}, parent="BBBB0002"),
        item("EEEE0005", {"itemType": "report", "title": "Synthetic report without identifiers E",
                          "collections": []}),
        item("SOLO0001", {"itemType": "attachment", "linkMode": "imported_file",
                          "contentType": "application/pdf", "filename": "untitled scan.pdf"}),
        item("SOLO0002", {"itemType": "attachment", "linkMode": "imported_file",
                          "contentType": "application/pdf", "filename": "untitled scan.pdf"}),
    ]


def collections():
    def c(key, name, parent):
        return {"key": key, "version": 120, "library": {"type": "user", "id": 0, "name": "x"}, "meta": {},
                "data": {"key": key, "version": 120, "name": name, "parentCollection": parent, "relations": {}}}
    return [c("COLL0001", "Energetic materials", False), c("COLL0002", "Tetrazoles", "COLL0001"),
            c("COLL0003", "Reviews", False), c("COLL0004", "Unrelated", False)]


class Zotero:
    """Zotero's local API, GET only. file_mode: redirect | bytes | missing."""

    def __init__(self, root, items=None):
        self.items = items if items is not None else user_items()
        self.collections = collections()
        self.trash_items = []
        self.status_overrides = {}
        self.fail_next_statuses = []
        self.max_page_size = None
        self.total_overrides = {}
        self.group_items = [item("GGGG0001", {"itemType": "journalArticle", "title": "Group article",
                                              "collections": []},
                                 library={"type": "group", "id": GROUP, "name": "synthetic-group"})]
        self.file_mode, self.linked_file_mode = "missing", None
        self.files_dir, self.requests = Path(root) / "zotero-elsewhere", []
        self.files_dir.mkdir()
        zotero = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_POST(self):
                zotero.requests.append(("POST", self.path))
                self.send_error(405)

            do_PUT = do_PATCH = do_DELETE = do_POST

            def do_GET(self):
                zotero.requests.append(("GET", self.path))
                if zotero.fail_next_statuses:
                    return self.send_error(zotero.fail_next_statuses.pop(0))
                url = urllib.parse.urlsplit(self.path)
                query = dict(urllib.parse.parse_qsl(url.query))
                path = url.path
                if path in zotero.status_overrides:
                    return self.send_error(zotero.status_overrides[path])
                for prefix, values, groups in (("/api/users/0", zotero.items, zotero.collections),
                                               (f"/api/groups/{GROUP}", zotero.group_items, [])):
                    if not path.startswith(prefix):
                        continue
                    rest = path[len(prefix):]
                    if rest.startswith("/items/") and rest.endswith("/file"):
                        return self.file(rest.split("/")[2], values)
                    parts = rest.strip("/").split("/")
                    if len(parts) == 2 and parts[0] == "items" and parts[1] not in ("top", "trash"):
                        found = next((v for v in values if v.get("key") == parts[1]), None)
                        if found is None:
                            return self.send_error(404)
                        return self.send_json(found, 1)
                    listing = {"/items": values,
                               "/items/top": [v for v in values if not v["data"].get("parentItem")],
                               "/items/trash": zotero.trash_items, "/collections": groups,
                               "/groups": [{"id": GROUP, "data": {"name": "synthetic-group"}}]}.get(rest)
                    if listing is None:
                        break
                    if "include" in query:
                        listing = listing
                    else:
                        listing = [{k: v for k, v in x.items() if k != "csljson"} for x in listing]
                    start, limit = int(query.get("start", 0)), int(query.get("limit", 25))
                    if zotero.max_page_size is not None:
                        limit = min(limit, zotero.max_page_size)
                    reported_total = zotero.total_overrides.get(rest, len(listing))
                    if callable(reported_total):
                        reported_total = reported_total(start, len(listing))
                    return self.send_json(listing[start:start + limit], reported_total)
                self.send_error(404)

            def file(self, key, values):
                found = next((v for v in values if v.get("key") == key), None)
                is_linked = found is not None and found.get("data", {}).get("linkMode") == "linked_file"
                mode = zotero.linked_file_mode if (is_linked and zotero.linked_file_mode is not None) else zotero.file_mode
                target = zotero.files_dir / (key + ".pdf")
                if mode == "redirect-other":
                    other = zotero.files_dir / (key + ".txt")
                    other.write_bytes(b"not a pdf")
                    self.send_response(302)
                    self.send_header("Location", other.as_uri())
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif mode == "redirect-symlink":
                    real = zotero.files_dir / (key + "-real.pdf")
                    real.write_bytes(PDF + key.encode())
                    link = zotero.files_dir / (key + "-link.pdf")
                    if not link.exists() and not link.is_symlink():
                        os.symlink(real, link)
                    self.send_response(302)
                    self.send_header("Location", link.as_uri())
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif mode == "redirect":
                    target.write_bytes(PDF + key.encode())
                    self.send_response(302)
                    self.send_header("Location", target.as_uri())
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                elif mode == "bytes":
                    body = PDF + key.encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/pdf")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_error(404)

            def send_json(self, value, total):
                data = json.dumps(value).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Total-Results", str(total))
                self.send_header("Last-Modified-Version", "120")
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.address = "http://127.0.0.1:" + str(self.server.server_port)

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class Library:
    """The intake routes the program uses; the test plays the user who confirms."""

    def __init__(self, root):
        self.secret = secrets.token_urlsafe(32)
        self.state, self.parts, self.file_items, self.pending, self.uploads = "none", {}, [], {}, {}
        self.created, self.calls = None, []
        self.finish_calls = 0
        library = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def do_POST(self):
                data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                if self.headers.get("Authorization") != "Bearer " + library.secret:
                    return self.send_json(401, {"code": "login-failed"})
                library.calls.append(self.path)
                base = "/api/v1/intake/batches/" + BATCH
                request = json.loads(data)["request"] if self.headers.get("Content-Type") == "application/json" else None
                if self.path == "/api/v1/intake/batches":
                    library.created, library.state = request, "collecting"
                    return self.ok({"batch": {"batch_id": BATCH, "state": "collecting"}})
                if self.path == base + "/status":
                    payload = {"batch_id": BATCH, "state": library.state,
                               "progress": {"phase": "files"}}
                    if getattr(library, "recognition", None) is not None:
                        payload["recognition"] = library.recognition
                    return self.ok({"batch": payload})
                if self.path == base + "/data":
                    library.parts[request["sequence"]] = request["data"]
                    return self.ok({"batch": {"batch_id": BATCH}})
                if self.path == base + "/file-items":
                    library.file_items.append({
                        "name": urllib.parse.unquote(self.headers["X-Sciretriever-File-Name"]),
                        "path": urllib.parse.unquote(self.headers["X-Sciretriever-Relative-Path"]),
                        "bytes": data})
                    return self.ok({"item": {"origin": "file"}})
                if self.path == base + "/items":
                    return self.ok({"items": [{"origin": "file", "file_name": f["name"]}
                                              for f in library.file_items], "next_cursor": None})
                if self.path == base + "/preview":
                    return self.ok({"batch": {"batch_id": BATCH, "state": library.state},
                                    "summary": {"records": {"created": 3},
                                                "annotations": library.annotations(True)}})
                if self.path == base + "/report":
                    return self.ok({"batch": {}, "estimated": False, "items": [], "next_cursor": None,
                                    "summary": {"annotations": library.annotations(False)}})
                if self.path == base + "/finish":
                    library.finish_calls += 1
                    library.state = "finished"
                    return self.ok({"batch": {"batch_id": BATCH, "state": "finished",
                                              "progress": {"phase": None}}})
                if self.path == base + "/files":
                    cursor = request.get("cursor") or ""
                    items = [dict(f) for k, f in sorted(library.pending.items())
                             if k > cursor and f["status"] == "pending"]
                    return self.ok({"items": items[:50],
                                    "next_cursor": items[49]["file_id"] if len(items) > 50 else None})
                if self.path.startswith(base + "/files/") and self.path.endswith("/hash"):
                    key = self.path.split("/")[-2]
                    library.uploads.setdefault(key, []).append(data)
                    entry = library.pending[key]
                    if entry.get("differs"):
                        entry["action"] = "upload"
                        entry["status"] = "pending"
                        entry["reason"] = "differs-from-primary"
                    else:
                        entry["status"] = "existing"
                        if all(f["status"] != "pending" for f in library.pending.values()):
                            library.state = "finished"
                    return self.ok({"file": dict(entry)})
                if self.path.startswith(base + "/files/") and self.path.endswith("/bytes"):
                    key = self.path.split("/")[-2]
                    library.uploads.setdefault(key, []).append(data)
                    entry = library.pending[key]
                    entry["status"] = "attached" if entry.get("differs") else "uploaded"
                    entry["reason"] = None
                    if all(f["status"] != "pending" for f in library.pending.values()):
                        library.state = "finished"
                    return self.ok({"file": dict(entry)})
                return self.send_json(404, {"code": "route-missing"})

            def ok(self, result):
                self.send_json(200, {"protocol_version": 1, "result": result})

            def send_json(self, status, value):
                data = json.dumps(value).encode()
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
        (self.config / "address").write_text("http://127.0.0.1:" + str(self.server.server_port))
        key_file = self.config / "web-key"
        key_file.write_text(self.secret)
        key_file.chmod(0o600)
        (self.config / "connection.json").write_text(
            json.dumps({"version": 1, "key_file": str(key_file)})
        )
        (self.config / "connection.json").chmod(0o600)

    def annotations(self, estimated):
        """summary.annotations as a zotero-api batch gives it (6.4.13)."""
        reasons = dict.fromkeys(zi.ANNOTATION_REASONS, 0)
        reasons.update({"unsupported-kind": 2, "comment-too-long": 1})
        if not estimated:
            reasons["position-invalid"] = 1
        return {"supported": 4, "unsupported": 2, "imported": 0 if estimated else 2,
                "deferred": 3 if estimated else 0, "importable": 3 if estimated else 2,
                "by_reason": reasons}

    def confirm(self, attachments):
        """What the server's adapter lists as pending after the user confirms."""
        self.state = "running"
        for n, (key, name) in enumerate(attachments):
            file_id = f"{n:08d}-0000-4000-8000-000000000000"
            self.pending[file_id] = {"file_id": file_id, "external_id": key, "file_name": name,
                                     "size_bytes": None, "action": "upload", "status": "pending"}

    def close(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class ZoteroImportTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="sciretriever-skill-zotero-")
        self.root = Path(self.temporary.name)
        self.zotero, self.library = Zotero(self.root), Library(self.root)
        self.data = self.root / "Zotero"
        (self.data / "storage").mkdir(parents=True)
        self.profile_root = self.root / "zotero-profile"
        self.profile_root.mkdir()
        patcher = mock.patch.object(zi, "default_profile_roots", return_value=[self.profile_root])
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self):
        self.zotero.close()
        self.library.close()
        self.temporary.cleanup()

    def store(self, key, *names):
        folder = self.data / "storage" / key
        folder.mkdir(parents=True, exist_ok=True)
        for name in names:
            (folder / name).write_bytes(PDF + key.encode())

    def main(self, *argv):
        output = io.StringIO()
        code = zi.main(["--config-dir", str(self.library.config), "--zotero", self.zotero.address, *argv],
                       output=output)
        text = output.getvalue()
        # Never the token, a local path or anything outside the connection.
        self.assertNotIn(self.library.secret, text)
        self.assertNotIn(str(self.root), text)
        return code, text

    def state(self):
        text = (self.library.config / zi.STATE_FILE).read_text()
        self.assertNotIn(self.library.secret, text)
        self.assertEqual(
            sorted(json.loads(text)),
            ["batch_id", "collections", "data_dir", "library", "uploaded_files"],
        )
        return json.loads(text)

    def test_libraries_and_collections_are_listed_read_only(self):
        code, text = self.main("libraries")
        self.assertEqual(code, 0)
        self.assertIn("user\t我的文库\t5 条", text)
        self.assertIn(f"group:{GROUP}\tsynthetic-group\t1 条", text)
        code, text = self.main("libraries", "--library", "user")
        self.assertIn("COLL0002\tEnergetic materials / Tetrazoles", text)
        self.assertTrue(all(method == "GET" for method, _ in self.zotero.requests))

    def test_unreachable_zotero_explains_how_to_enable_it(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        sleeps = []
        output = io.StringIO()
        with mock.patch.object(zi.time, "sleep", side_effect=sleeps.append):
            code = zi.main(["--config-dir", str(self.library.config), "--zotero", f"http://127.0.0.1:{port}",
                            "libraries"], output=output)
        self.assertEqual(code, 3)
        self.assertIn("设置 → 高级", output.getvalue())
        self.assertEqual(sleeps, list(zi.ZOTERO_RETRY_BACKOFF))
        self.assertLessEqual(sum(sleeps), zi.ZOTERO_RETRY_MAX_WAIT)
        self.assertEqual(self.zotero.requests, [])

    def test_import_sends_segments_standalone_pdfs_and_stops_at_preview(self):
        self.store("SOLO0001", "untitled scan.pdf")
        self.store("SOLO0002", "untitled scan.pdf")
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.created["format"], "zotero-api")
        self.assertEqual(self.library.created["source"]["system"], "zotero")
        sent = [i for part in self.library.parts.values() for i in part.get("items", [])]
        self.assertEqual(sorted(i["key"] for i in sent), sorted(i["key"] for i in user_items()))
        self.assertIn("csljson", next(i for i in sent if i["key"] == "AAAA0001"))
        # A parent and all its children travel together.
        for part in self.library.parts.values():
            keys = {i["key"] for i in part.get("items", [])}
            if "AAAA0001" in keys:
                self.assertTrue({"PDFA0001", "PDFA0002", "NOTEA003", "ANNO0001"} <= keys)
        self.assertEqual(len(self.library.parts[0]["collections"]), 4)
        self.assertEqual(sorted(f["path"] for f in self.library.file_items),
                         ["storage/SOLO0001/untitled scan.pdf", "storage/SOLO0002/untitled scan.pdf"])
        self.assertIn(BATCH, text)
        self.assertIn(f"/?view=disc&session={BATCH}", text)
        self.assertTrue(self.library.calls[-1].endswith("/preview"))
        self.assertIn("批注：PDF 交来并与库里的主 PDF 相同时可导入 3 条；"
                      "不导入：评论超过 20,000 字 1，便签、文字框或手绘 2。", text)
        self.assertNotIn("只计数", text)
        self.assertEqual(self.state()["batch_id"], BATCH)
        # Running again resends the same data and no standalone PDF twice.
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.file_items), 2)
        self.assertTrue(all(method == "GET" for method, _ in self.zotero.requests))

    def test_annotations_travel_with_their_attachment_s_parent_across_segments(self):
        tops = [item(f"T{n:07d}", {"itemType": "journalArticle", "title": f"Synthetic {n}",
                                    "abstractNote": "x" * 200000}) for n in range(60)]
        pdfs = [item(f"P{n:07d}", {"itemType": "attachment", "linkMode": "imported_file",
                                    "contentType": "application/pdf", "filename": f"p{n}.pdf"},
                     parent=f"T{n:07d}") for n in range(60)]
        notes = [item(f"A{n:07d}", {"itemType": "annotation", "annotationType": "highlight",
                                     "annotationText": "synthetic",
                                     "annotationPosition": json.dumps({"pageIndex": 0, "rects": [[1, 2, 3, 4]]})},
                      parent=f"P{n:07d}") for n in range(60)]
        # Annotations first: the order Zotero lists them must not matter.
        parts, skipped = zi.segments(notes + pdfs + tops, [])
        self.assertEqual(skipped, 0)
        self.assertGreater(len(parts), 1)
        for part in parts:
            keys = {i["key"] for i in part["items"]}
            for n in range(60):
                if f"T{n:07d}" in keys:
                    self.assertTrue({f"P{n:07d}", f"A{n:07d}"} <= keys)

    def test_import_of_chosen_collections_sends_them_with_ancestors_only(self):
        code, text = self.main("import", "--library", "user", "--collection", "COLL0002",
                               "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        sent = {i["key"] for part in self.library.parts.values() for i in part.get("items", [])}
        self.assertEqual(sent, {"AAAA0001", "PDFA0001", "PDFA0002", "NOTEA003", "ANNO0001"})
        # AAAA0001 is also in COLL0003, which was not chosen and is not sent.
        self.assertEqual(sorted(c["key"] for c in self.library.parts[0]["collections"]),
                         ["COLL0001", "COLL0002"])

    def test_files_follow_the_api_then_the_data_folder_and_count_reasons(self):
        self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.library.confirm([("PDFA0001", "Lin 2024 synthetic.pdf"), ("BBBB9999", "absent.pdf"),
                              ("CCCC0003", "two.pdf"), ("DDDD0004", "named.pdf")])
        self.store("CCCC0003", "one.pdf", "other.pdf")
        self.store("DDDD0004", "named.pdf", "supplement.pdf")
        for mode in ("redirect", "bytes"):
            with self.subTest(mode=mode):
                self.zotero.file_mode = mode
                for f in self.library.pending.values():
                    f["status"] = "pending"
                self.library.state = "running"
                self.library.uploads.clear()
                code, text = self.main("files")
                self.assertEqual(code, 0, text)
                # The API gives every file, so the data folder is not needed.
                self.assertEqual(len(self.library.uploads), 4)
                self.assertTrue(all(v[0].startswith(b"%PDF") for v in self.library.uploads.values()))
        self.zotero.file_mode = "missing"
        for f in self.library.pending.values():
            f["status"] = "pending"
        self.library.state = "running"
        self.library.uploads.clear()
        self.store("PDFA0001", "Lin 2024 synthetic.pdf")
        code, text = self.main("files")
        self.assertEqual(code, 1)
        self.assertEqual(len(self.library.uploads), 2)  # PDFA0001 (only PDF) and DDDD0004 (by name)
        self.assertEqual(self.library.state, "running")
        self.assertEqual(self.library.finish_calls, 0)
        self.assertIn("未交（按原因）：storage-ambiguous 1，storage-folder-missing 1", text)
        self.assertIn("/finish", text)
        # After the files: what the library imported, from the batch report.
        self.assertIn("批注：已导入 2 条，还在等文件的 0 条；"
                      "不导入：评论超过 20,000 字 1，位置换算不了 1，便签、文字框或手绘 2。", text)
        self.assertTrue(self.library.calls[-1].endswith("/report"))

    def test_a_file_url_that_is_not_a_pdf_falls_back_to_the_data_folder(self):
        self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.library.confirm([("PDFA0001", "Lin 2024 synthetic.pdf")])
        self.store("PDFA0001", "Lin 2024 synthetic.pdf")
        self.zotero.file_mode = "redirect-other"
        code, text = self.main("files")
        self.assertEqual(code, 0, text)
        self.assertEqual([v[0] for v in self.library.uploads.values()], [PDF + b"PDFA0001"])
        self.assertTrue(any(path.endswith("/PDFA0001/file") for _, path in self.zotero.requests))

    def test_two_hundred_files_resume_after_an_interruption_without_repeats(self):
        many = [item(f"P{n:07d}", {"itemType": "attachment", "linkMode": "imported_file",
                                    "contentType": "application/pdf", "filename": f"paper {n}.pdf"},
                     parent=f"T{n:07d}") for n in range(200)]
        tops = [item(f"T{n:07d}", {"itemType": "journalArticle", "title": f"Synthetic {n}"}) for n in range(200)]
        self.zotero.items = tops + many
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        for n in range(200):
            self.store(f"P{n:07d}", f"paper {n}.pdf")
        self.library.confirm([(f"P{n:07d}", f"paper {n}.pdf") for n in range(200)])
        client = zi.upload.Client(self.library.config)
        original, count = client.post, [0]

        def interrupt(path, *args, **kwargs):
            if path.endswith("/bytes"):
                count[0] += 1
                if count[0] == 77:
                    raise KeyboardInterrupt()
            return original(path, *args, **kwargs)

        client.post = interrupt
        output = io.StringIO()
        self.assertEqual(zi.files(client, None, self.library.config, None, output), 130)
        # With 4 workers, the uploads in flight at the interrupt may or may not
        # land: the count is near 76, and the resume below must not repeat any.
        self.assertGreaterEqual(len(self.library.uploads), 76 - 4)
        self.assertLessEqual(len(self.library.uploads), 76 + 4)
        client.post = original
        output = io.StringIO()
        self.assertEqual(zi.files(client, None, self.library.config, None, output), 0, output.getvalue())
        self.assertEqual(len(self.library.uploads), 200)
        self.assertTrue(all(len(v) == 1 for v in self.library.uploads.values()))
        self.assertNotIn(str(self.root), output.getvalue())
        self.assertEqual(self.library.state, "finished")

    def test_probe_reports_structure_and_checks_without_content(self):
        code, text = self.main("probe")
        self.assertEqual(code, 0, text)
        report = json.loads(text)
        for word in SECRET_WORDS:
            self.assertNotIn(word, text)
        checks = {c["check"]: c["result"] for c in report["checks"]}
        self.assertEqual(set(checks), {"items-shape", "csljson", "attachment-link", "attachment-size",
                                       "trash-marker", "date-added-iso", "local-paths", "paging", "version",
                                       "file-endpoint", "linked-file-endpoint"})
        self.assertTrue(set(checks.values()) <= {"confirmed", "differs", "unknown"})
        for entry in report["checks"]:
            self.assertIsInstance(entry["blocking"], bool)
            self.assertIsInstance(entry["detail"], str)
            self.assertTrue(entry["detail"].strip())
        self.assertEqual(report["blocking_differs"], 0)
        self.assertEqual(checks["attachment-link"], "confirmed")
        self.assertEqual(checks["trash-marker"], "unknown")
        self.assertEqual(checks["csljson"], "differs")  # Only one regular item carries csljson.
        self.assertEqual(report["items"]["item_types"]["attachment"], 5)
        self.assertEqual(report["attachments"]["link_modes"]["linked_file"], 1)
        self.assertEqual(report["attachments"]["linked_files"], 1)
        self.assertEqual(report["attachments"]["linked_pdfs"], 1)
        self.assertEqual(report["attachments"]["linked_pdfs_relative"], 1)
        self.assertEqual(report["file_endpoint"]["status"], 404)
        self.assertEqual(report["linked_file_endpoint"]["status"], 404)
        self.assertEqual(checks["file-endpoint"], "differs")
        self.assertEqual(checks["linked-file-endpoint"], "differs")
        self.zotero.file_mode = "redirect"
        self.zotero.linked_file_mode = "missing"
        report = json.loads(self.main("probe")[1])
        self.assertEqual(report["file_endpoint"]["location_scheme"], "file")
        self.assertEqual(report["linked_file_endpoint"]["status"], 404)
        self.assertEqual({c["check"]: c["result"] for c in report["checks"]}["file-endpoint"], "confirmed")
        self.assertEqual({c["check"]: c["result"] for c in report["checks"]}["linked-file-endpoint"], "differs")
        self.zotero.linked_file_mode = "redirect"
        probe_text = self.main("probe")[1]
        self.assertNotIn("x.pdf", probe_text)
        report = json.loads(probe_text)
        self.assertEqual(report["linked_file_endpoint"]["location_scheme"], "file")
        self.assertEqual({c["check"]: c["result"] for c in report["checks"]}["linked-file-endpoint"], "confirmed")
        self.assertTrue(all(method == "GET" for method, _ in self.zotero.requests))

    def test_linked_pdf_uses_api_first_then_absolute_and_relative_paths(self):
        linked_base = self.root / "LinkedPapers"
        (linked_base / "sub").mkdir(parents=True)
        rel_pdf = linked_base / "sub" / "rel.pdf"
        rel_pdf.write_bytes(PDF + b"REL")
        abs_pdf = self.root / "elsewhere" / "abs.pdf"
        abs_pdf.parent.mkdir(parents=True)
        abs_pdf.write_bytes(PDF + b"ABS")
        self.zotero.items = [
            item("AAAA0001", {"itemType": "journalArticle", "title": "Paper A"}),
            item("LINKR001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:sub/rel.pdf"},
                 parent="AAAA0001"),
            item("BBBB0002", {"itemType": "journalArticle", "title": "Paper B"}),
            item("LINKA002", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": str(abs_pdf)},
                 parent="BBBB0002"),
        ]
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.library.confirm([("LINKR001", "rel.pdf"), ("LINKA002", "abs.pdf")])
        # 1) When Zotero 7's /items/<key>/file serves linked PDFs, upload directly without --linked-base.
        self.zotero.linked_file_mode = "redirect"
        code, text = self.main("files")
        self.assertEqual(code, 0, text)
        self.assertEqual(len(self.library.uploads), 2)
        self.assertTrue(any(p.endswith("/LINKR001/file") for _, p in self.zotero.requests))
        # 2) When /file returns 404, fall back to data.path with --linked-base and absolute path.
        self.zotero.linked_file_mode = "missing"
        for f in self.library.pending.values():
            f["status"] = "pending"
        self.library.state = "running"
        self.library.uploads.clear()
        code, text = self.main("files", "--linked-base", str(linked_base))
        self.assertEqual(code, 0, text)
        uploaded = sorted(v[0] for v in self.library.uploads.values())
        self.assertEqual(uploaded, sorted([PDF + b"REL", PDF + b"ABS"]))

    def test_linked_base_reads_only_base_attachment_path_from_zotero_prefs(self):
        linked_base = self.root / "PrefsLinkedBase"
        (linked_base / "Novak").mkdir(parents=True)
        (linked_base / "Novak" / "2501.01234.pdf").write_bytes(PDF + b"PREFS")
        profile_dir = self.profile_root / "abcd1234.default"
        profile_dir.mkdir()
        (self.profile_root / "profiles.ini").write_text(
            "[Install1234]\nDefault=abcd1234.default\n\n[Profile0]\nName=default\nIsRelative=1\nPath=abcd1234.default\nDefault=1\n",
            encoding="utf-8",
        )
        escaped = json.dumps(str(linked_base))
        (profile_dir / "prefs.js").write_text(
            'user_pref("extensions.zotero.sync.server.username", "should-never-read");\n'
            f'user_pref("extensions.zotero.baseAttachmentPath", {escaped});\n',
            encoding="utf-8",
        )
        self.zotero.items = [
            item("BBBB0002", {"itemType": "preprint", "title": "Preprint B"}),
            item("LINKB001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:Novak/2501.01234.pdf"},
                 parent="BBBB0002"),
        ]
        self.zotero.linked_file_mode = "missing"
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.library.confirm([("LINKB001", "2501.01234.pdf")])
        code, text = self.main("files")
        self.assertEqual(code, 0, text)
        self.assertNotIn("should-never-read", text)
        self.assertEqual([v[0] for v in self.library.uploads.values()], [PDF + b"PREFS"])

    def test_linked_file_failure_reasons_unknown_base_missing_and_symlink(self):
        linked_base = self.root / "LinkedErrors"
        linked_base.mkdir()
        real_pdf = self.root / "outside.pdf"
        real_pdf.write_bytes(PDF + b"REAL")
        sym_pdf = linked_base / "sym.pdf"
        os.symlink(real_pdf, sym_pdf)
        real_dir = self.root / "outside-dir"
        real_dir.mkdir()
        (real_dir / "nested.pdf").write_bytes(PDF + b"NESTED")
        os.symlink(real_dir, linked_base / "symdir")
        abs_sym = self.root / "abs-sym.pdf"
        os.symlink(real_pdf, abs_sym)
        not_pdf = linked_base / "notes.txt"
        not_pdf.write_bytes(b"plain text")
        self.zotero.items = [
            item("P0000001", {"itemType": "journalArticle", "title": "Paper 1"}),
            item("LINKU001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:need-base.pdf"},
                 parent="P0000001"),
            item("LINKM001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:missing.pdf"},
                 parent="P0000001"),
            item("LINKS001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:sym.pdf"},
                 parent="P0000001"),
            item("LINKS002", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:symdir/nested.pdf"},
                 parent="P0000001"),
            item("LINKS003", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": str(abs_sym)},
                 parent="P0000001"),
            item("LINKT001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:notes.txt"},
                 parent="P0000001"),
        ]
        # 1) No --linked-base and no prefs.js -> linked-base-unknown with --linked-base hint.
        self.zotero.linked_file_mode = "missing"
        self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.library.confirm([("LINKU001", "need-base.pdf")])
        code, text = self.main("files")
        self.assertEqual(code, 1)
        self.assertIn("linked-base-unknown 1", text)
        self.assertIn("--linked-base", text)
        # 2) With --linked-base -> distinct missing, symlink (file/dir/abs + redirect-symlink) and non-pdf reasons.
        self.library.pending.clear()
        self.library.uploads.clear()
        self.library.confirm([
            ("LINKM001", "missing.pdf"),
            ("LINKS001", "sym.pdf"),
            ("LINKS002", "nested.pdf"),
            ("LINKS003", "abs-sym.pdf"),
            ("LINKT001", "notes.txt"),
        ])
        self.zotero.linked_file_mode = "redirect-symlink"
        code, text = self.main("files", "--linked-base", str(linked_base))
        self.assertEqual(code, 1)
        self.assertEqual(self.library.uploads, {})
        self.assertIn("linked-file-missing 1", text)
        self.assertIn("linked-file-not-pdf 1", text)
        self.assertIn("linked-file-symlink 3", text)

    def test_standalone_linked_pdf_is_delivered_before_preview_and_warns_when_base_unknown(self):
        linked_base = self.root / "StandaloneBase"
        (linked_base / "scans").mkdir(parents=True)
        (linked_base / "scans" / "linked scan.pdf").write_bytes(PDF + b"SOLOLINK")
        self.zotero.items = [
            item("LNKSL001", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/pdf", "path": "attachments:scans/linked scan.pdf"}),
        ]
        self.zotero.linked_file_mode = "missing"
        # Without --linked-base: reported with linked-base-unknown and hint.
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.assertEqual(self.library.file_items, [])
        self.assertIn("linked-base-unknown 1", text)
        self.assertIn("--linked-base", text)
        # Re-run with --linked-base: standalone linked PDF is delivered under linked/<key>/<name>.
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data),
                               "--linked-base", str(linked_base))
        self.assertEqual(code, 0, text)
        self.assertEqual([f["path"] for f in self.library.file_items],
                         ["linked/LNKSL001/linked scan.pdf"])
        self.assertEqual(self.library.file_items[0]["bytes"], PDF + b"SOLOLINK")
        saved = json.loads((self.library.config / zi.STATE_FILE).read_text())
        self.assertEqual(saved["linked_base"], str(linked_base))

    def test_probe_non_blocking_differs_and_blocking_differs_count(self):
        # Reproduce real Zotero 7 local API: no csljson, missing attachment size,
        # and /items omits trashed items while /items/trash has one.
        parent = item("AAAA0001", {"itemType": "journalArticle", "title": "Paper without csl"},
                      attachment="PDFA0001")
        del parent["links"]["attachment"]["attachmentSize"]
        attachment = item("PDFA0001", {"itemType": "attachment", "linkMode": "imported_file",
                                       "contentType": "application/pdf", "filename": "a.pdf"},
                          parent="AAAA0001")
        trashed = item("TRSH0001", {"itemType": "journalArticle", "title": "Deleted paper", "deleted": 1})
        self.zotero.items = [parent, attachment]
        self.zotero.trash_items = [trashed]
        code, text = self.main("probe")
        self.assertEqual(code, 0, text)
        report = json.loads(text)
        by_name = {c["check"]: c for c in report["checks"]}
        for name in ("csljson", "attachment-size", "trash-marker"):
            self.assertEqual(by_name[name]["result"], "differs", name)
            self.assertFalse(by_name[name]["blocking"], name)
            self.assertTrue(by_name[name]["detail"])
        self.assertEqual(report["blocking_differs"], 0)
        self.assertIn("回收站条目未列出", by_name["trash-marker"]["detail"])
        self.assertEqual(by_name["trash-marker"]["evidence"]["trashed_items_excluded_count"], "回收站条目未列出")
        self.assertEqual(by_name["trash-marker"]["evidence"]["trash_sample_in_items"], 0)
        self.assertEqual(by_name["trash-marker"]["evidence"]["trash_sample_unmarked_in_items"], 0)
        # Importing the same library does not send TRSH0001 and states trashed items were not listed.
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        sent = {i["key"] for part in self.library.parts.values() for i in part.get("items", [])}
        self.assertNotIn("TRSH0001", sent)
        self.assertIn("回收站条目未列出", text)
        # Blocking case 1: /items leaks a trashed item without data.deleted.
        unmarked = item("TRSH0001", {"itemType": "journalArticle", "title": "Deleted without flag"})
        self.zotero.items = [parent, attachment, unmarked]
        report = json.loads(self.main("probe")[1])
        by_name = {c["check"]: c for c in report["checks"]}
        self.assertEqual(by_name["trash-marker"]["result"], "differs")
        self.assertTrue(by_name["trash-marker"]["blocking"])
        self.assertEqual(report["blocking_differs"], 1)
        # Blocking case 2: broken items-shape and missing /groups path.
        broken = {"key": "BROKEN01", "data": {"key": "BROKEN01", "itemType": "journalArticle"}}
        self.zotero.items = [parent, broken]
        self.zotero.trash_items = []
        self.zotero.status_overrides["/api/users/0/groups"] = 404
        report = json.loads(self.main("probe")[1])
        by_name = {c["check"]: c for c in report["checks"]}
        self.assertEqual(by_name["items-shape"]["result"], "differs")
        self.assertTrue(by_name["items-shape"]["blocking"])
        self.assertEqual(by_name["local-paths"]["result"], "differs")
        self.assertTrue(by_name["local-paths"]["blocking"])
        self.assertEqual(report["blocking_differs"], 2)

    def test_startup_retry_recovers_after_two_connection_refused_and_503(self):
        # First two calls fail with ConnectionRefusedError; third succeeds and probe passes.
        sleeps = []
        attempts = [0]
        original_open = urllib.request.OpenerDirector.open

        def flaky_open(opener_self, request, *args, **kwargs):
            attempts[0] += 1
            if attempts[0] <= 2:
                raise urllib.error.URLError(ConnectionRefusedError("Zotero starting"))
            return original_open(opener_self, request, *args, **kwargs)

        with mock.patch.object(urllib.request.OpenerDirector, "open", flaky_open), \
                mock.patch.object(zi.time, "sleep", side_effect=sleeps.append):
            code, text = self.main("probe")
        self.assertEqual(code, 0, text)
        self.assertEqual(sleeps, [1, 2])
        self.assertEqual(json.loads(text)["blocking_differs"], 0)
        # Transient ConnectionResetError, TimeoutError, and HTTP 503 also retry and succeed.
        for label, error_factory in (
            ("reset", lambda: ConnectionResetError("reset")),
            ("timeout", lambda: TimeoutError("timed out")),
        ):
            with self.subTest(kind=label):
                sleeps.clear()
                calls = [0]
                client = zi.ZoteroLocal(self.zotero.address, sleep=sleeps.append)
                orig = client.opener.open

                def fail_twice(req, *args, **kwargs):
                    calls[0] += 1
                    if calls[0] <= 2:
                        raise error_factory()
                    return orig(req, *args, **kwargs)

                client.opener.open = fail_twice
                status, _, resp = client.request("/users/0/items", {"limit": 1})
                if resp is not None:
                    resp.close()
                self.assertEqual(status, 200)
                self.assertEqual(sleeps, [1, 2])
        sleeps.clear()
        self.zotero.fail_next_statuses = [503, 503]
        client = zi.ZoteroLocal(self.zotero.address, sleep=sleeps.append)
        status, _, resp = client.request("/users/0/items", {"limit": 1})
        if resp is not None:
            resp.close()
        self.assertEqual(status, 200)
        self.assertEqual(sleeps, [1, 2])

    def test_explicit_http_errors_404_and_403_do_not_retry(self):
        self.zotero.status_overrides["/api/users/0/forbidden"] = 403
        for path, expected in (("/users/0/items/NOPE0001", 404), ("/users/0/forbidden", 403)):
            with self.subTest(status=expected):
                sleeps = []
                before = len(self.zotero.requests)
                client = zi.ZoteroLocal(self.zotero.address, sleep=sleeps.append)
                status, _, resp = client.request(path)
                self.assertIsNone(resp)
                self.assertEqual(status, expected)
                self.assertEqual(sleeps, [])
                self.assertEqual(len(self.zotero.requests) - before, 1)

    def test_trashed_parent_children_marked_deleted_and_true_orphan_kept_unmarked(self):
        # /items omits TRSH0001 (which lives in /items/trash), while still returning
        # TRSH0001's attachment + annotation without data.deleted, plus one true orphan.
        live = item("AAAA0001", {"itemType": "journalArticle", "title": "Live synthetic paper"})
        trashed_parent = item("TRSH0001", {"itemType": "journalArticle",
                                           "title": "Secret trashed parent title", "deleted": 1})
        trashed_pdf = item("TRSHPDF1", {"itemType": "attachment", "linkMode": "imported_file",
                                        "contentType": "application/pdf", "filename": "trashed.pdf"},
                           parent="TRSH0001")
        trashed_anno = item("TRSHANN1", {"itemType": "annotation", "annotationType": "highlight",
                                         "annotationText": "trashed highlight",
                                         "annotationPosition": json.dumps({"pageIndex": 0, "rects": [[1, 2, 3, 4]]})},
                            parent="TRSHPDF1")
        true_orphan = item("ORPH0001", {"itemType": "attachment", "linkMode": "imported_file",
                                        "contentType": "application/pdf", "filename": "orphan.pdf"},
                           parent="GHOST999")
        self.zotero.items = [live, trashed_pdf, trashed_anno, true_orphan]
        self.zotero.trash_items = [trashed_parent]
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        sent = {i["key"]: i for part in self.library.parts.values() for i in part.get("items", [])}
        # Trashed parent itself (and its title/content) must NOT be sent.
        self.assertNotIn("TRSH0001", sent)
        self.assertNotIn("Secret trashed parent title", json.dumps(self.library.parts))
        # Children of trashed parent are marked data.deleted=True -> adapter counts trashed-item (2).
        self.assertIs(sent["TRSHPDF1"]["data"].get("deleted"), True)
        self.assertIs(sent["TRSHANN1"]["data"].get("deleted"), True)
        # True orphan stays unmarked -> adapter counts child-without-parent (1).
        self.assertFalse(sent["ORPH0001"]["data"].get("deleted"))
        self.assertFalse(sent["AAAA0001"]["data"].get("deleted"))

    def test_paging_fetches_all_items_under_server_page_cap_and_fails_on_total_mismatch(self):
        # 1) Server caps each page to 25 items (< PAGE=100), Total-Results=60: must fetch all 60.
        many = [item(f"PAGE{i:04d}", {"itemType": "journalArticle", "title": f"Paged paper {i}"})
                for i in range(60)]
        self.zotero.items = many
        self.zotero.max_page_size = 25
        client = zi.ZoteroLocal(self.zotero.address)
        fetched = client.items("user")
        self.assertEqual(len(fetched), 60)
        self.assertEqual([i["key"] for i in fetched], [i["key"] for i in many])

        # 2) Truncated response (Total-Results=60, only 40 items available): script fails cleanly.
        self.zotero.items = many[:40]
        self.zotero.total_overrides["/items"] = 60
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 3, text)
        self.assertIn("zotero-total-mismatch", text)

        # 3) Total-Results changes mid-paging: script fails cleanly.
        self.zotero.items = many
        self.zotero.total_overrides["/items"] = lambda start, n: n if start == 0 else n + 1
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 3, text)
        self.assertIn("zotero-total-mismatch", text)

    def test_non_pdf_attachments_and_differs_from_primary_hash_upload(self):
        linked_base = self.root / "LinkedAttachments"
        linked_base.mkdir()
        (linked_base / "notes.docx").write_bytes(b"PK\x03\x04synthetic-docx")
        self.zotero.items = [
            item("AAAA0001", {"itemType": "journalArticle", "title": "Paper with attachments"}),
            item("PDFA0001", {"itemType": "attachment", "linkMode": "imported_file",
                              "contentType": "application/pdf", "filename": "main.pdf"},
                 parent="AAAA0001"),
            item("SNAP0001", {"itemType": "attachment", "linkMode": "imported_url",
                              "contentType": "text/html", "filename": "snapshot.html"},
                 parent="AAAA0001"),
            item("REDR0001", {"itemType": "attachment", "linkMode": "imported_file",
                              "contentType": "text/plain", "filename": "readme.txt"},
                 parent="AAAA0001"),
            item("LINKDOC1", {"itemType": "attachment", "linkMode": "linked_file",
                              "contentType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                              "path": "attachments:notes.docx"},
                 parent="AAAA0001"),
        ]
        self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.store("PDFA0001", "main.pdf")
        snap_dir = self.data / "storage" / "SNAP0001"
        snap_dir.mkdir(parents=True, exist_ok=True)
        (snap_dir / "snapshot.html").write_bytes(b"<html><body>Snap</body></html>")
        (snap_dir / "other.css").write_bytes(b"body{}")
        self.library.pending = {
            "00000001-0000-4000-8000-000000000000": {
                "file_id": "00000001-0000-4000-8000-000000000000",
                "external_id": "PDFA0001",
                "file_name": "main.pdf",
                "use": "primary-pdf",
                "size_bytes": None,
                "action": "hash",
                "status": "pending",
                "differs": True,
            },
            "00000002-0000-4000-8000-000000000000": {
                "file_id": "00000002-0000-4000-8000-000000000000",
                "external_id": "SNAP0001",
                "file_name": "snapshot.html",
                "use": "attachment",
                "size_bytes": None,
                "action": "upload",
                "status": "pending",
            },
            "00000003-0000-4000-8000-000000000000": {
                "file_id": "00000003-0000-4000-8000-000000000000",
                "external_id": "REDR0001",
                "file_name": "readme.txt",
                "use": "attachment",
                "size_bytes": None,
                "action": "upload",
                "status": "pending",
            },
            "00000004-0000-4000-8000-000000000000": {
                "file_id": "00000004-0000-4000-8000-000000000000",
                "external_id": "LINKDOC1",
                "file_name": "notes.docx",
                "use": "attachment",
                "size_bytes": None,
                "action": "upload",
                "status": "pending",
            },
        }
        self.library.state = "running"
        # API returns file:// redirect to .txt for REDR0001 (allowed for attachment), 404 for others.
        self.zotero.file_mode = "redirect-other"
        self.zotero.status_overrides["/api/users/0/items/PDFA0001/file"] = 404
        self.zotero.status_overrides["/api/users/0/items/SNAP0001/file"] = 404
        self.zotero.linked_file_mode = "missing"
        code, text = self.main("files", "--linked-base", str(linked_base))
        self.assertEqual(code, 0, text)
        self.assertIn("attached\tmain.pdf", text)
        # PDFA0001 did /hash then /bytes (2 calls), settled as attached.
        self.assertEqual(len(self.library.uploads["00000001-0000-4000-8000-000000000000"]), 2)
        self.assertEqual(self.library.uploads["00000001-0000-4000-8000-000000000000"][1], PDF + b"PDFA0001")
        # SNAP0001 matched exact filename snapshot.html inside storage (ignored other.css).
        self.assertEqual(self.library.uploads["00000002-0000-4000-8000-000000000000"], [b"<html><body>Snap</body></html>"])
        # REDR0001 followed file:// redirect to non-PDF .txt because use == "attachment".
        self.assertEqual(self.library.uploads["00000003-0000-4000-8000-000000000000"], [b"not a pdf"])
        # LINKDOC1 read linked non-PDF .docx from linked_base.
        self.assertEqual(self.library.uploads["00000004-0000-4000-8000-000000000000"], [b"PK\x03\x04synthetic-docx"])

    def test_s01_resume_same_name_standalone_pdfs_checks_content_sha256(self):
        # Only SOLO0002 is present on disk during Run 1 (SOLO0001 is missing), both named "untitled scan.pdf".
        (self.data / "storage" / "SOLO0002").mkdir(parents=True, exist_ok=True)
        (self.data / "storage" / "SOLO0002" / "untitled scan.pdf").write_bytes(PDF + b"second-content")

        client = zi.upload.Client(self.library.config)
        zotero = zi.ZoteroLocal(self.zotero.address)
        orig_call = client.call

        def interrupt_preview(path, payload, **kwargs):
            if path.endswith("/preview"):
                raise KeyboardInterrupt()
            return orig_call(path, payload, **kwargs)

        client.call = interrupt_preview
        with self.assertRaises(KeyboardInterrupt):
            zi.import_library(
                client,
                zotero,
                self.library.config,
                "user",
                [],
                self.data,
                io.StringIO(),
            )

        self.assertEqual(
            [f["path"] for f in self.library.file_items],
            ["storage/SOLO0002/untitled scan.pdf"],
        )

        # Fix SOLO0001 with different content and resume: SOLO0001 MUST be uploaded, SOLO0002 MUST NOT repeat.
        (self.data / "storage" / "SOLO0001").mkdir(parents=True, exist_ok=True)
        (self.data / "storage" / "SOLO0001" / "untitled scan.pdf").write_bytes(PDF + b"first-content")
        code, text = self.main("import", "--library", "user", "--data-dir", str(self.data))
        self.assertEqual(code, 0, text)
        self.assertEqual(
            sorted(f["path"] for f in self.library.file_items),
            ["storage/SOLO0001/untitled scan.pdf", "storage/SOLO0002/untitled scan.pdf"],
        )
        by_path = {f["path"]: f["bytes"] for f in self.library.file_items}
        self.assertEqual(by_path["storage/SOLO0001/untitled scan.pdf"], PDF + b"first-content")
        self.assertEqual(by_path["storage/SOLO0002/untitled scan.pdf"], PDF + b"second-content")

    def test_s02_changing_collection_refuses_active_batch_and_resumed_preview_reports_accurately(self):
        # Run 1 selects COLL0002.
        code1, text1 = self.main(
            "import",
            "--library",
            "user",
            "--collection",
            "COLL0002",
            "--data-dir",
            str(self.data),
        )
        self.assertEqual(code1, 0, text1)
        self.assertEqual(self.state()["collections"], ["COLL0002"])

        # Simulate server recognition already running on that collecting batch.
        self.library.recognition = {"state": "running"}
        calls_before = len(self.library.calls)

        # Run 2 switches to COLL0003 -> must refuse instead of silently reusing COLL0002's batch.
        code_mismatch, text_mismatch = self.main(
            "import",
            "--library",
            "user",
            "--collection",
            "COLL0003",
            "--data-dir",
            str(self.data),
        )
        self.assertEqual(code_mismatch, 1, text_mismatch)
        self.assertIn("所选分类与本次不同", text_mismatch)
        self.assertNotIn("已交给文献库", text_mismatch)
        self.assertFalse(
            any(c.endswith("/preview") for c in self.library.calls[calls_before:])
        )

        # Run 3 re-runs with original COLL0002 -> resumes cleanly and does not falsely claim new delivery.
        code_resume, text_resume = self.main(
            "import",
            "--library",
            "user",
            "--collection",
            "COLL0002",
            "--data-dir",
            str(self.data),
        )
        self.assertEqual(code_resume, 0, text_resume)
        self.assertIn("续用上次已开始认篇的批次", text_resume)
        self.assertNotIn("已交给文献库", text_resume)


    def test_save_state_atomic_preserves_existing_file_on_write_error(self):
        zi.save_state(self.library.config, "b-old", "user", self.data)
        state_path = self.library.config / zi.STATE_FILE
        before = state_path.read_text(encoding="utf-8")
        with mock.patch.object(zi.json, "dump", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                zi.save_state(self.library.config, "b-new", "user", self.data)
        self.assertEqual(state_path.read_text(encoding="utf-8"), before)
        self.assertEqual(
            [p.name for p in self.library.config.iterdir() if ".tmp." in p.name],
            [],
        )


if __name__ == "__main__":
    unittest.main()
