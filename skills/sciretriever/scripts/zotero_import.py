#!/usr/bin/env python3
"""Import one Zotero library into SciRetriever through an intake batch.

Usage:
  zotero_import.py [--config-dir DIR] [--zotero URL] probe [--library LIB]
  zotero_import.py [--config-dir DIR] [--zotero URL] libraries [--library LIB]
  zotero_import.py [--config-dir DIR] [--zotero URL] import --library LIB
                   [--collection KEY ...] [--data-dir DIR] [--linked-base DIR]
  zotero_import.py [--config-dir DIR] [--zotero URL] files [--data-dir DIR]
                   [--linked-base DIR]

LIB is `user` (the personal library) or `group:<ID>`. Zotero is only read,
never written. The library address and Web key come from the
connection files in --config-dir (default ~/.config/sciretriever), exactly as
for upload_files.py; no token is accepted on the command line or printed.
`import` sends the data and the standalone PDFs and starts the preview; once
recognition finishes, the server automatically starts admission in the
background without confirmation. `files` then uploads the PDFs the library
still lists as pending. Only the batch ID, the library, the data folder and an
explicit --linked-base are kept locally (zotero-import.json in the config
directory); re-running continues from the library's pending list.
"""
import argparse
import collections as counters
import configparser
import errno
import http.client
import importlib.util
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PureWindowsPath

_SPEC = importlib.util.spec_from_file_location(
    "sciretriever_upload_files", Path(__file__).resolve().with_name("upload_files.py")
)
upload = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(upload)

DEFAULT_ZOTERO = "http://localhost:23119"
STATE_FILE = "zotero-import.json"
#: JSON bytes of one data segment; the library accepts 8 MiB with its envelope.
SEGMENT_BYTES = 6 * 1024 * 1024
KEY = re.compile(r"[A-Z0-9]{8}")
ENABLE_HINT = ("请在 Zotero 里打开本地接口：设置 → 高级 → 勾选“允许此计算机上的其他应用程序与 Zotero 通讯”，"
               "然后重新运行。本程序不会改动 Zotero 的设置，也不会尝试别的地址。")
ZOTERO_RETRY_BACKOFF = (1, 2, 4, 8, 8)
ZOTERO_RETRY_MAX_WAIT = 30.0


def _is_transient_zotero_error(error):
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    if isinstance(reason, (ConnectionRefusedError, ConnectionResetError, ConnectionAbortedError,
                           BrokenPipeError, TimeoutError, socket.timeout,
                           http.client.RemoteDisconnected, http.client.BadStatusLine,
                           http.client.IncompleteRead)):
        return True
    if isinstance(reason, OSError) and reason.errno in (
        errno.ECONNREFUSED, errno.ECONNRESET, errno.ECONNABORTED, errno.ETIMEDOUT, errno.EPIPE
    ):
        return True
    return False


class ZoteroUnavailable(Exception):
    def __init__(self, code, status=None):
        super().__init__(code)
        self.code, self.status = code, status


class _KeepRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # Report a redirect instead of following it.


class ZoteroLocal:
    """Every path, header and paging rule used on Zotero's local API.

    Written from Zotero's public local API documentation (the Web API v3 under
    /api, the personal library as /users/0); to be confirmed by `probe`.
    """
    HEADERS = {"Zotero-API-Version": "3", "Zotero-Allowed-Request": "1"}
    PAGE = 100

    def __init__(self, address=DEFAULT_ZOTERO, timeout=30, *, sleep=None):
        parsed = urllib.parse.urlsplit(address.rstrip("/"))
        if (parsed.scheme not in ("http", "https") or not parsed.hostname
                or parsed.username is not None or parsed.password is not None
                or parsed.path or parsed.query or parsed.fragment):
            raise ZoteroUnavailable("zotero-address-invalid")
        self.base = address.rstrip("/") + "/api"
        self.timeout = timeout
        self._sleep = sleep
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _KeepRedirect())

    @staticmethod
    def library_path(library):
        return "/users/0" if library == "user" else "/groups/" + library.split(":", 1)[1]

    def request(self, path, query=None):
        """GET without following redirects: (status, headers, response or None).

        Retries transient startup failures (connection refused/reset, timeout,
        or HTTP 503) with 1, 2, 4, 8 s backoff up to ZOTERO_RETRY_MAX_WAIT s.
        Explicit HTTP responses (e.g. 404, 403) are returned without retrying.
        """
        url = self.base + path + ("?" + urllib.parse.urlencode(query) if query else "")
        sleep_fn = self._sleep if self._sleep is not None else time.sleep
        waited = 0.0
        started = time.monotonic()
        attempt = 0
        while True:
            try:
                response = self.opener.open(urllib.request.Request(url, headers=self.HEADERS), timeout=self.timeout)
                return response.status, response.headers, response
            except urllib.error.HTTPError as error:
                headers, status = error.headers, error.code
                error.close()
                if status == 503 and attempt < len(ZOTERO_RETRY_BACKOFF):
                    delay = ZOTERO_RETRY_BACKOFF[attempt]
                    if (waited + delay <= ZOTERO_RETRY_MAX_WAIT
                            and (time.monotonic() - started) + delay <= ZOTERO_RETRY_MAX_WAIT):
                        sleep_fn(delay)
                        waited += delay
                        attempt += 1
                        continue
                return status, headers, None
            except (urllib.error.URLError, socket.timeout, OSError, http.client.HTTPException) as error:
                if _is_transient_zotero_error(error) and attempt < len(ZOTERO_RETRY_BACKOFF):
                    delay = ZOTERO_RETRY_BACKOFF[attempt]
                    if (waited + delay <= ZOTERO_RETRY_MAX_WAIT
                            and (time.monotonic() - started) + delay <= ZOTERO_RETRY_MAX_WAIT):
                        sleep_fn(delay)
                        waited += delay
                        attempt += 1
                        continue
                raise ZoteroUnavailable("zotero-unreachable") from None

    def json(self, path, query=None):
        status, headers, response = self.request(path, query)
        if status != 200 or response is None:
            raise ZoteroUnavailable("zotero-http-" + str(status), status)
        with response:
            try:
                return json.loads(response.read()), headers
            except ValueError:
                raise ZoteroUnavailable("zotero-response-invalid") from None

    def check(self):
        status, _, response = self.request("/users/0/items", {"limit": 1})
        if response is not None:
            response.close()
        if status != 200:
            raise ZoteroUnavailable("zotero-local-api-disabled", status)

    def pages(self, path, query=None):
        start = 0
        expected_total = None
        while True:
            values, headers = self.json(path, {**(query or {}), "start": start, "limit": self.PAGE})
            if not isinstance(values, list):
                raise ZoteroUnavailable("zotero-response-invalid")
            raw_total = headers.get("Total-Results")
            if raw_total is not None:
                if not raw_total.isdigit():
                    raise ZoteroUnavailable("zotero-response-invalid")
                page_total = int(raw_total)
                if expected_total is None:
                    expected_total = page_total
                elif page_total != expected_total:
                    raise ZoteroUnavailable("zotero-total-mismatch")
            if not values:
                if expected_total is not None and start != expected_total:
                    raise ZoteroUnavailable("zotero-total-mismatch")
                return
            yield from values
            start += len(values)
            if expected_total is not None:
                if start == expected_total:
                    return
                if start > expected_total:
                    raise ZoteroUnavailable("zotero-total-mismatch")
            elif len(values) < self.PAGE:
                return

    def items(self, library):
        path = self.library_path(library) + "/items"
        try:
            return list(self.pages(path, {"include": "data,csljson"}))
        except ZoteroUnavailable as error:
            # Without csljson the adapter maps the Zotero fields (6.4.9).
            if error.status != 400:
                raise
            return list(self.pages(path))

    def trash_items(self, library):
        """Fetch /items/trash pages, or None if the local API does not support it."""
        path = self.library_path(library) + "/items/trash"
        try:
            return list(self.pages(path))
        except ZoteroUnavailable as error:
            if error.status in (400, 404, 405, 501):
                return None
            raise

    def collections(self, library):
        return list(self.pages(self.library_path(library) + "/collections"))

    def groups(self):
        return list(self.pages("/users/0/groups"))

    def total(self, path):
        _, headers = self.json(path, {"limit": 1})
        value = headers.get("Total-Results")
        return int(value) if value and value.isdigit() else None

    def item(self, library, key):
        """Fetch one item's JSON object, or None when absent (404)."""
        status, _, response = self.request(self.library_path(library) + "/items/" + key)
        if status == 200 and response is not None:
            with response:
                try:
                    value = json.loads(response.read())
                    return value if isinstance(value, dict) else None
                except ValueError:
                    raise ZoteroUnavailable("zotero-response-invalid") from None
        if response is not None:
            response.close()
        if status == 404:
            return None
        raise ZoteroUnavailable("zotero-http-" + str(status), status)

    def file(self, library, key, directory, *, pdf_only=True):
        """The attachment's bytes as a local path, or None when the API gives none.

        A redirect to file:// names the file on this computer; a 200 response
        is the file itself, kept in `directory` until the upload ends.
        """
        status, headers, response = self.request(self.library_path(library) + "/items/" + key + "/file")
        if response is not None and status == 200:
            target = Path(directory) / key
            with response, open(target, "wb") as stream:
                shutil.copyfileobj(response, stream, 1 << 20)
            return str(target)
        if response is not None:
            response.close()
        location = headers.get("Location") if headers else None
        if status in (301, 302, 303, 307, 308) and location:
            parsed = urllib.parse.urlsplit(location)
            if parsed.scheme == "file":
                path = urllib.request.url2pathname(parsed.path)
                if ((not pdf_only or path.lower().endswith(".pdf"))
                        and not os.path.islink(path)
                        and os.path.isfile(path)):
                    return path
        return None


