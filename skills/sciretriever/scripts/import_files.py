#!/usr/bin/env python3
"""Import PDFs and/or bibliography export files through intake batches (03 6.4.16, 6.4.19).

Usage:
  import_files.py [--config-dir DIR] [--wait SECONDS] [--folder NAME_OR_ID ...] PATH [PATH ...]

Works on Windows, macOS, and Linux using only the Python standard library.
Collects PDFs and bibliography export files (BibTeX, BibLaTeX, RIS, CSL JSON,
EndNote Tagged, EndNote XML, NoteExpress) under the given files and folders
without following symbolic links, and sorts them into batches per 6.4.19:
- One file batch for remaining PDFs (with path_folders=true when any comes from a folder);
- One batch per used export file (<= 7 MiB), with a uniquely paired export carrying
  the PDFs it mentions for server-side pairing (6.4.3).
Starts preview, waits for recognition and admission, searches the given paths once more
for any remaining pending files (via upload_files.py without guessing), calls /finish,
and prints per-batch summaries plus skipped/unused file notes.

Connection files are those of upload_files.py (default ~/.config/sciretriever).
No token is accepted on the command line or printed, and no full local path is
printed. Only the batch IDs and the given paths are stored locally
(import-files.json in the config directory); re-running with the same paths
resumes unfinished batches (legacy single-batch state files are also supported).
"""
import argparse
import collections as counters
import importlib.util
import io
import json
import os
import re
import sys
import time
import unicodedata
import urllib.parse
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location(
    "sciretriever_upload_files", Path(__file__).resolve().with_name("upload_files.py")
)
upload = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(upload)

STATE_FILE = "import-files.json"
#: A batch holds at most this many items (INTAKE_LIMITS.records).
MAX_FILES = 50_000
#: Maximum target folders on batch create (INTAKE_LIMITS.folder_ids).
MAX_FOLDERS = 100
#: Export file byte ceiling, matching Web "添加文献 -> 文件" (IMPORT_FILE_LIMIT).
IMPORT_FILE_LIMIT = 7 * 1024 * 1024
DEFAULT_WAIT = 600

#: Maximum skipped file names listed individually in summary (6.4.16).
MAX_SKIPPED_LISTED = 20
MULTIPLE_MENTIONING_NOTE = (
    "几个导出文件都写到了本次的文件，均未配对；要按导出文件配对，请分别放入"
)
_MENTION_BEFORE_DELIMS = frozenset("/\\:{")
_MENTION_AFTER_DELIMS = frozenset(":;}\"'<,)>]")

SUPPORTED_FORMATS_TEXT = (
    "PDF；BibTeX（.bib/.bibtex）、BibLaTeX（.bib/.biblatex）、RIS（.ris/.txt）、"
    "CSL JSON（.json）、EndNote（.enw/.xml/.txt）、NoteExpress（.net/.txt）"
)

_NAMED_EXTENSIONS = {
    "bibtex": "bibtex",
    "biblatex": "biblatex",
    "ris": "ris",
    "enw": "endnote-tagged",
    "net": "noteexpress",
}
_BIBLATEX_HINT_RE = re.compile(
    r"@(?:online|mvbook|thesis|report)\s*[{(]|\b(?:date|journaltitle|location)\s*=",
    re.IGNORECASE,
)
_BIBTEX_ENTRY_RE = re.compile(r"^@[A-Za-z]+\s*[{(]")
_CSL_FIELD_RE = re.compile(
    r'"(?:type|title|author|editor|issued|container-title|DOI|ISBN|ISSN|URL|page|volume|issue|publisher)"\s*:'
)
_XML_ROOT_RE = re.compile(r"^<xml[\s>]")
_XML_RECORDS_RE = re.compile(r"^\s*<records[\s>]")
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")


class TooMany(Exception):
    pass


class InputProblem(Exception):
    pass


def _has_control_or_format(value: str) -> bool:
    return any(unicodedata.category(ch) in ("Cc", "Cf") for ch in value)


def accepted_name(name: str) -> bool:
    """Matches server parseIntakeFileName: 1-255 UTF-8 bytes, no separators or control chars."""
    if not name or "/" in name or "\\" in name or _has_control_or_format(name):
        return False
    encoded = len(name.encode("utf-8"))
    return 1 <= encoded <= 255


def valid_relative_path(relative: str | None, file_name: str) -> str | None:
    """Matches server parseIntakeRelativePath; returns None when not sendable."""
    if not relative:
        return None
    if (
        len(relative.encode("utf-8")) > 1024
        or "\\" in relative
        or _has_control_or_format(relative)
        or _DRIVE_PREFIX_RE.match(relative)
    ):
        return None
    parts = relative.split("/")
    if any(not part or part in (".", "..") for part in parts) or parts[-1] != file_name:
        return None
    return relative


def _first_line(text: str) -> str:
    source = text.lstrip("\ufeff")
    for raw in source.splitlines():
        line = raw.rstrip("\r")
        if line.strip():
            return line
    return ""


def _looks_like_endnote_xml(text: str) -> bool:
    head = text[:65536].lstrip("\ufeff")
    index = 0
    length = len(head)
    while True:
        while index < length and head[index].isspace():
            index += 1
        if head.startswith("<?", index):
            end = head.find("?>", index + 2)
            if end < 0:
                return False
            index = end + 2
        elif head.startswith("<!--", index):
            end = head.find("-->", index + 4)
            if end < 0:
                return False
            index = end + 3
        else:
            break
    if not _XML_ROOT_RE.match(head[index : index + 5]):
        return False
    close = head.find(">", index)
    return close > 0 and bool(_XML_RECORDS_RE.match(head[close + 1 :]))


def _bibtex_flavour(text: str) -> str:
    return "biblatex" if _BIBLATEX_HINT_RE.search(text[:65536]) else "bibtex"


def _looks_like_bibtex(text: str) -> bool:
    source = text[:65536].lstrip("\ufeff")
    for raw in source.splitlines():
        line = raw.strip()
        if not line or (line.startswith("%") and not line.startswith("%0 ")):
            continue
        return bool(_BIBTEX_ENTRY_RE.match(line))
    return False


def _looks_like_csl_json(text: str) -> bool:
    head = text[:65536].lstrip("\ufeff").lstrip()
    return head.startswith(("[", "{")) and bool(_CSL_FIELD_RE.search(head))