def library_name(zotero, library):
    if library == "user":
        return "我的文库"
    wanted = library.split(":", 1)[1]
    for group in zotero.groups():
        if str(group.get("id")) == wanted:
            data = group.get("data") if isinstance(group.get("data"), dict) else {}
            return str(data.get("name") or "群组 " + wanted)
    raise ZoteroUnavailable("zotero-library-missing")


def library_argument(value):
    if value == "user" or re.fullmatch(r"group:[0-9]{1,12}", value or ""):
        return value
    raise argparse.ArgumentTypeError("library must be `user` or `group:<ID>`")


# --- Local record ---------------------------------------------------------

def load_state(directory):
    try:
        value = json.loads((Path(directory) / STATE_FILE).read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _normalize_uploaded_files(value):
    if not isinstance(value, list):
        return None
    out = []
    for item in value:
        if (
            isinstance(item, dict)
            and isinstance(item.get("key"), str)
            and isinstance(item.get("name"), str)
            and isinstance(item.get("sha256"), str)
            and item["sha256"]
        ):
            out.append(
                {
                    "key": item["key"],
                    "name": item["name"],
                    "sha256": item["sha256"].lower(),
                }
            )
    return out


STATE_FLUSH_INTERVAL_FILES = 50
STATE_FLUSH_INTERVAL_SECONDS = 5.0


def _atomic_write_json(path, payload):
    """Write JSON to a 0600 temp file in the same directory, fsync, and replace."""
    if path.is_symlink():
        raise OSError("state file must not be a symlink")
    tmp_path = path.parent / f".{path.name}.tmp.{os.getpid()}.{time.monotonic_ns()}"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(tmp_path, flags, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            if hasattr(os, "fchmod"):
                os.fchmod(stream.fileno(), 0o600)
            json.dump(payload, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def save_state(
    directory,
    batch_id,
    library,
    data_dir,
    linked_base=None,
    *,
    collections=None,
    uploaded_files=None,
):
    path = Path(directory) / STATE_FILE
    state = {"batch_id": batch_id, "library": library, "data_dir": str(data_dir)}
    if linked_base is not None:
        state["linked_base"] = str(linked_base)
    if collections is not None:
        state["collections"] = sorted(set(collections))
    if uploaded_files is not None:
        state["uploaded_files"] = list(uploaded_files)
    _atomic_write_json(path, state)


# --- Selection and segments ------------------------------------------------

def _data(item):
    return item.get("data") if isinstance(item, dict) and isinstance(item.get("data"), dict) else {}


def _key(item):
    key = item.get("key") if isinstance(item, dict) else None
    return key if isinstance(key, str) else _data(item).get("key")


def _missing_root(key, parents):
    """Return the missing ancestor key at the top of `key`'s parentItem chain, or None."""
    seen = set()
    current = key
    while current not in seen:
        seen.add(current)
        parent = parents.get(current)
        if not parent:
            return None
        if parent not in parents:
            return parent
        current = parent
    return None


def mark_trashed_children(zotero, library, items):
    """Mark items whose missing ancestor lives in /items/trash with data.deleted=True.

    Zotero's local /items endpoint omits trashed parent items while still
    returning their attachments, notes, and annotations without data.deleted.
    Checking /items/trash identifies those descendants so the server counts
    them as trashed-item instead of child-without-parent, without sending
    trashed parent metadata or content.
    """
    parents = {_key(i): _data(i).get("parentItem") or None for i in items if _key(i)}
    missing_by_item = {}
    for i in items:
        key = _key(i)
        if not key or _data(i).get("deleted"):
            continue
        missing = _missing_root(key, parents)
        if missing:
            missing_by_item[key] = missing
    if not missing_by_item:
        return items, 0
    trash = zotero.trash_items(library)
    if not trash:
        return items, 0
    trash_keys = {_key(t) for t in trash if _key(t)}
    marked = 0
    out = []
    for i in items:
        key = _key(i)
        if key in missing_by_item and missing_by_item[key] in trash_keys:
            out.append({**i, "data": {**_data(i), "deleted": True}})
            marked += 1
        else:
            out.append(i)
    return out, marked


def select(items, collections, chosen):
    """The items to send and the collections to send with them (6.4.9).

    With chosen collections: the top-level items in them or their
    subcollections, with all descendants; the collections sent are only those
    and their ancestors. Memberships in other collections are left out by the
    library.
    """
    by_key = {_key(c): c for c in collections}
    parent_of = {k: _data(c).get("parentCollection") or None for k, c in by_key.items()}
    if not chosen:
        return list(items), list(collections)
    missing = [k for k in chosen if k not in by_key]
    if missing:
        raise ValueError("collection-missing")
    scope = set(chosen)
    grew = True
    while grew:
        grew = False
        for key, parent in parent_of.items():
            if parent in scope and key not in scope:
                scope.add(key)
                grew = True
    kept = {_key(i) for i in items
            if not _data(i).get("parentItem") and scope & set(_data(i).get("collections") or [])}
    grew = True
    while grew:
        grew = False
        for item in items:
            if _data(item).get("parentItem") in kept and _key(item) not in kept:
                kept.add(_key(item))
                grew = True
    sent = [i for i in items if _key(i) in kept]
    needed = set(scope)
    for key in list(needed):
        parent = parent_of.get(key)
        while parent and parent in by_key and parent not in needed:
            needed.add(parent)
            parent = parent_of.get(parent)
    return sent, [c for c in collections if _key(c) in needed]


def _size(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()) + 1


def segments(items, collections):
    """Data segments: collections first, then each parent with all its children.

    Children are followed up the `parentItem` chain, so an annotation (whose
    parent is the attachment it is on) travels with the attachment's parent
    item, as the library needs to put it under the preferred PDF (6.4.13).
    """
    parents = {_key(i): _data(i).get("parentItem") for i in items}

    def root(key):
        seen = set()
        while parents.get(key) and parents[key] in parents and key not in seen:
            seen.add(key)
            key = parents[key]
        return key

    units = {}
    for item in items:
        units.setdefault(root(_key(item)), []).append(item)
    out, skipped = [], 0

    def pack(field, groups):
        nonlocal skipped
        current, size = [], 0
        for group in groups:
            weight = sum(_size(v) for v in group)
            if weight > SEGMENT_BYTES:
                skipped += 1
                continue
            if current and size + weight > SEGMENT_BYTES:
                out.append({field: current})
                current, size = [], 0
            current.extend(group)
            size += weight
        if current:
            out.append({field: current})

    pack("collections", [[c] for c in sorted(collections, key=lambda c: str(_key(c)))])
    pack("items", [sorted(units[k], key=lambda i: (i is not units[k][0], str(_key(i))))
                   for k in sorted(units, key=str)])
    return out, skipped


#: Why an annotation was not imported, as the library reports it (6.4.13).
ANNOTATION_REASONS = {
    "unsupported-kind": "便签、文字框或手绘",
    "annotation-other-file": "在其他附件上",
    "pdf-differs": "PDF 与库里的不同",
    "file-missing": "文件没交来",
    "position-invalid": "位置换算不了",
    "comment-too-long": "评论超过 20,000 字",
    "quote-invalid": "原文缺失或太长",
    "already-imported": "以前导入过",
}


def annotation_line(summary, estimated):
    """One line on the batch's annotations, or None when the batch has no counts."""
    counts = summary.get("annotations") if isinstance(summary, dict) else None
    if not isinstance(counts, dict) or not isinstance(counts.get("by_reason"), dict):
        return None
    reasons = [f"{ANNOTATION_REASONS.get(k, k)} {v}" for k, v in sorted(counts["by_reason"].items())
               if isinstance(v, int) and v > 0]
    head = (f"批注：PDF 交来并与库里的主 PDF 相同时可导入 {counts.get('importable', 0)} 条"
            if estimated else
            f"批注：已导入 {counts.get('imported', 0)} 条，还在等文件的 {counts.get('deferred', 0)} 条")
    return head + ("；不导入：" + "，".join(reasons) if reasons else "") + "。"


def _attachment_filename(data):
    filename = data.get("filename")
    name = filename.strip() if isinstance(filename, str) and filename.strip() else None
    if not name and data.get("linkMode") == "linked_file":
        raw = data.get("path")
        if not isinstance(raw, str) or not raw.strip():
            return None
        raw = raw.strip()
        stripped = raw[len("attachments:"):] if raw.startswith("attachments:") else raw
        if not stripped or stripped.endswith(("/", "\\")):
            return None
        last = re.split(r"[/\\]", stripped)[-1].strip()
        if not last or re.match(r"^[a-zA-Z]:", last):
            return None
        name = last
    if (not name or "/" in name or "\\" in name or name in (".", "..")
            or len(name) > 1024 or any(ord(ch) < 32 or ord(ch) == 127 for ch in name)):
        return None
    return name


def standalone_pdfs(items):
    return sorted(
        (i for i in items
         if _data(i).get("itemType") == "attachment" and not _data(i).get("parentItem")
         and not _data(i).get("deleted")
         and str(_data(i).get("contentType", "")).lower() == "application/pdf"
         and _data(i).get("linkMode") in ("imported_file", "imported_url", "linked_file")
         and _attachment_filename(_data(i)) is not None),
        key=lambda i: _key(i))


# --- Finding a file ---------------------------------------------------------

_BASE_ATTACHMENT_PREF = re.compile(
    r'^\s*user_pref\(\s*"extensions\.zotero\.baseAttachmentPath"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)\s*;\s*$'
)
LINKED_BASE_HINT = ("提示：有相对路径的链接附件找不到根目录；"
                    "请查看 Zotero 设置 → 高级 → 文件和文件夹 → 链接附件根目录，"
                    "用 --linked-base <目录> 重新运行。")


def default_profile_roots():
    if sys.platform == "darwin":
        return [Path.home() / "Library" / "Application Support" / "Zotero"]
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) if appdata else Path.home() / "AppData" / "Roaming"
        return [base / "Zotero" / "Zotero"]
    return [Path.home() / ".zotero" / "zotero"]


def _prefs_candidates(root):
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        return []
    candidates, seen = [], set()

    def add(path):
        key = str(path)
        if key not in seen:
            seen.add(key)
            candidates.append(path)

    ini = root / "profiles.ini"
    if ini.is_file() and not ini.is_symlink():
        parser = configparser.RawConfigParser()
        try:
            parser.read(ini, encoding="utf-8")
        except (OSError, configparser.Error):
            parser = None
        if parser is not None:
            for section in parser.sections():
                if section.startswith("Install") and parser.has_option(section, "Default"):
                    rel = parser.get(section, "Default").strip()
                    if rel:
                        add(root / rel / "prefs.js")
            profiles = []
            for section in parser.sections():
                if not section.startswith("Profile") or not parser.has_option(section, "Path"):
                    continue
                raw_path = parser.get(section, "Path").strip()
                if not raw_path:
                    continue
                is_rel = parser.get(section, "IsRelative", fallback="1").strip() != "0"
                is_default = parser.get(section, "Default", fallback="0").strip() == "1"
                profile_dir = (root / raw_path) if is_rel else Path(raw_path)
                profiles.append((0 if is_default else 1, section, profile_dir / "prefs.js"))
            for _, _, prefs_path in sorted(profiles):
                add(prefs_path)
    for pattern in ("prefs.js", "*.default*/prefs.js", "Profiles/*.default*/prefs.js"):
        for match in sorted(root.glob(pattern)):
            add(match)
    return candidates


def read_base_attachment_path(prefs_file):
    """Read ONLY `extensions.zotero.baseAttachmentPath` from a Zotero prefs.js file."""
    path = Path(prefs_file)
    if path.parent.is_symlink() or path.is_symlink() or not path.is_file():
        return None
    found = None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as stream:
            for line in stream:
                match = _BASE_ATTACHMENT_PREF.match(line)
                if not match:
                    continue
                raw = match.group(1).replace("\\'", "'")
                try:
                    value = json.loads('"' + raw + '"')
                except ValueError:
                    continue
                found = value.strip() if isinstance(value, str) and value.strip() else None
    except OSError:
        return None
    return found


def discover_linked_base(profile_roots=None):
    roots = default_profile_roots() if profile_roots is None else profile_roots
    for root in roots:
        for prefs in _prefs_candidates(root):
            value = read_base_attachment_path(prefs)
            if value:
                return Path(value)
    return None


def _is_abs_linked_path(raw_path):
    if os.path.isabs(raw_path):
        return True
    if sys.platform == "win32":
        return PureWindowsPath(raw_path).is_absolute()
    return False


def _check_plain_linked_file(target, *, pdf_only=True):
    if target.is_symlink():
        return None, "linked-file-symlink"
    if not target.exists():
        return None, "linked-file-missing"
    if not target.is_file():
        return None, "linked-file-not-pdf" if pdf_only else "linked-file-not-file"
    if pdf_only and target.suffix.lower() != ".pdf":
        return None, "linked-file-not-pdf"
    return str(target), None


def from_linked(raw_path, linked_base, *, pdf_only=True):
    """Resolve a linked_file attachment's data.path without following symlinks."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None, "linked-file-missing"
    raw = raw_path.strip()
    if raw.startswith("attachments:"):
        if linked_base is None or not str(linked_base).strip():
            return None, "linked-base-unknown"
        rel = raw[len("attachments:"):]
        if not rel or rel.startswith(("/", "\\")):
            return None, "linked-file-invalid"
        parts = re.split(r"[/\\]", rel)
        if any(part in ("", ".", "..") or re.match(r"^[a-zA-Z]:", part) for part in parts):
            return None, "linked-file-invalid"
        base = Path(linked_base).expanduser()
        if base.is_symlink():
            return None, "linked-file-symlink"
        if not base.is_dir():
            return None, "linked-file-missing"
        current = base
        for part in parts[:-1]:
            current = current / part
            if current.is_symlink():
                return None, "linked-file-symlink"
            if not current.is_dir():
                return None, "linked-file-missing"
        return _check_plain_linked_file(current / parts[-1], pdf_only=pdf_only)
    if not _is_abs_linked_path(raw):
        return None, "linked-file-missing"
    return _check_plain_linked_file(Path(raw), pdf_only=pdf_only)


def from_storage(data_dir, key, name, *, pdf_only=True):
    """storage/<key>/: primary PDFs match single PDF or exact filename; attachments match exact filename."""
    folder = Path(data_dir) / "storage" / key
    if not folder.is_dir() or folder.is_symlink():
        return None, "storage-folder-missing"
    if not pdf_only:
        if not name or "/" in name or "\\" in name or name in (".", ".."):
            return None, "storage-file-missing"
        candidate = folder / name
        if candidate.is_symlink() or not candidate.is_file():
            return None, "storage-file-missing"
        return str(candidate), None
    pdfs = [p for p in folder.iterdir()
            if p.is_file() and not p.is_symlink() and p.suffix.lower() == ".pdf"]
    if len(pdfs) == 1:
        return str(pdfs[0]), None
    if not pdfs:
        return None, "storage-no-pdf"
    named = [p for p in pdfs if p.name == name]
    return (str(named[0]), None) if len(named) == 1 else (None, "storage-ambiguous")


class Finder:
    """6.4.9 "文件": the API's file first, then linked data.path or storage/; never a guess."""

    def __init__(self, zotero, library, data_dir, *, linked_base=None, attachments=None):
        self.zotero, self.library, self.data_dir = zotero, library, data_dir
        self._linked_base = linked_base
        self._linked_base_checked = linked_base is not None
        self.attachments = dict(attachments) if attachments else {}
        self.temporary = tempfile.mkdtemp(prefix="sciretriever-zotero-")
        os.chmod(self.temporary, 0o700)
        self.reasons = counters.Counter()
        self._lock = threading.Lock()

    def linked_base(self):
        with self._lock:
            if not self._linked_base_checked:
                self._linked_base = discover_linked_base()
                self._linked_base_checked = True
            return self._linked_base

    def attachment_data(self, key):
        with self._lock:
            if key in self.attachments:
                return self.attachments[key]
            zotero = self.zotero
        if zotero is None:
            return None
        try:
            obj = zotero.item(self.library, key)
        except ZoteroUnavailable:
            with self._lock:
                self.zotero = None
            return None
        data = _data(obj) if obj is not None else None
        with self._lock:
            self.attachments[key] = data
        return data

    def __call__(self, item):
        use = item.get("use") or "primary-pdf"
        path, reason = self.find(item.get("external_id", ""), item.get("file_name", ""), use=use)
        size = item.get("size_bytes")
        if path and size is not None and os.path.getsize(path) != size:
            path, reason = None, "size-mismatch"
        if reason:
            with self._lock:
                self.reasons[reason] += 1
        return path, reason

    def find(self, key, name, *, use="primary-pdf"):
        if not KEY.fullmatch(key or ""):
            return None, "file-reference-not-zotero"
        pdf_only = use != "attachment"
        with self._lock:
            zotero = self.zotero
        if zotero is not None:
            try:
                path = zotero.file(self.library, key, self.temporary, pdf_only=pdf_only)
                if path:
                    return path, None
            except ZoteroUnavailable:
                with self._lock:
                    self.zotero = None
        data = self.attachment_data(key)
        if data and data.get("linkMode") == "linked_file":
            return from_linked(data.get("path"), self.linked_base(), pdf_only=pdf_only)
        return from_storage(self.data_dir, key, name, pdf_only=pdf_only)

    def close(self):
        shutil.rmtree(self.temporary, ignore_errors=True)


def default_data_dir():
    return Path.home() / "Zotero"


# --- Commands -----------------------------------------------------------------

def libraries(zotero, library, output):
    if library:
        collections = zotero.collections(library)
        names = {_key(c): _data(c).get("name") for c in collections}
        parent = {_key(c): _data(c).get("parentCollection") or None for c in collections}

        def path(key):
            parts, seen = [], set()
            while key and key in names and key not in seen:
                seen.add(key)
                parts.append(str(names[key]))
                key = parent[key]
            return " / ".join(reversed(parts))

        for key in sorted(names, key=path):
            print(f"{key}\t{path(key)}", file=output)
        return 0
    rows = [("user", "我的文库", zotero.total("/users/0/items/top"))]
    for group in zotero.groups():
        data = group.get("data") if isinstance(group.get("data"), dict) else {}
        key = "group:" + str(group.get("id"))
        rows.append((key, str(data.get("name") or key),
                     zotero.total("/groups/" + str(group.get("id")) + "/items/top")))
    for key, name, total in rows:
        print(f"{key}\t{name}\t{'?' if total is None else total} 条", file=output)
    return 0


def _post_file(client, batch, item, path):
    data = _data(item)
    name = _attachment_filename(data)
    prefix = "linked/" if data.get("linkMode") == "linked_file" else "storage/"
    with open(path, "rb") as stream:
        return client.post(
            "/api/v1/intake/batches/" + batch + "/file-items", stream, "application/pdf",
            os.fstat(stream.fileno()).st_size,
            {"X-Sciretriever-File-Name": urllib.parse.quote(name, safe=""),
             "X-Sciretriever-Relative-Path": urllib.parse.quote(
                 prefix + _key(item) + "/" + name, safe="")})


def import_library(client, zotero, config_dir, library, chosen, data_dir, output, *, linked_base=None):
    name = library_name(zotero, library)
    items, collections = zotero.items(library), zotero.collections(library)
    trash_unlisted = False
    if not any(_data(i).get("deleted") for i in items):
        try:
            trash_total = zotero.total(zotero.library_path(library) + "/items/trash")
            trash_unlisted = bool(trash_total and trash_total > 0)
        except ZoteroUnavailable:
            pass
    try:
        items, collections = select(items, collections, chosen)
    except ValueError:
        print("没有这个分类编号；请先用 libraries --library 列出分类。", file=output)
        return 2
    items, _ = mark_trashed_children(zotero, library, items)
    parts, skipped = segments(items, collections)
    chosen_keys = sorted(set(chosen or []))
    state = load_state(config_dir)
    batch, already_previewed = None, False
    uploaded_files = []
    has_local_tracking = True
    if state and state.get("library") == library and isinstance(state.get("batch_id"), str):
        try:
            current = client.call(
                "/api/v1/intake/batches/" + state["batch_id"] + "/status",
                {},
                retry_disconnect=True,
            )["batch"]
        except upload.RequestFailure as error:
            if error.code != "intake-batch-missing":
                raise
            current = None
        if current and current["state"] in ("collecting", "awaiting-confirmation", "running"):
            saved_collections = state.get("collections")
            if isinstance(saved_collections, list):
                saved_keys = sorted(
                    {c for c in saved_collections if isinstance(c, str)}
                )
                if saved_keys != chosen_keys:
                    print(
                        f"上次未结束的批次（{state['batch_id']}）所选分类与本次不同，不会续用旧批次；"
                        "请用原分类继续，或在网页上取消旧批次后再导入新分类。",
                        file=output,
                    )
                    return 1
            elif chosen_keys and (
                current["state"] == "running"
                or (current.get("recognition") or {}).get("state") in ("running", "done")
            ):
                print(
                    f"上次未结束的批次（{state['batch_id']}）未记录所选分类且已开始认篇或入库，不会续用旧批次；"
                    "请先完成旧批次或在网页上取消后再导入新分类。",
                    file=output,
                )
                return 1
            if current["state"] == "running":
                print("上次的批次正在入库，还有文件待交；请运行 files。", file=output)
                return 1
            batch = state["batch_id"]
            already_previewed = (current.get("recognition") or {}).get("state") in (
                "running",
                "done",
            )
            restored_uploads = _normalize_uploaded_files(state.get("uploaded_files"))
            if restored_uploads is None:
                has_local_tracking = False
                uploaded_files = []
            else:
                has_local_tracking = True
                uploaded_files = restored_uploads
    if batch is None:
        source = ({"system": "zotero", "library_id": "users/local", "identity": "local", "name": name}
                  if library == "user" else
                  {"system": "zotero", "library_id": "groups/" + library.split(":", 1)[1],
                   "identity": "global", "name": name})
        try:
            batch = client.call("/api/v1/intake/batches", {
                "format": "zotero-api", "source": source, "scope": "Zotero " + name,
                "import_user_tags": True})["batch"]["batch_id"]
        except upload.RequestFailure as error:
            if error.code == "intake-source-busy":
                print("这个库已有一个未结束的批次；请运行 files 续传，或先在网页上取消它后再运行。", file=output)
                return 1
            raise
    saved_linked_base = linked_base
    if saved_linked_base is None and state and state.get("batch_id") == batch and state.get("linked_base"):
        saved_linked_base = Path(state["linked_base"])
    save_state(
        config_dir,
        batch,
        library,
        data_dir,
        saved_linked_base,
        collections=chosen_keys,
        uploaded_files=uploaded_files if has_local_tracking else None,
    )
    base = "/api/v1/intake/batches/" + batch
    delivered, missing = 0, counters.Counter()
    if not already_previewed:
        for sequence, part in enumerate(parts):
            try:
                client.call(base + "/data", {"sequence": sequence, "data": part})
            except upload.RequestFailure as error:
                if error.code == "intake-data-conflict":
                    print("Zotero 里的数据与上次交的不同；请在网页上取消这个批次后重新运行。", file=output)
                    return 1
                raise
        # Standalone PDFs go in before the preview; match by content sha256 + item key so
        # same-name files with different content are never skipped.
        server_file_items = []
        cursor = None
        while True:
            page = client.call(
                base + "/items",
                {"cursor": cursor, "limit": 200},
                retry_disconnect=True,
            )
            server_file_items.extend(
                i for i in page["items"] if i.get("origin") == "file"
            )
            cursor = page.get("next_cursor")
            if not cursor:
                break
        server_names = counters.Counter(i.get("file_name") for i in server_file_items)
        server_sha256s = counters.Counter(
            i["sha256"].lower()
            for i in server_file_items
            if isinstance(i.get("sha256"), str) and i["sha256"]
        )
        server_rel_sha256s = counters.Counter(
            (i["relative_path"], i["sha256"].lower())
            for i in server_file_items
            if isinstance(i.get("relative_path"), str)
            and i["relative_path"]
            and isinstance(i.get("sha256"), str)
            and i["sha256"]
        )
        has_server_digests = bool(server_sha256s)
        local_uploaded = (
            {(r["key"], r["sha256"]) for r in uploaded_files}
            if has_local_tracking
            else set()
        )
        standalone = standalone_pdfs(items)
        planned_name_counts = counters.Counter(
            _attachment_filename(_data(item)) for item in standalone
        )
        attachments = {_key(i): _data(i) for i in items if _data(i).get("itemType") == "attachment"}
        finder = Finder(zotero, library, data_dir, linked_base=saved_linked_base, attachments=attachments)
        dirty_uploads = 0
        last_flush = time.monotonic()
        failed = False
        try:
            for item in standalone:
                item_key = _key(item)
                data = _data(item)
                name = _attachment_filename(data)
                prefix = "linked/" if data.get("linkMode") == "linked_file" else "storage/"
                rel_path = prefix + item_key + "/" + name
                path, reason = finder.find(item_key, name)
                if reason:
                    missing[reason] += 1
                    continue
                try:
                    digest = upload.sha256(path)
                except OSError:
                    missing["local-file-unreadable"] += 1
                    continue
                if server_rel_sha256s[(rel_path, digest)]:
                    server_rel_sha256s[(rel_path, digest)] -= 1
                    if server_sha256s[digest]:
                        server_sha256s[digest] -= 1
                    if server_names[name]:
                        server_names[name] -= 1
                    continue
                if has_local_tracking and (item_key, digest) in local_uploaded:
                    if has_server_digests:
                        if server_sha256s[digest]:
                            server_sha256s[digest] -= 1
                            if server_names[name]:
                                server_names[name] -= 1
                            continue
                    elif server_names[name]:
                        server_names[name] -= 1
                        continue
                elif has_server_digests and server_sha256s[digest]:
                    server_sha256s[digest] -= 1
                    if server_names[name]:
                        server_names[name] -= 1
                    continue
                elif (
                    not has_local_tracking
                    and not has_server_digests
                    and planned_name_counts[name] == 1
                    and server_names[name]
                ):
                    server_names[name] -= 1
                    continue
                try:
                    _post_file(client, batch, item, path)
                    delivered += 1
                except upload.ConnectionLost:
                    raise
                except upload.RequestFailure as error:
                    missing[error.code] += 1
                else:
                    uploaded_files.append(
                        {"key": item_key, "name": name, "sha256": digest}
                    )
                    local_uploaded.add((item_key, digest))
                    dirty_uploads += 1
                    now = time.monotonic()
                    if (
                        dirty_uploads >= STATE_FLUSH_INTERVAL_FILES
                        or (now - last_flush) >= STATE_FLUSH_INTERVAL_SECONDS
                    ):
                        save_state(
                            config_dir,
                            batch,
                            library,
                            data_dir,
                            saved_linked_base,
                            collections=chosen_keys,
                            uploaded_files=uploaded_files,
                        )
                        dirty_uploads = 0
                        last_flush = now
        except BaseException:
            failed = True
            raise
        finally:
            if dirty_uploads > 0:
                try:
                    save_state(
                        config_dir,
                        batch,
                        library,
                        data_dir,
                        saved_linked_base,
                        collections=chosen_keys,
                        uploaded_files=uploaded_files,
                    )
                except OSError:
                    if not failed:
                        raise
            finder.close()
    preview = client.call(base + "/preview", {})
    records = preview.get("summary", {}).get("records", {})
    if already_previewed:
        print(
            f"续用上次已开始认篇的批次（{batch}）；本次未重新提交数据与独立 PDF。",
            file=output,
        )
    else:
        print(
            f"已交给文献库：{len(items)} 个 Zotero 对象，{len(collections)} 个分类，{len(parts)} 段；"
            f"独立 PDF 交了 {delivered} 个。",
            file=output,
        )
    if skipped:
        print(f"有 {skipped} 个条目连同子条目超过一段的上限，没有交。", file=output)
    if missing:
        print("独立 PDF 没交成（按原因）：" + "，".join(f"{k} {v}" for k, v in sorted(missing.items())), file=output)
        if missing.get("linked-base-unknown"):
            print(LINKED_BASE_HINT, file=output)
    if trash_unlisted:
        print("说明：Zotero 的 /items 未返回回收站条目，回收站条目不会被导入；排除计数中回收站条目未列出。", file=output)
    print("预览（估计）：新增 {} 篇，已在库 {} 篇，未接纳 {} 条；认篇结束后会自动入库。".format(
        records.get("created", 0), records.get("matched", 0) + records.get("restored", 0),
        records.get("rejected", 0)), file=output)
    line = annotation_line(preview.get("summary"), True)
    if line:
        print(line, file=output)
    batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch, safe='')}"
    batch_state = (preview.get("batch") or {}).get("state")
    if batch_state == "running":
        print(f"已开始入库，进度与报告见：{batch_url}（添加文献 → 批次记录，批次 {batch}）。", file=output)
        print("接着运行上传待交文件：zotero_import.py files", file=output)
    else:
        print(f"认篇结束后服务端会自动入库，进度与报告见：{batch_url}（添加文献 → 批次记录，批次 {batch}）。",
              file=output)
        print("接着运行上传待交文件：zotero_import.py files", file=output)
    return 0


def files(
    client,
    zotero,
    config_dir,
    data_dir,
    output,
    *,
    linked_base=None,
    workers=upload.DEFAULT_WORKERS,
    sleep=time.sleep,
    clock=time.monotonic,
):
    state = load_state(config_dir)
    if not state or not isinstance(state.get("batch_id"), str) or not state.get("library"):
        print("没有找到上次的导入记录；请先运行 import。", file=output)
        return 2
    data_dir = data_dir or Path(state.get("data_dir") or default_data_dir())
    saved_linked_base = linked_base
    if saved_linked_base is None and state.get("linked_base"):
        saved_linked_base = Path(state["linked_base"])
    save_state(
        config_dir,
        state["batch_id"],
        state["library"],
        data_dir,
        saved_linked_base,
        collections=state.get("collections") if isinstance(state.get("collections"), list) else None,
        uploaded_files=_normalize_uploaded_files(state.get("uploaded_files")),
    )
    finder = Finder(zotero, state["library"], data_dir, linked_base=saved_linked_base)
    failures = {}
    try:
        result = upload.run(
            client,
            state["batch_id"],
            [],
            output=output,
            sleep=sleep,
            clock=clock,
            locate=finder,
            failures=failures,
            workers=workers,
            finish=True,
        )
    finally:
        finder.close()
    if any(reason == "linked-base-unknown" for _, reason in failures.values()):
        print(LINKED_BASE_HINT, file=output)
    # Annotations are imported by the library as each PDF settles.
    if result == 130:
        return result
    try:
        report = client.call(
            "/api/v1/intake/batches/" + state["batch_id"] + "/report",
            {"limit": 1},
            retry_disconnect=True,
        )
        line = annotation_line(report.get("summary"), False)
        if line:
            print(line, file=output)
    except upload.ConnectionLost:
        raise
    except upload.RequestFailure:
        pass
    return result