def bibliography_format_of_content(text: str) -> str | None:
    """Matches packages/contracts/src/bibliography-formats.ts bibliographyFormatOfContent."""
    line = _first_line(text)
    if line.startswith("%0 "):
        return "endnote-tagged"
    if line.startswith("{Reference Type}:"):
        return "noteexpress"
    if line.lstrip().startswith("<") and _looks_like_endnote_xml(text):
        return "endnote-xml"
    if line.startswith("TY  -"):
        return "ris"
    if _looks_like_bibtex(text):
        return _bibtex_flavour(text)
    if _looks_like_csl_json(text):
        return "csl-json"
    return None


def detect_bibliography_format(file_name: str | None, text: str) -> str | None:
    """Matches packages/contracts/src/bibliography-formats.ts detectBibliographyFormat (6.4.14)."""
    match = re.search(r"\.([A-Za-z0-9]+)$", file_name or "")
    extension = match.group(1).lower() if match else None
    if extension == "bib":
        return _bibtex_flavour(text)
    if extension == "json":
        return "csl-json" if _looks_like_csl_json(text) else None
    if extension and extension in _NAMED_EXTENSIONS:
        return _NAMED_EXTENSIONS[extension]
    return bibliography_format_of_content(text)


def decode_bibliography_bytes(raw: bytes) -> tuple[str, str]:
    """Matches packages/contracts/src/bibliography-formats.ts decodeBibliographyBytes (6.4.14).

    UTF-16 BOM when present; otherwise strict UTF-8 (BOM stripped), falling back
    to strict GB18030. Raises UnicodeDecodeError when none applies.
    """
    if raw.startswith(b"\xff\xfe"):
        return raw[2:].decode("utf-16-le"), "utf-16le"
    if raw.startswith(b"\xfe\xff"):
        return raw[2:].decode("utf-16-be"), "utf-16be"
    try:
        return raw.decode("utf-8-sig"), "utf-8"
    except UnicodeDecodeError:
        return raw.decode("gb18030"), "gb18030"


def bibliography_encoding_accepted(fmt: str, encoding: str) -> bool:
    """CSL JSON accepts UTF-8 (or UTF-16 BOM) only; text formats also accept GB18030."""
    return encoding != "gb18030" or fmt != "csl-json"


def _read_head(path: str, limit: int) -> bytes:
    with open(path, "rb") as stream:
        return stream.read(limit)


def _decode_opening_lenient(raw: bytes) -> str:
    for trim in range(4):
        sample = raw[: len(raw) - trim] if trim else raw
        try:
            text, _ = decode_bibliography_bytes(sample)
            return text
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace").lstrip("\ufeff")


def _folder_relative(root: Path, full: Path, name: str) -> str | None:
    rel = full.relative_to(root).as_posix()
    root_name = root.name
    if root_name:
        prefixed = f"{root_name}/{rel}"
        checked = valid_relative_path(prefixed, name)
        if checked is not None:
            return checked
    return valid_relative_path(rel, name)


def export_mentions_file(export_text: str, file_name: str) -> bool:
    """Whether export_text mentions file_name as the final path segment (03 6.4.19).

    Case-insensitive; immediately preceded by '/', '\\', ':', '{', whitespace, or
    start of line, and ending at a path-segment boundary (end of text, whitespace,
    or a field/path terminator rather than another path segment or filename char).
    """
    if not file_name or not export_text:
        return False
    needle = file_name.casefold()
    haystack = export_text.casefold()
    if needle not in haystack:
        return False
    length = len(haystack)
    needle_len = len(needle)
    start = 0
    while True:
        idx = haystack.find(needle, start)
        if idx < 0:
            return False
        before_ok = (
            idx == 0
            or haystack[idx - 1] in _MENTION_BEFORE_DELIMS
            or haystack[idx - 1].isspace()
        )
        end = idx + needle_len
        after_ok = (
            end == length
            or haystack[end] in _MENTION_AFTER_DELIMS
            or haystack[end].isspace()
        )
        if before_ok and after_ok:
            return True
        start = idx + 1


def collect(paths):
    """Collect and classify files under paths without following symlinks.

    Returns (pdfs, exports, others):
    - pdfs: list of {"path": abs_str, "relative": str|None, "name": str,
                     "display": str, "from_folder": bool}
    - exports: list of {"path": abs_str, "relative": str|None, "name": str,
                        "display": str, "from_folder": bool, "format": str, "size": int}
    - others: list of {"path": abs_str, "display": str, "name": str, "from_folder": bool}
      (never prints full local path)
    """
    pdfs, exports, others = [], [], []
    seen = set()

    def classify(full: Path, relative: str | None, display: str, from_folder: bool) -> None:
        resolved = str(full.resolve())
        if resolved in seen:
            return
        seen.add(resolved)
        name = full.name
        ext = full.suffix[1:].lower() if full.suffix.startswith(".") else ""
        head5 = _read_head(resolved, 5)
        if ext == "pdf" or head5 == b"%PDF-":
            if accepted_name(name):
                pdfs.append(
                    {
                        "path": resolved,
                        "relative": relative,
                        "name": name,
                        "display": display,
                        "from_folder": from_folder,
                    }
                )
            else:
                others.append(
                    {
                        "path": resolved,
                        "display": display,
                        "name": name,
                        "from_folder": from_folder,
                    }
                )
            return
        opening = _read_head(resolved, 65536)
        fmt = detect_bibliography_format(name, _decode_opening_lenient(opening))
        if fmt is not None:
            exports.append(
                {
                    "path": resolved,
                    "relative": relative,
                    "name": name,
                    "display": display,
                    "from_folder": from_folder,
                    "format": fmt,
                    "size": os.path.getsize(resolved),
                }
            )
            return
        others.append(
            {
                "path": resolved,
                "display": display,
                "name": name,
                "from_folder": from_folder,
            }
        )

    for given in paths:
        root = Path(given).expanduser()
        if root.is_symlink():
            continue
        if root.is_file():
            if root.name.startswith("."):
                continue
            classify(root, None, root.name, False)
            continue
        if not root.is_dir():
            raise OSError("Not a file or folder")
        root = root.resolve()
        for directory, subdirs, names in os.walk(root, followlinks=False):
            subdirs[:] = sorted(
                n
                for n in subdirs
                if not n.startswith(".") and not (Path(directory) / n).is_symlink()
            )
            for name in sorted(names):
                if name.startswith("."):
                    continue
                full = Path(directory) / name
                if full.is_symlink() or not full.is_file():
                    continue
                relative = _folder_relative(root, full, name)
                display = full.relative_to(root).as_posix()
                classify(full, relative, display, True)
    return pdfs, exports, others


def index_paths(paths):
    """Build an upload_files.find-compatible index from both loose files and folders."""
    by_name, by_path, by_suffix = {}, {}, {}
    for given in paths:
        root = Path(given).expanduser()
        if root.is_symlink():
            continue
        if root.is_file():
            full = str(root.resolve())
            by_name.setdefault(root.name.casefold(), set()).add(full)
            continue
        if not root.is_dir():
            raise OSError("Not a file or folder")
        root = root.resolve()
        root_name = root.name.casefold() if root.name else ""
        for directory, subdirs, names in os.walk(root, followlinks=False):
            subdirs[:] = [
                n
                for n in subdirs
                if not n.startswith(".") and not (Path(directory) / n).is_symlink()
            ]
            for name in names:
                if name.startswith("."):
                    continue
                full_path = Path(directory) / name
                if full_path.is_symlink() or not full_path.is_file():
                    continue
                full = str(full_path.resolve())
                rel_parts = full_path.relative_to(root).as_posix().casefold().split("/")
                by_name.setdefault(name.casefold(), set()).add(full)
                part_lists = [rel_parts]
                if root_name:
                    part_lists.append([root_name, *rel_parts])
                for parts in part_lists:
                    by_path.setdefault("/".join(parts), set()).add(full)
                    for start in range(1, len(parts) - 1):
                        by_suffix.setdefault("/".join(parts[start:]), set()).add(full)
    return by_name, by_path, by_suffix


def _folder_full_paths(folder_items):
    by_id = {item["folder_id"]: item for item in folder_items if isinstance(item, dict) and "folder_id" in item}
    cache = {}

    def path_of(folder_id: str, seen=None) -> str:
        if folder_id in cache:
            return cache[folder_id]
        seen = seen or set()
        node = by_id.get(folder_id)
        if node is None:
            return ""
        name = str(node.get("name") or "")
        parent_id = node.get("parent_id")
        if parent_id and parent_id in by_id and parent_id not in seen:
            parent_path = path_of(parent_id, seen | {folder_id})
            full = f"{parent_path}/{name}" if parent_path else name
        else:
            full = name
        cache[folder_id] = full
        return full

    return {fid: path_of(fid) for fid in by_id}


def resolve_folders(client, specs):
    """Resolve --folder arguments (ID or name) against /api/v1/intake/folders.

    Never creates folders. Raises InputProblem when any folder is missing or
    ambiguous (duplicate name).
    """
    if not specs:
        return []
    if len(specs) > MAX_FOLDERS:
        raise InputProblem(f"目标文件夹超过上限（最多 {MAX_FOLDERS} 个）。未建批次。")
    folder_items = client.call(
        "/api/v1/intake/folders",
        {},
        retry_disconnect=True,
    ).get("items") or []
    by_id = {}
    by_name = {}
    full_paths = _folder_full_paths(folder_items)
    by_path = {}
    for item in folder_items:
        fid = item.get("folder_id")
        name = item.get("name")
        if not isinstance(fid, str) or not isinstance(name, str):
            continue
        by_id[fid] = item
        by_name.setdefault(name, []).append(item)
        fpath = full_paths.get(fid, name)
        by_path.setdefault(fpath, []).append(item)

    resolved = []
    seen = set()
    for raw in specs:
        spec = raw.strip()
        if not spec:
            raise InputProblem("文件夹名称或编号不能为空。未建批次。")
        if spec in by_id:
            fid = spec
        else:
            matches = by_name.get(spec, [])
            if len(matches) == 1:
                fid = matches[0]["folder_id"]
            elif len(matches) > 1:
                choices = "；".join(
                    f"{full_paths.get(m['folder_id'], m['name'])}（{m['folder_id']}）"
                    for m in matches
                )
                raise InputProblem(
                    f"文件夹名称重名：{spec}。匹配到 {len(matches)} 个文件夹：{choices}。"
                    "请改用文件夹编号或完整路径指定。未建批次。"
                )
            elif "/" in spec:
                trimmed = spec.strip("/")
                path_matches = by_path.get(trimmed, [])
                if len(path_matches) == 1:
                    fid = path_matches[0]["folder_id"]
                elif len(path_matches) > 1:
                    choices = "；".join(
                        f"{full_paths.get(m['folder_id'], m['name'])}（{m['folder_id']}）"
                        for m in path_matches
                    )
                    raise InputProblem(
                        f"文件夹路径重名：{spec}。匹配到：{choices}。请改用文件夹编号指定。未建批次。"
                    )
                else:
                    raise InputProblem(
                        f"找不到指定的文件夹：{spec}（不会自动新建文件夹）。未建批次。"
                    )
            else:
                raise InputProblem(
                    f"找不到指定的文件夹：{spec}（不会自动新建文件夹）。未建批次。"
                )
        if fid not in seen:
            seen.add(fid)
            resolved.append(fid)
    if len(resolved) > MAX_FOLDERS:
        raise InputProblem(f"目标文件夹超过上限（最多 {MAX_FOLDERS} 个）。未建批次。")
    return resolved


def load_state(directory):
    path = Path(directory) / STATE_FILE
    try:
        if path.is_symlink():
            return None
        value = json.loads(path.read_text(encoding="utf-8"))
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
            and isinstance(item.get("source_key"), str)
            and isinstance(item.get("name"), str)
            and isinstance(item.get("sha256"), str)
            and item["sha256"]
        ):
            out.append(
                {
                    "source_key": item["source_key"],
                    "name": item["name"],
                    "sha256": item["sha256"].lower(),
                }
            )
    return out


STATE_FLUSH_INTERVAL_FILES = 50
STATE_FLUSH_INTERVAL_SECONDS = 5.0