# --- Probe ----------------------------------------------------------------------

def _type(value):
    return {bool: "boolean", int: "number", float: "number", str: "string", list: "array",
            dict: "object", type(None): "null"}.get(type(value), "other")


def _shape(value):
    """An ID's form, never the ID: 数字，7 位 / 文字，8 个字符."""
    if isinstance(value, bool) or value is None:
        return _type(value)
    if isinstance(value, int):
        return "数字，" + str(len(str(abs(value)))) + " 位" if value else "数字 0"
    if isinstance(value, str):
        return ("数字文字，" if value.isdigit() else "文字，") + str(len(value)) + " 个字符"
    return _type(value)


def _fields(objects):
    found = {}
    for value in objects:
        if isinstance(value, dict):
            for key, field in value.items():
                found.setdefault(key, set()).add(_type(field))
    return {k: sorted(v) for k, v in sorted(found.items())}


def _check(name, assumption, result, evidence, *, blocking, detail):
    return {
        "check": name,
        "assumption": assumption,
        "result": result,
        "blocking": blocking,
        "detail": detail,
        "evidence": evidence,
    }


def _probe_file_endpoint(zotero, base, key):
    status, headers, response = zotero.request(base + "/items/" + key + "/file")
    if response is not None:
        response.close()
    location = headers.get("Location") if headers else None
    return {
        "status": status,
        "redirect": 300 <= status < 400,
        "location_scheme": urllib.parse.urlsplit(location).scheme if location else None,
        "content_type": headers.get("Content-Type") if headers and status == 200 else None,
    }