def _atomic_write_json(path, payload, *, ensure_ascii=True):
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
            json.dump(payload, stream, ensure_ascii=ensure_ascii)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def save_state(directory, batches, paths, folder_ids=None):
    """Persist batch IDs, target folders, and uploaded file digests for resume."""
    path = Path(directory) / STATE_FILE
    entries = []
    for item in batches:
        if not isinstance(item.get("batch_id"), str):
            continue
        record = {"key": item["key"], "batch_id": item["batch_id"]}
        uploaded = item.get("uploaded_files")
        if isinstance(uploaded, list):
            record["uploaded_files"] = uploaded
        entries.append(record)
    payload = {
        "batches": entries,
        "paths": paths,
        "folder_ids": list(folder_ids or []),
    }
    _atomic_write_json(path, payload, ensure_ascii=False)


def clear_state(directory, expected_ids=None):
    path = Path(directory) / STATE_FILE
    try:
        if path.is_symlink():
            return
        if expected_ids is not None:
            current = load_state(directory)
            if not current:
                return
            current_ids = set()
            if isinstance(current.get("batch_id"), str):
                current_ids.add(current["batch_id"])
            if isinstance(current.get("batches"), list):
                for entry in current["batches"]:
                    if isinstance(entry, dict) and isinstance(entry.get("batch_id"), str):
                        current_ids.add(entry["batch_id"])
            if not (current_ids & set(expected_ids)):
                return
        path.unlink()
    except OSError:
        pass


def fetch_items(client, batch):
    out, cursor = [], None
    while True:
        page = client.call(
            "/api/v1/intake/batches/" + batch + "/items",
            {"cursor": cursor, "limit": 200},
            retry_disconnect=True,
        )
        out.extend(page.get("items") or [])
        cursor = page.get("next_cursor")
        if not cursor:
            return out


def fetch_report(client, batch):
    """Read paginated /report; returns (last_page_batch, summary, all_items)."""
    all_items, cursor = [], None
    last_batch, last_summary = None, None
    while True:
        page = client.call(
            "/api/v1/intake/batches/" + batch + "/report",
            {"cursor": cursor, "limit": 200},
            retry_disconnect=True,
        )
        last_batch = page.get("batch") or last_batch
        last_summary = page.get("summary") or last_summary
        all_items.extend(page.get("items") or [])
        cursor = page.get("next_cursor")
        if not cursor:
            return last_batch or {}, last_summary or {}, all_items


def fetch_files(client, batch, *, pending=False):
    out, cursor = [], None
    while True:
        page = client.call(
            "/api/v1/intake/batches/" + batch + "/files",
            {"cursor": cursor, "limit": 200, "pending": pending},
            retry_disconnect=True,
        )
        out.extend(page.get("items") or [])
        cursor = page.get("next_cursor")
        if not cursor:
            return out


def _post_data_segment(client, batch, sequence, text):
    """Send export text with ensure_ascii=False so non-ASCII exports stay within 8 MiB."""
    payload = json.dumps(
        {"protocol_version": 1, "request": {"sequence": sequence, "data": text}},
        ensure_ascii=False,
    ).encode("utf-8")
    return client.post("/api/v1/intake/batches/" + batch + "/data", payload)


def _label_of_non_admitted(report_item, batch_items_by_ext, batch_items_by_id):
    ext = report_item.get("external_id")
    matched = batch_items_by_ext.get(ext) if isinstance(ext, str) else None
    if matched is None and isinstance(ext, str) and ext.startswith("file:"):
        matched = batch_items_by_id.get(ext[5:])
    if matched is not None:
        label = matched.get("file_name") or matched.get("title")
        if label:
            return label
    return (
        report_item.get("file_name")
        or report_item.get("title")
        or (ext if isinstance(ext, str) and ext else f"条目 #{report_item.get('record_index', 0) + 1}")
    )


def _collect_non_admitted(report_items, batch_items):
    by_ext = {}
    by_id = {}
    for item in batch_items:
        iid = item.get("item_id")
        ext = item.get("external_id")
        if isinstance(iid, str):
            by_id[iid] = item
        if isinstance(ext, str) and ext not in by_ext:
            by_ext[ext] = item

    rows = []
    seen_keys = set()
    for item in report_items:
        disp = item.get("disposition")
        if disp not in ("conflict", "rejected", "excluded"):
            continue
        label = _label_of_non_admitted(item, by_ext, by_id)
        reason = item.get("reason") or disp
        key = (item.get("external_id"), label, reason)
        seen_keys.add(key)
        rows.append((label, reason))

    # Also include rejected/unpaired file items from /items if not already in report.items.
    for item in batch_items:
        disp = item.get("disposition")
        reason = item.get("reason")
        if disp not in ("conflict", "rejected", "excluded") and not item.get("unpaired") and not reason:
            continue
        if item.get("unpaired") and not reason:
            reason = "unpaired-file"
        reason = reason or disp or "excluded"
        label = item.get("file_name") or item.get("title") or item.get("item_id") or "未命名条目"
        ext = item.get("external_id")
        if any(
            (ext is not None and k[0] == ext) or (k[1] == label and k[2] == reason)
            for k in seen_keys
        ):
            continue
        seen_keys.add((ext, label, reason))
        rows.append((label, reason))
    return rows


def _format_extension_counts(skipped_files):
    counts = counters.Counter()
    for item in skipped_files:
        suffix = Path(item["name"]).suffix
        ext = suffix[1:].lower() if suffix.startswith(".") and len(suffix) > 1 else "无扩展名"
        counts[ext] += 1
    ordered = sorted(counts.items(), key=lambda pair: (-pair[1], pair[0]))
    top = ordered[:3]
    rest = sum(count for _, count in ordered[3:])
    parts = [f"{ext} {count}" for ext, count in top]
    if rest:
        parts.append(f"其他 {rest}")
    return " · ".join(parts)


def _print_skipped_and_notes(plan, output):
    if plan["multiple_mentioning"]:
        print(f"注明：{MULTIPLE_MENTIONING_NOTE}。", file=output)

    rejected_exports = plan["rejected_exports"]
    if rejected_exports:
        print(f"未导入的导出文件（共 {len(rejected_exports)} 个）：", file=output)
        for exported, reason in rejected_exports:
            print(f"  {exported['display']}（{reason}）", file=output)

    skipped = plan["skipped_files"]
    if skipped:
        ext_summary = _format_extension_counts(skipped)
        print(f"已跳过 {len(skipped)} 个非 PDF 文件（{ext_summary}）：", file=output)
        for item in skipped[:MAX_SKIPPED_LISTED]:
            print(f"  {item['display']}", file=output)
        if len(skipped) > MAX_SKIPPED_LISTED:
            print(f"  以及另外 {len(skipped) - MAX_SKIPPED_LISTED} 个", file=output)

    unused = plan["unused_exports"]
    if unused:
        shown = [item["display"] for item in unused[:MAX_SKIPPED_LISTED]]
        more = f" 以及另外 {len(unused) - MAX_SKIPPED_LISTED} 个" if len(unused) > MAX_SKIPPED_LISTED else ""
        print(
            f"未使用的书目导出文件（共 {len(unused)} 个，未提交）：{'、'.join(shown)}{more}",
            file=output,
        )