def probe_library(zotero, library):
    """Structure only: field names, types, counts and enumerations (plan 28 block 14)."""
    base = zotero.library_path(library)
    paths = {}
    for label, path, query in (
            ("items", base + "/items", {"include": "data,csljson", "limit": 1}),
            ("items-top", base + "/items/top", {"limit": 1}),
            ("collections", base + "/collections", {"limit": 1}),
            ("groups", "/users/0/groups", {"limit": 1}),
            ("trash", base + "/items/trash", {"limit": 1})):
        status, headers, response = zotero.request(path, query)
        if response is not None:
            response.close()
        paths[label] = {
            "status": status,
            "total_results": _shape(int(headers["Total-Results"]))
            if headers and (headers.get("Total-Results") or "").isdigit() else None,
            "last_modified_version": _shape(int(headers["Last-Modified-Version"]))
            if headers and (headers.get("Last-Modified-Version") or "").isdigit() else None,
        }
    items = zotero.items(library)
    collections = zotero.collections(library)
    data = [_data(i) for i in items]
    kinds = counters.Counter(str(d.get("itemType")) for d in data)
    attachments = [i for i in items if _data(i).get("itemType") == "attachment"]
    regular = [i for i in items if _data(i).get("itemType") not in ("attachment", "note", "annotation")]
    tag_types = counters.Counter(
        "absent" if "type" not in t else str(t.get("type"))
        for d in data for t in (d.get("tags") or []) if isinstance(t, dict))
    preferred = [((i.get("links") or {}).get("attachment") or {}) for i in items
                 if isinstance((i.get("links") or {}).get("attachment"), dict)]
    enclosures = [((i.get("links") or {}).get("enclosure") or {}) for i in attachments
                  if isinstance((i.get("links") or {}).get("enclosure"), dict)]
    parent = {_key(c): _data(c).get("parentCollection") or None for c in collections}

    def depth(key, seen=()):
        up = parent.get(key)
        return 1 if not up or up not in parent or key in seen else 1 + depth(up, (*seen, key))

    # Paging: two one-item pages must be different items.
    first, _ = zotero.json(base + "/items", {"start": 0, "limit": 1})
    second, _ = zotero.json(base + "/items", {"start": 1, "limit": 1})
    paging = (isinstance(first, list) and isinstance(second, list) and len(first) == 1 and len(second) == 1
              and _key(first[0]) != _key(second[0]))
    # File endpoint: one stored PDF and one linked PDF, redirects not followed, Location's scheme only.
    stored = [i for i in attachments if _data(i).get("linkMode") in ("imported_file", "imported_url")
              and str(_data(i).get("contentType", "")).lower() == "application/pdf"]
    linked = [i for i in attachments if _data(i).get("linkMode") == "linked_file"]
    linked_pdfs = [i for i in linked if str(_data(i).get("contentType", "")).lower() == "application/pdf"]
    linked_relative = sum(1 for i in linked_pdfs
                          if isinstance(_data(i).get("path"), str) and _data(i)["path"].startswith("attachments:"))
    file_form = _probe_file_endpoint(zotero, base, _key(stored[0])) if stored else None
    linked_file_form = _probe_file_endpoint(zotero, base, _key(linked_pdfs[0])) if linked_pdfs else None
    trashed_in_items = sum(1 for d in data if d.get("deleted"))
    trash = []
    if paths["trash"]["status"] == 200:
        trash, _ = zotero.json(base + "/items/trash", {"limit": 25})
    item_keys = {_key(i) for i in items if _key(i)}
    unmarked_item_keys = {_key(i) for i in items if _key(i) and not _data(i).get("deleted")}
    trash_keys = {_key(t) for t in trash if _key(t)}
    trash_sample_in_items = len(trash_keys & item_keys)
    trash_sample_unmarked_in_items = len(trash_keys & unmarked_item_keys)
    trash_result = (
        "unknown" if not trash and not trashed_in_items else
        "confirmed" if trashed_in_items and trash_sample_unmarked_in_items == 0
        and all(_data(t).get("deleted") for t in trash) else
        "differs"
    )
    trash_blocking = trash_result == "differs" and trash_sample_unmarked_in_items > 0
    if trash_blocking:
        trash_detail = "/items 返回了未带 data.deleted 标记的回收站条目，继续导入会误导入回收站内容，没有退路。"
    elif trash_result == "differs":
        trash_detail = "/items 不返回回收站条目，因此回收站条目不会被导入；排除计数中回收站条目未列出。"
    elif trash_result == "confirmed":
        trash_detail = "回收站条目带有 data.deleted，服务端会自动排除并计入 trashed-item。"
    else:
        trash_detail = "当前未见回收站条目；若后续 /items 不返回它们，也不会被误导入（排除计数中回收站条目未列出）。"
    trash_evidence = {
        "trash_status": paths["trash"]["status"],
        "trash_sample": len(trash),
        "trash_sample_with_deleted": sum(1 for t in trash if _data(t).get("deleted")),
        "items_with_deleted": trashed_in_items,
        "trash_sample_in_items": trash_sample_in_items,
        "trash_sample_unmarked_in_items": trash_sample_unmarked_in_items,
    }
    if trash_result == "differs" and not trash_blocking:
        trash_evidence["trashed_items_excluded_count"] = "回收站条目未列出"
    iso = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
    dates = [d.get("dateAdded") for d in data if "dateAdded" in d]
    checks = [
        _check("items-shape", "条目有 key、data（对象）与 links（对象），与网络 API 相同",
               "unknown" if not items else "confirmed" if all(
                   isinstance(i.get("key"), str) and isinstance(i.get("data"), dict)
                   and isinstance(i.get("links"), dict) for i in items) else "differs",
               {"items": len(items)},
               blocking=True,
               detail="条目缺少 key、data 或 links 结构时服务端无法解析，没有退路。"),
        _check("csljson", "include=data,csljson 给出 csljson（对象）",
               "unknown" if not regular else "confirmed" if all(
                   isinstance(i.get("csljson"), dict) for i in regular) else "differs",
               {"regular_items": len(regular),
                "with_csljson": sum(1 for i in regular if isinstance(i.get("csljson"), dict))},
               blocking=False,
               detail="缺少 csljson 时服务端自动改用 Zotero 原始字段映射书目，不影响导入。"),
        _check("attachment-link", "父条目的 links.attachment.href 以 /items/<8 位编号> 结尾",
               "unknown" if not preferred else "confirmed" if all(
                   re.search(r"/items/[A-Z0-9]{8}$", str(p.get("href", ""))) for p in preferred) else "differs",
               {"with_links_attachment": len(preferred),
                "href_schemes": sorted(counters.Counter(
                    urllib.parse.urlsplit(str(p.get("href", ""))).scheme for p in preferred))},
               blocking=False,
               detail="links.attachment.href 不符合预期时，服务端自动退回按最早 dateAdded 与附件编号升序选首选 PDF。"),
        _check("attachment-size", "links.attachment.attachmentSize 或附件的 links.enclosure.length 给出大小",
               "unknown" if not preferred and not enclosures else "confirmed" if all(
                   isinstance(p.get("attachmentSize"), int) for p in preferred) and all(
                   isinstance(e.get("length"), int) for e in enclosures) else "differs",
               {"links_attachment_with_size": sum(1 for p in preferred if isinstance(p.get("attachmentSize"), int)),
                "links_attachment": len(preferred),
                "enclosure_with_length": sum(1 for e in enclosures if isinstance(e.get("length"), int)),
                "enclosures": len(enclosures)},
               blocking=False,
               detail="缺少附件大小时 size_bytes 留空，脚本按附件编号与文件名照常找文件并跳过大小比对。"),
        _check("trash-marker", "回收站里的条目带 data.deleted，且 /items 会带上它们",
               trash_result, trash_evidence,
               blocking=trash_blocking, detail=trash_detail),
        _check("date-added-iso", "dateAdded 是 ISO 8601（YYYY-MM-DDThh:mm:ssZ）",
               "unknown" if not dates else "confirmed" if all(
                   isinstance(d, str) and iso.fullmatch(d) for d in dates) else "differs",
               {"with_date_added": len(dates)},
               blocking=False,
               detail="dateAdded 不是标准 ISO 8601 时仅影响无 links.attachment 的多 PDF 排序，仍按字符串序与附件编号选首选 PDF。"),
        _check("local-paths", "本地接口路径 /api/users/0/items、/collections、/groups 与 /api/groups/<编号>/…",
               "confirmed" if all(paths[k]["status"] == 200 for k in ("items", "collections", "groups"))
               else "differs", {k: v["status"] for k, v in paths.items()},
               blocking=True,
               detail="/items、/collections 或 /groups 任一路径不可用时无法读取文库，没有退路。"),
        _check("paging", "start/limit 分页，响应带 Total-Results",
               "unknown" if len(items) < 2 else "confirmed" if paging and paths["items"]["total_results"]
               else "differs", {"distinct_pages": paging},
               blocking=True,
               detail="start/limit 分页或 Total-Results 异常会导致分页死循环、漏条目或重复条目，没有退路。"),
        _check("version", "响应带 Last-Modified-Version",
               "confirmed" if paths["items"]["last_modified_version"] else "differs",
               {"shape": paths["items"]["last_modified_version"]},
               blocking=False,
               detail="导入流程不依赖 Last-Modified-Version 响应头，缺失不影响导入。"),
        _check("file-endpoint", "/items/<编号>/file 跳转到 file:// 地址，或直接给出文件",
               "unknown" if file_form is None else "confirmed" if (
                   (file_form["redirect"] and file_form["location_scheme"] == "file")
                   or file_form["status"] == 200) else "differs", file_form,
               blocking=False,
               detail="/items/<编号>/file 不可用时，脚本自动退回从数据文件夹的 storage/<附件编号>/ 找存储 PDF。"),
        _check("linked-file-endpoint", "链接 PDF 的 /items/<编号>/file 能否直接给出文件（否则按 data.path 找）",
               "unknown" if linked_file_form is None else "confirmed" if (
                   (linked_file_form["redirect"] and linked_file_form["location_scheme"] == "file")
                   or linked_file_form["status"] == 200) else "differs", linked_file_form,
               blocking=False,
               detail="链接 PDF 的 /items/<编号>/file 不可用时，脚本自动退回按 data.path（绝对路径或 --linked-base / prefs.js 还原的相对路径）找文件。"),
    ]
    blocking_differs = sum(1 for c in checks if c["result"] == "differs" and c["blocking"])
    return {
        "probe": "zotero-local-api",
        "library": "user" if library == "user" else "group",
        "blocking_differs": blocking_differs,
        "requests": paths,
        "items": {
            "count": len(items),
            "item_types": dict(sorted(kinds.items())),
            "fields": _fields(items),
            "data_fields": _fields(data),
            "links_fields": _fields(i.get("links") for i in items),
            "meta_fields": _fields(i.get("meta") for i in items),
            "csljson_fields": _fields(i.get("csljson") for i in items),
            "library_fields": _fields(i.get("library") for i in items),
            "library_types": dict(counters.Counter(
                str((i.get("library") or {}).get("type")) for i in items if isinstance(i.get("library"), dict))),
            "library_id_forms": sorted({_shape((i.get("library") or {}).get("id"))
                                        for i in items if isinstance(i.get("library"), dict)}),
            "version_forms": sorted({_shape(d.get("version")) for d in data}),
            "with_parent": sum(1 for d in data if d.get("parentItem")),
        },
        "attachments": {
            "count": len(attachments),
            "link_modes": dict(sorted(counters.Counter(str(_data(a).get("linkMode")) for a in attachments).items())),
            "content_types": dict(sorted(counters.Counter(
                str(_data(a).get("contentType")) for a in attachments).items())),
            "standalone": sum(1 for a in attachments if not _data(a).get("parentItem")),
            "with_md5": sum(1 for a in attachments if _data(a).get("md5")),
            "linked_files": len(linked),
            "linked_pdfs": len(linked_pdfs),
            "linked_pdfs_relative": linked_relative,
            "links_attachment_fields": _fields(preferred),
            "enclosure_fields": _fields(enclosures),
        },
        "annotations": {
            "count": kinds.get("annotation", 0),
            "types": dict(sorted(counters.Counter(
                str(d.get("annotationType")) for d in data if d.get("itemType") == "annotation").items())),
            "position_fields": _fields(
                json.loads(d["annotationPosition"]) if isinstance(d.get("annotationPosition"), str)
                and d["annotationPosition"].startswith("{") else d.get("annotationPosition")
                for d in data if d.get("itemType") == "annotation"),
        },
        "tags": {"by_type": dict(sorted(tag_types.items()))},
        "collections": {"count": len(collections), "max_depth": max((depth(k) for k in parent), default=0),
                        "fields": _fields(collections), "data_fields": _fields(_data(c) for c in collections)},
        "file_endpoint": file_form,
        "linked_file_endpoint": linked_file_form,
        "checks": checks,
    }