def _print_batch_report(
    client,
    batch_id,
    batch_obj,
    summary,
    report_items,
    batch_items,
    file_statuses,
    upload_item_failures,
    pending_failures,
    output,
    *,
    header=None,
):
    records = summary.get("records") or {}
    files = summary.get("files") or {}
    full_text = summary.get("full_text") or batch_obj.get("full_text") or {}
    rc = lambda key: int(records.get(key) or 0)  # noqa: E731
    fc = lambda key: int(files.get(key) or 0)  # noqa: E731
    ft = lambda key: int(full_text.get(key) or 0)  # noqa: E731

    existing = rc("matched") + rc("enriched")
    result_text = batch_obj.get("result") or batch_obj.get("state") or "finished"
    batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"

    if header:
        print(header, file=output)
    print(f"批次编号：{batch_id}（结果：{result_text}）", file=output)
    print(f"批次页：{batch_url}", file=output)
    existing_note = f"（含补全 {rc('enriched')} 篇）" if rc("enriched") else ""
    print(
        f"书目统计：新增 {rc('created')} 篇，已在库 {existing} 篇{existing_note}，"
        f"恢复 {rc('restored')} 篇，冲突 {rc('conflicts')} 篇，"
        f"疑似重复 {rc('possible_duplicates')} 篇，不接纳 {rc('rejected')} 篇，"
        f"书目待补 {rc('needs_metadata')} 篇。",
        file=output,
    )
    print(
        f"文件统计：已上传 {fc('uploaded')} 个，已有 {fc('existing')} 个，冲突 {fc('conflicts')} 个，"
        f"未配对的文件 {fc('unpaired')} 个，未交的文件 {fc('missing')} 个。",
        file=output,
    )
    path_folders = summary.get("path_folders")
    if isinstance(path_folders, dict):
        pf = lambda key: int(path_folders.get(key) or 0)  # noqa: E731
        print(
            f"层级文件夹：新建 {pf('created')} 个，沿用 {pf('reused')} 个，放入 {pf('placed')} 篇。",
            file=output,
        )
    print(
        f"全文取得情况：共 {ft('total')} 篇，已有全文 {ft('obtained')} 篇，"
        f"缺全文 {ft('missing')} 篇，已穷尽 {ft('exhausted')} 篇。",
        file=output,
    )

    non_admitted = _collect_non_admitted(report_items, batch_items)
    if non_admitted:
        print(f"没有入库的条目（共 {len(non_admitted)} 条）：", file=output)
        for label, reason in non_admitted:
            print(f"  {label}（{reason}）", file=output)

    unresolved_files = [
        f for f in file_statuses if f.get("status") in ("pending", "conflict")
    ]
    if unresolved_files:
        print(f"未交或冲突的文件（共 {len(unresolved_files)} 个）：", file=output)
        for f in unresolved_files:
            fid = f.get("file_id")
            name = f.get("file_name") or fid or "未命名文件"
            reason = (
                (pending_failures.get(fid)[1] if fid in pending_failures else None)
                or f.get("reason")
                or ("file-missing" if f.get("status") == "pending" else f.get("status"))
            )
            print(f"  {name}（{reason}）", file=output)
        if any(f.get("status") == "pending" for f in unresolved_files):
            print(upload.SUPPLEMENT_PDF_HINT, file=output)

    if upload_item_failures:
        summary_text = "，".join(f"{k} {v}" for k, v in sorted(upload_item_failures.items()))
        print(f"未能提交的文件（重跑可补交）：{summary_text}", file=output)


def _load_export(exported):
    if exported["size"] > IMPORT_FILE_LIMIT:
        raise InputProblem(
            f"导出文件 {exported['name']} 超过 7 MiB 上限，请拆成几个文件分别导入。"
        )
    try:
        raw = Path(exported["path"]).read_bytes()
    except OSError:
        raise InputProblem(f"无法读取导出文件：{exported['name']}。") from None
    try:
        text, encoding = decode_bibliography_bytes(raw)
    except UnicodeDecodeError:
        raise InputProblem(
            f"导出文件 {exported['name']} 不是有效的 UTF-8、UTF-16 或 GB18030 文本。"
        ) from None
    fmt = detect_bibliography_format(exported["name"], text) or exported["format"]
    if not bibliography_encoding_accepted(fmt, encoding):
        raise InputProblem(
            f"导出文件 {exported['name']}（{fmt}）仅支持 UTF-8 编码，当前文件为 {encoding}。"
        )
    return {**exported, "format": fmt, "text": text, "encoding": encoding}