def main(argv=None, output=sys.stdout):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--config-dir", type=Path, help="含 address 与 connection.json 的连接配置目录")
    parser.add_argument("--zotero", default=DEFAULT_ZOTERO, help="Zotero 地址，默认 " + DEFAULT_ZOTERO)
    commands = parser.add_subparsers(dest="command", required=True)
    probe = commands.add_parser("probe", help="只读探测本地接口的结构，不输出内容")
    probe.add_argument("--library", type=library_argument, default="user")
    listing = commands.add_parser("libraries", help="列出库；带 --library 时列出它的分类")
    listing.add_argument("--library", type=library_argument)
    importing = commands.add_parser("import", help="交数据与独立 PDF，触发认篇并自动入库")
    importing.add_argument("--library", type=library_argument, required=True)
    importing.add_argument("--collection", action="append", default=[])
    importing.add_argument("--data-dir", type=Path)
    importing.add_argument("--linked-base", type=Path, help="Zotero 链接附件根目录")
    uploading = commands.add_parser("files", help="上传待交的 PDF")
    uploading.add_argument("--data-dir", type=Path)
    uploading.add_argument("--linked-base", type=Path, help="Zotero 链接附件根目录")
    uploading.add_argument(
        "--workers",
        type=int,
        default=upload.DEFAULT_WORKERS,
        help=f"并发上传数（1–{upload.MAX_WORKERS}，默认 {upload.DEFAULT_WORKERS}）",
    )
    args = parser.parse_args(argv)
    config_dir = args.config_dir if args.config_dir is not None else upload.connection.default_config_dir()
    try:
        zotero = ZoteroLocal(args.zotero)
    except ZoteroUnavailable:
        print("Zotero 地址无效。", file=output)
        return 2
    try:
        if args.command in ("probe", "libraries", "import"):
            zotero.check()
    except ZoteroUnavailable as error:
        print(f"连不上 Zotero 的本地接口（{args.zotero}，{error.code}）。" + ENABLE_HINT, file=output)
        return 3
    try:
        if args.command == "probe":
            json.dump(probe_library(zotero, args.library), output, ensure_ascii=False, indent=1)
            print(file=output)
            return 0
        if args.command == "libraries":
            return libraries(zotero, args.library, output)
        try:
            client = upload.Client(config_dir)
        except upload.RequestFailure as error:
            print(error.hint or ("连接文件不可用（" + error.code + "）；请按安装说明（<地址>/agent/install.md）第二部分第 1 步配置连接。"), file=output)
            return 2
        if args.command == "import":
            return import_library(client, zotero, config_dir, args.library, args.collection,
                                  args.data_dir or default_data_dir(), output,
                                  linked_base=args.linked_base)
        try:
            zotero.check()
        except ZoteroUnavailable:
            print("Zotero 本地接口不可用，只在数据文件夹里找文件。", file=output)
            zotero = None
        return files(
            client,
            zotero,
            config_dir,
            args.data_dir,
            output,
            linked_base=args.linked_base,
            workers=args.workers,
        )
    except ZoteroUnavailable as error:
        if error.code == "zotero-total-mismatch":
            print("读取 Zotero 失败（zotero-total-mismatch）：分页取回的条目数与 Total-Results 不一致，请确认导入期间未增删 Zotero 条目后重试。",
                  file=output)
        else:
            print(f"读取 Zotero 失败（{error.code}）。" + (ENABLE_HINT if error.code == "zotero-unreachable" else ""),
                  file=output)
        return 3
    except upload.ConnectionLost as error:
        print(error.hint or ("密钥失效（" + error.code + "）；请按安装说明检查密钥文件。"), file=output)
        return 2
    except upload.RequestFailure as error:
        print("批次请求失败：" + error.code + "。重新运行会从服务端的当前状态继续。", file=output)
        return 2
    except KeyboardInterrupt:
        print("已中断；重新运行会从服务端的当前状态继续。", file=output)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