def plan_batches(pdfs, exports, others):
    """Sort collected files into intake batches according to 03 6.4.19."""
    valid_exports = []
    unused_exports = []
    rejected_exports = []

    for exp in exports:
        try:
            loaded = _load_export(exp)
        except InputProblem as error:
            if exp["from_folder"]:
                unused_exports.append(exp)
            else:
                rejected_exports.append((exp, str(error)))
            continue
        valid_exports.append(loaded)

    mentioning = []
    for exp in valid_exports:
        mentioned_pdfs = [p for p in pdfs if export_mentions_file(exp["text"], p["name"])]
        mentioned_others = [o for o in others if export_mentions_file(exp["text"], o["name"])]
        exp["mentioned_pdfs"] = mentioned_pdfs
        exp["mentioned_others"] = mentioned_others
        if mentioned_pdfs or mentioned_others:
            mentioning.append(exp)

    multiple_mentioning = len(mentioning) >= 2
    paired_export = mentioning[0] if len(mentioning) == 1 else None
    paired_pdf_paths = (
        {p["path"] for p in paired_export["mentioned_pdfs"]}
        if paired_export is not None
        else set()
    )
    paired_other_paths = (
        {o["path"] for o in paired_export["mentioned_others"]}
        if paired_export is not None
        else set()
    )

    used_exports = []
    for exp in valid_exports:
        if exp is paired_export or not exp["from_folder"]:
            used_exports.append(exp)
        else:
            unused_exports.append(exp)

    used_exports.sort(key=lambda e: (e["name"].casefold(), e["display"]))
    unused_exports.sort(key=lambda e: (e["display"].casefold(), e["name"].casefold()))

    remaining_pdfs = [p for p in pdfs if p["path"] not in paired_pdf_paths]
    if len(remaining_pdfs) > MAX_FILES:
        raise TooMany()

    batches = []
    if remaining_pdfs:
        use_path_folders = any(p["from_folder"] for p in remaining_pdfs)
        batches.append(
            {
                "key": "file",
                "kind": "file",
                "format": "file",
                "file_name": None,
                "scope": f"{len(remaining_pdfs)} 个 PDF",
                "path_folders": use_path_folders,
                "export": None,
                "pdfs": remaining_pdfs,
            }
        )

    used_keys = counters.Counter()
    for exp in used_exports:
        attached_pdfs = list(exp["mentioned_pdfs"]) if exp is paired_export else []
        if len(attached_pdfs) > MAX_FILES:
            raise TooMany()
        base_key = f"export:{exp['display']}"
        used_keys[base_key] += 1
        key = base_key if used_keys[base_key] == 1 else f"{base_key}#{used_keys[base_key]}"
        scope = (
            f"导出文件 {exp['name']} 与 {len(attached_pdfs)} 个 PDF"
            if attached_pdfs
            else f"导出文件 {exp['name']}"
        )
        batches.append(
            {
                "key": key,
                "kind": "export",
                "format": exp["format"],
                "file_name": exp["name"][:1024],
                "scope": scope,
                "path_folders": False,
                "export": exp,
                "pdfs": attached_pdfs,
            }
        )

    skipped_files = [o for o in others if o["path"] not in paired_other_paths]

    return {
        "batches": batches,
        "skipped_files": skipped_files,
        "unused_exports": unused_exports,
        "rejected_exports": rejected_exports,
        "multiple_mentioning": multiple_mentioning,
    }


def _file_source_key(item):
    return item["relative"] if item.get("relative") else str(Path(item["path"]).resolve())


def _restore_saved_batches(client, config_dir, given, planned_batches, folder_ids):
    """Restore resumable batch IDs from local state (supporting both new multi-batch and legacy single-batch formats)."""
    state = load_state(config_dir)
    if not state or state.get("paths") != given:
        return {}

    saved_entries = []
    legacy = False
    if isinstance(state.get("batches"), list):
        for entry in state["batches"]:
            if (
                isinstance(entry, dict)
                and isinstance(entry.get("key"), str)
                and isinstance(entry.get("batch_id"), str)
            ):
                saved_entries.append(
                    (
                        entry["key"],
                        entry["batch_id"],
                        _normalize_uploaded_files(entry.get("uploaded_files")),
                    )
                )
    elif isinstance(state.get("batch_id"), str):
        legacy = True
        saved_entries.append((None, state["batch_id"], None))

    if not saved_entries:
        return {}

    has_saved_folders = isinstance(state.get("folder_ids"), list)
    saved_folders = (
        [f for f in state["folder_ids"] if isinstance(f, str)]
        if has_saved_folders
        else None
    )
    want_folders = list(folder_ids or [])

    restored = {}
    active_mismatched = []
    had_mismatch = False
    planned_keys = [b["key"] for b in planned_batches]
    planned_key_set = set(planned_keys)
    all_saved_ids = [bid for _, bid, _ in saved_entries]

    for key, saved_id, uploaded_files in saved_entries:
        try:
            candidate = client.call(
                "/api/v1/intake/batches/" + saved_id + "/status",
                {},
                retry_disconnect=True,
            )["batch"]
        except upload.RequestFailure as error:
            if error.code != "intake-batch-missing":
                raise
            continue
        if candidate.get("state") not in ("collecting", "running", "finished"):
            continue
        candidate_folders = saved_folders
        if candidate_folders is None:
            raw_cand_folders = candidate.get("folder_ids")
            candidate_folders = (
                [f for f in raw_cand_folders if isinstance(f, str)]
                if isinstance(raw_cand_folders, list)
                else []
            )
        if candidate_folders != want_folders:
            had_mismatch = True
            if candidate.get("state") in ("collecting", "running"):
                active_mismatched.append(saved_id)
            continue
        already_previewed = candidate.get("state") != "collecting" or (
            (candidate.get("recognition") or {}).get("state") in ("running", "done")
        )
        target_key = key
        if legacy:
            if len(planned_batches) == 1:
                target_key = planned_keys[0]
            else:
                fmt = candidate.get("format")
                fname = candidate.get("file_name")
                if fmt == "file" and "file" in planned_key_set:
                    target_key = "file"
                else:
                    matched = next(
                        (
                            b["key"]
                            for b in planned_batches
                            if b["kind"] == "export" and b["file_name"] == fname
                        ),
                        planned_keys[0] if planned_keys else None,
                    )
                    target_key = matched
        if target_key and target_key in planned_key_set and target_key not in restored:
            restored[target_key] = {
                "batch_id": saved_id,
                "current": candidate,
                "already_previewed": already_previewed,
                "uploaded_files": uploaded_files,
            }

    if active_mismatched:
        ids_text = "、".join(active_mismatched)
        raise InputProblem(
            f"上次未结束的批次（{ids_text}）的目标文件夹与本次 --folder 不同，不会续用旧批次。"
            "请使用原 --folder 继续完成旧批次，或在网页上取消旧批次后再导入到新文件夹。"
        )

    if not restored or had_mismatch:
        if not restored:
            clear_state(config_dir, all_saved_ids)
    return restored


def run(
    client,
    config_dir,
    paths,
    *,
    folders=None,
    wait=DEFAULT_WAIT,
    output=sys.stdout,
    sleep=time.sleep,
    clock=time.monotonic,
):
    try:
        pdfs, exports, others = collect(paths)
    except OSError:
        print("给定的路径不是可读的文件或文件夹。未建批次。", file=output)
        return 2

    try:
        plan = plan_batches(pdfs, exports, others)
    except TooMany:
        print(f"PDF 超过一个批次的上限（{MAX_FILES} 个）；请分成几次导入。未建批次。", file=output)
        return 2

    planned_batches = plan["batches"]
    if not planned_batches:
        if plan["rejected_exports"]:
            for _, reason in plan["rejected_exports"]:
                print(f"{reason}未建批次。", file=output)
            return 2
        print(f"没有可以导入的文件（仅支持：{SUPPORTED_FORMATS_TEXT}）。未建批次。", file=output)
        _print_skipped_and_notes(plan, output)
        return 2

    try:
        folder_ids = resolve_folders(client, list(folders or []))
    except InputProblem as error:
        print(str(error), file=output)
        return 2

    if any(spec["path_folders"] for spec in planned_batches) and len(folder_ids) > 1:
        print(
            "按文件夹层级建文件夹时，--folder 至多只能指定一个目标父文件夹。未建批次。",
            file=output,
        )
        return 2

    given = [str(Path(p).expanduser().resolve()) for p in paths]
    try:
        restored = _restore_saved_batches(
            client, config_dir, given, planned_batches, folder_ids
        )
    except InputProblem as error:
        print(str(error), file=output)
        return 1

    # Build runtime state for each batch; create missing ones and persist state immediately.
    runs = []
    for spec in planned_batches:
        info = restored.get(spec["key"])
        runs.append(
            {
                "spec": spec,
                "key": spec["key"],
                "batch_id": info["batch_id"] if info else None,
                "current": info["current"] if info else None,
                "already_previewed": info["already_previewed"] if info else False,
                "preview_called": info["already_previewed"] if info else False,
                "uploaded_files": (
                    list(info["uploaded_files"])
                    if info and info["uploaded_files"] is not None
                    else (None if info else [])
                ),
                "upload_item_failures": counters.Counter(),
                "pending_failures": {},
                "done_waiting": False,
                "stopped_early": False,
            }
        )

    for entry in runs:
        if entry["batch_id"] is None:
            spec = entry["spec"]
            file_name = spec["file_name"]
            create_req = {
                "format": spec["format"],
                "source": None,
                "scope": spec["scope"],
                "file_name": (
                    file_name
                    if (file_name and file_name.strip() and file_name.isprintable())
                    else None
                ),
            }
            if folder_ids:
                create_req["folder_ids"] = folder_ids
            if spec["path_folders"]:
                create_req["path_folders"] = True
            current = client.call("/api/v1/intake/batches", create_req)["batch"]
            entry["batch_id"] = current["batch_id"]
            entry["current"] = current
            save_state(config_dir, runs, given, folder_ids)

    # Step 1: submit data segment and file items for every batch still collecting (before preview).
    for entry in runs:
        current = entry["current"]
        batch_id = entry["batch_id"]
        spec = entry["spec"]
        base = "/api/v1/intake/batches/" + batch_id
        if current.get("state") != "collecting" or entry["already_previewed"]:
            continue
        if spec["export"] is not None:
            _post_data_segment(client, batch_id, 0, spec["export"]["text"])
        if spec["pdfs"]:
            server_file_items = [
                i for i in fetch_items(client, batch_id) if i.get("origin") == "file"
            ]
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
            has_local_tracking = entry["uploaded_files"] is not None
            local_uploaded = (
                {(r["source_key"], r["sha256"]) for r in entry["uploaded_files"]}
                if has_local_tracking
                else set()
            )
            if entry["uploaded_files"] is None:
                entry["uploaded_files"] = []
            planned_name_counts = counters.Counter(item["name"] for item in spec["pdfs"])

            dirty_uploads = 0
            last_flush = clock()
            failed = False
            try:
                for item in spec["pdfs"]:
                    name = item["name"]
                    source_key = _file_source_key(item)
                    try:
                        digest = upload.sha256(item["path"])
                    except OSError:
                        entry["upload_item_failures"]["local-file-unreadable"] += 1
                        continue
                    rel = item.get("relative") or ""
                    if rel and server_rel_sha256s[(rel, digest)]:
                        server_rel_sha256s[(rel, digest)] -= 1
                        if server_sha256s[digest]:
                            server_sha256s[digest] -= 1
                        if server_names[name]:
                            server_names[name] -= 1
                        continue
                    if has_local_tracking and (source_key, digest) in local_uploaded:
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

                    extra = {"X-Sciretriever-File-Name": urllib.parse.quote(name, safe="")}
                    if item["relative"]:
                        extra["X-Sciretriever-Relative-Path"] = urllib.parse.quote(
                            item["relative"], safe=""
                        )
                    try:
                        with open(item["path"], "rb") as stream:
                            client.post(
                                base + "/file-items",
                                stream,
                                "application/pdf",
                                os.fstat(stream.fileno()).st_size,
                                extra,
                            )
                    except upload.ConnectionLost:
                        raise
                    except upload.RequestFailure as error:
                        entry["upload_item_failures"][error.code] += 1
                    except OSError:
                        entry["upload_item_failures"]["local-file-unreadable"] += 1
                    else:
                        entry["uploaded_files"].append(
                            {"source_key": source_key, "name": name, "sha256": digest}
                        )
                        local_uploaded.add((source_key, digest))
                        dirty_uploads += 1
                        now = clock()
                        if (
                            dirty_uploads >= STATE_FLUSH_INTERVAL_FILES
                            or (now - last_flush) >= STATE_FLUSH_INTERVAL_SECONDS
                        ):
                            save_state(config_dir, runs, given, folder_ids)
                            dirty_uploads = 0
                            last_flush = now
            except BaseException:
                failed = True
                raise
            finally:
                if dirty_uploads > 0:
                    try:
                        save_state(config_dir, runs, given, folder_ids)
                    except OSError:
                        if not failed:
                            raise

    # Step 2: trigger preview and wait for all batches to finish recognition & metadata admission.
    deadline = clock() + wait
    while True:
        still_waiting = []
        for entry in runs:
            if entry["done_waiting"]:
                continue
            batch_id = entry["batch_id"]
            base = "/api/v1/intake/batches/" + batch_id
            current = entry["current"]
            batch_state = current.get("state")

            if batch_state == "collecting":
                preview = client.call(base + "/preview", {})
                entry["preview_called"] = True
                current = preview.get("batch") or current
                entry["current"] = current
                batch_state = current.get("state")
                recognition = preview.get("recognition") or {}
                if batch_state != "collecting":
                    # Re-check new state immediately on next pass or below.
                    if batch_state == "running":
                        progress = current.get("progress") or {}
                        if progress.get("phase") == "files":
                            entry["done_waiting"] = True
                        else:
                            still_waiting.append((entry, "running", progress))
                    else:
                        entry["done_waiting"] = True
                    continue
                if recognition.get("state") == "cancelled":
                    entry["done_waiting"] = True
                    continue
                still_waiting.append((entry, "collecting", recognition))
                continue

            if batch_state == "running":
                progress = current.get("progress") or {}
                if progress.get("phase") == "files":
                    entry["done_waiting"] = True
                    continue
                current = client.call(
                    base + "/status",
                    {},
                    retry_disconnect=True,
                )["batch"]
                entry["current"] = current
                batch_state = current.get("state")
                if batch_state == "running":
                    progress = current.get("progress") or {}
                    if progress.get("phase") == "files":
                        entry["done_waiting"] = True
                    else:
                        still_waiting.append((entry, "running", progress))
                else:
                    entry["done_waiting"] = True
                continue

            entry["done_waiting"] = True

        if not still_waiting:
            break
        if clock() >= deadline:
            for entry, kind, detail in still_waiting:
                batch_id = entry["batch_id"]
                batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"
                if kind == "collecting":
                    print(
                        f"认篇还在进行（{detail.get('recognized', 0)}/{detail.get('total', 0)}），"
                        "认篇结束后服务端会自动入库。稍后以相同路径重跑即可查看进度与报告。",
                        file=output,
                    )
                else:
                    phase = detail.get("phase") or "metadata"
                    print(
                        f"服务端正在后台入库（阶段：{phase}，"
                        f"{detail.get('processed_items', 0)}/{detail.get('total_items', 0)}）。"
                        "稍后以相同路径重跑即可继续并查看报告。",
                        file=output,
                    )
                print(f"批次 {batch_id}：{batch_url}", file=output)
            return 1
        sleep(2)

    # Step 3: for any batch waiting on pending files, search given paths once more and /finish.
    indexed = None
    any_stopped_early = False
    for entry in runs:
        batch_id = entry["batch_id"]
        base = "/api/v1/intake/batches/" + batch_id
        current = entry["current"]
        batch_state = current.get("state")

        if batch_state in ("cancelled", "withdrawn") or (
            batch_state == "collecting" and entry["preview_called"]
        ):
            entry["stopped_early"] = True
            any_stopped_early = True
            batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"
            print(f"批次 {batch_id} 状态为 {batch_state}，已停止。批次页：{batch_url}", file=output)
            continue

        if batch_state == "running":
            if indexed is None:
                indexed = index_paths(paths)
            upload_log = io.StringIO()
            upload_code = upload.run(
                client,
                batch_id,
                [],
                output=upload_log,
                sleep=sleep,
                clock=clock,
                locate=lambda item: upload.find(item, indexed),
                failures=entry["pending_failures"],
                finish=False,
            )
            if upload_code == 130:
                print("已中断；以相同路径重跑会继续未完成的批次。", file=output)
                return 130
            if upload_code == 2:
                text = upload_log.getvalue().strip()
                if text:
                    print(text, file=output)
                return 2

            current = upload.finish_batch(
                client,
                batch_id,
                sleep=sleep,
                clock=clock,
                wait=max(0, deadline - clock()),
            )
            entry["current"] = current
            batch_state = current.get("state")

    # Step 4: read reports and print per-batch summaries, then run-level notes/skips.
    multi = len(runs) > 1
    all_finished = True
    any_upload_failures = False
    for index, entry in enumerate(runs, start=1):
        if entry["stopped_early"]:
            all_finished = False
            continue
        if index > 1:
            print("", file=output)
        batch_id = entry["batch_id"]
        current = entry["current"]
        report_batch, summary, report_items = fetch_report(client, batch_id)
        batch_items = fetch_items(client, batch_id)
        files_summary = summary.get("files") or {}
        file_statuses = (
            fetch_files(client, batch_id, pending=False)
            if (
                files_summary.get("missing")
                or files_summary.get("conflicts")
                or entry["pending_failures"]
            )
            else []
        )
        header = f"--- 批次 {index}/{len(runs)}（{entry['spec']['scope']}）---" if multi else None
        _print_batch_report(
            client,
            batch_id,
            report_batch or current,
            summary,
            report_items,
            batch_items,
            file_statuses,
            entry["upload_item_failures"],
            entry["pending_failures"],
            output,
            header=header,
        )
        if entry["upload_item_failures"]:
            any_upload_failures = True
        if (report_batch or current).get("state") != "finished":
            all_finished = False

    _print_skipped_and_notes(plan, output)

    if all_finished or any_stopped_early:
        clear_state(config_dir, [entry["batch_id"] for entry in runs])
    if any_stopped_early:
        return 2
    return 1 if any_upload_failures else 0


def main(argv=None, output=sys.stdout):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--config-dir", type=Path, help="含 address 与 connection.json 的连接配置目录")
    parser.add_argument("--wait", type=int, default=DEFAULT_WAIT, help="等待认篇与入库结束的秒数，默认 600")
    parser.add_argument(
        "--folder",
        action="append",
        default=[],
        help="目标文件夹的名称或编号（可多次指定；不存在或重名时报错退出，不建批次）",
    )
    parser.add_argument("paths", nargs="+")
    args = parser.parse_args(argv)
    config_dir = args.config_dir if args.config_dir is not None else upload.connection.default_config_dir()
    try:
        client = upload.Client(config_dir)
    except upload.RequestFailure as error:
        print(
            error.hint
            or ("连接文件不可用（" + error.code + "）；请按安装说明（<地址>/agent/install.md）第二部分第 1 步配置连接。"),
            file=output,
        )
        return 2
    try:
        return run(
            client,
            config_dir,
            args.paths,
            folders=args.folder,
            wait=max(0, args.wait),
            output=output,
        )
    except upload.ConnectionLost as error:
        print(error.hint or ("密钥失效（" + error.code + "）；请按安装说明检查密钥文件。"), file=output)
        return 2
    except upload.RequestFailure as error:
        print("批次请求失败：" + error.code + "。以相同路径重跑会从服务端的当前状态继续。", file=output)
        return 2
    except (KeyError, TypeError, ValueError):
        print("文献库返回了无法识别的结果。", file=output)
        return 2
    except KeyboardInterrupt:
        print("已中断；以相同路径重跑会继续未完成的批次，已交的文件不会重交。", file=output)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
