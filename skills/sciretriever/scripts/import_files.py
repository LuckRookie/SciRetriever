#!/usr/bin/env python3
"""Import PDFs and/or a bibliography export file through one intake batch (03 6.4.16).

Usage:
  import_files.py [--config-dir DIR] [--wait SECONDS] [--folder NAME_OR_ID ...] PATH [PATH ...]

Works on Windows, macOS, and Linux using only the Python standard library.
Collects PDFs and bibliography export files (BibTeX, BibLaTeX, RIS, CSL JSON,
EndNote Tagged, EndNote XML, NoteExpress) under the given files and folders
without following symbolic links. Creates one intake batch (source=null,
optional folder_ids), submits the export file (at most one, <= 7 MiB) as data
segment 0 and PDFs as file items with safe relative paths for server pairing,
starts preview and waits for recognition and admission to finish, searches the
given paths once more for any remaining pending files (via upload_files.py
without guessing), calls /finish so missing files are recorded instead of
waiting for expiry, and prints the report summary.

Connection files are those of upload_files.py (default ~/.config/sciretriever).
No token is accepted on the command line or printed, and no full local path is
printed. Only the batch ID and the given paths are stored locally
(import-files.json in the config directory); re-running with the same paths
resumes an unfinished batch.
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
#: Export file byte ceiling, matching Web "找文献 -> 文件" (IMPORT_FILE_LIMIT).
IMPORT_FILE_LIMIT = 7 * 1024 * 1024
DEFAULT_WAIT = 600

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


def collect(paths):
    """Collect and classify files under paths without following symlinks.

    Returns (pdfs, exports, unknown):
    - pdfs: list of {"path": abs_str, "relative": str|None, "name": str}
    - exports: list of {"path": abs_str, "relative": str|None, "name": str,
                        "format": str, "size": int}
    - unknown: list of {"display": str, "name": str} (never full local path)
    """
    pdfs, exports, unknown = [], [], []
    seen = set()

    def classify(full: Path, relative: str | None, display: str) -> None:
        resolved = str(full.resolve())
        if resolved in seen:
            return
        seen.add(resolved)
        name = full.name
        ext = full.suffix[1:].lower() if full.suffix.startswith(".") else ""
        head5 = _read_head(resolved, 5)
        if ext == "pdf" or head5 == b"%PDF-":
            if accepted_name(name):
                pdfs.append({"path": resolved, "relative": relative, "name": name})
                if len(pdfs) > MAX_FILES:
                    raise TooMany()
            else:
                unknown.append({"display": display, "name": name})
            return
        opening = _read_head(resolved, 65536)
        fmt = detect_bibliography_format(name, _decode_opening_lenient(opening))
        if fmt is not None:
            exports.append(
                {
                    "path": resolved,
                    "relative": relative,
                    "name": name,
                    "format": fmt,
                    "size": os.path.getsize(resolved),
                }
            )
            return
        unknown.append({"display": display, "name": name})

    for given in paths:
        root = Path(given).expanduser()
        if root.is_symlink():
            continue
        if root.is_file():
            classify(root, None, root.name)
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
                classify(full, relative, display)
    return pdfs, exports, unknown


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
    folder_items = client.call("/api/v1/intake/folders", {}).get("items") or []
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


def save_state(directory, batch_id, paths):
    path = Path(directory) / STATE_FILE
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(path, flags, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        if hasattr(os, "fchmod"):
            os.fchmod(stream.fileno(), 0o600)
        json.dump({"batch_id": batch_id, "paths": paths}, stream, ensure_ascii=False)


def clear_state(directory, batch_id=None):
    path = Path(directory) / STATE_FILE
    try:
        if path.is_symlink():
            return
        if batch_id is not None:
            current = load_state(directory)
            if not current or current.get("batch_id") != batch_id:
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


def _print_report(
    client,
    batch_id,
    batch_obj,
    summary,
    report_items,
    batch_items,
    file_statuses,
    unknown,
    upload_item_failures,
    pending_failures,
    output,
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

    if unknown:
        print(f"未识别的文件（未提交，共 {len(unknown)} 个）：", file=output)
        for item in unknown:
            print(f"  {item['display']}", file=output)

    if upload_item_failures:
        summary_text = "，".join(f"{k} {v}" for k, v in sorted(upload_item_failures.items()))
        print(f"未能提交的文件（重跑可补交）：{summary_text}", file=output)


def _prepare_export(exports):
    if len(exports) > 1:
        names = "、".join(e["name"] for e in exports)
        raise InputProblem(
            f"一次只接受一个导出文件，这次找到了 {len(exports)} 个：{names}。请分开导入。未建批次。"
        )
    if not exports:
        return None
    exported = exports[0]
    if exported["size"] > IMPORT_FILE_LIMIT:
        raise InputProblem(
            f"导出文件 {exported['name']} 超过 7 MiB 上限，请拆成几个文件分别导入。未建批次。"
        )
    try:
        raw = Path(exported["path"]).read_bytes()
    except OSError:
        raise InputProblem(f"无法读取导出文件：{exported['name']}。未建批次。") from None
    try:
        text, encoding = decode_bibliography_bytes(raw)
    except UnicodeDecodeError:
        raise InputProblem(
            f"导出文件 {exported['name']} 不是有效的 UTF-8、UTF-16 或 GB18030 文本。未建批次。"
        ) from None
    fmt = detect_bibliography_format(exported["name"], text) or exported["format"]
    if not bibliography_encoding_accepted(fmt, encoding):
        raise InputProblem(
            f"导出文件 {exported['name']}（{fmt}）仅支持 UTF-8 编码，当前文件为 {encoding}。未建批次。"
        )
    return {**exported, "format": fmt, "text": text, "encoding": encoding}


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
        pdfs, exports, unknown = collect(paths)
    except TooMany:
        print(f"PDF 超过一个批次的上限（{MAX_FILES} 个）；请分成几次导入。未建批次。", file=output)
        return 2
    except OSError:
        print("给定的路径不是可读的文件或文件夹。未建批次。", file=output)
        return 2

    try:
        exported = _prepare_export(exports)
    except InputProblem as error:
        print(str(error), file=output)
        return 2

    if exported is None and not pdfs:
        print(f"没有可以导入的文件（仅支持：{SUPPORTED_FORMATS_TEXT}）。未建批次。", file=output)
        if unknown:
            print(f"未识别的文件（共 {len(unknown)} 个）：", file=output)
            for item in unknown:
                print(f"  {item['display']}", file=output)
        return 2

    given = [str(Path(p).expanduser().resolve()) for p in paths]

    # Check local resume state before resolving folders / creating a new batch.
    state = load_state(config_dir)
    batch_id = None
    current = None
    already_previewed = False
    if state and state.get("paths") == given and isinstance(state.get("batch_id"), str):
        saved_id = state["batch_id"]
        try:
            candidate = client.call("/api/v1/intake/batches/" + saved_id + "/status", {})["batch"]
            if candidate.get("state") in ("collecting", "running", "finished"):
                batch_id = saved_id
                current = candidate
                already_previewed = candidate.get("state") != "collecting" or (
                    (candidate.get("recognition") or {}).get("state") in ("running", "done")
                )
            else:
                clear_state(config_dir, saved_id)
        except upload.RequestFailure as error:
            if error.code != "intake-batch-missing":
                raise
            clear_state(config_dir, saved_id)

    has_folder = any(
        not Path(p).expanduser().is_symlink() and Path(p).expanduser().is_dir()
        for p in paths
    )
    use_path_folders = has_folder and exported is None

    if batch_id is None:
        try:
            folder_ids = resolve_folders(client, list(folders or []))
        except InputProblem as error:
            print(str(error), file=output)
            return 2

        if use_path_folders and len(folder_ids) > 1:
            print(
                "按文件夹层级建文件夹时，--folder 至多只能指定一个目标父文件夹。未建批次。",
                file=output,
            )
            return 2

        if exported is not None:
            fmt = exported["format"]
            file_name = exported["name"][:1024]
            scope = (
                f"导出文件 {exported['name']} 与 {len(pdfs)} 个 PDF"
                if pdfs
                else f"导出文件 {exported['name']}"
            )
        else:
            fmt = "file"
            file_name = None
            scope = f"{len(pdfs)} 个 PDF"
        create_req = {
            "format": fmt,
            "source": None,
            "scope": scope,
            "file_name": file_name if (file_name and file_name.strip() and file_name.isprintable()) else None,
        }
        if folder_ids:
            create_req["folder_ids"] = folder_ids
        if use_path_folders:
            create_req["path_folders"] = True
        current = client.call("/api/v1/intake/batches", create_req)["batch"]
        batch_id = current["batch_id"]
        save_state(config_dir, batch_id, given)

    base = "/api/v1/intake/batches/" + batch_id
    batch_state = current.get("state")
    upload_item_failures = counters.Counter()

    # Step 1: submit data segment and file items while collecting (before preview).
    if batch_state == "collecting" and not already_previewed:
        if exported is not None:
            _post_data_segment(client, batch_id, 0, exported["text"])
        if pdfs:
            sent = counters.Counter(
                i.get("file_name") for i in fetch_items(client, batch_id) if i.get("origin") == "file"
            )
            for item in pdfs:
                name = item["name"]
                if sent[name]:
                    sent[name] -= 1
                    continue
                extra = {"X-Sciretriever-File-Name": urllib.parse.quote(name, safe="")}
                if item["relative"]:
                    extra["X-Sciretriever-Relative-Path"] = urllib.parse.quote(item["relative"], safe="")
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
                    upload_item_failures[error.code] += 1
                except OSError:
                    upload_item_failures["local-file-unreadable"] += 1

    # Step 2: trigger preview and wait for recognition + metadata admission to finish.
    deadline = clock() + wait
    preview_called = already_previewed
    while True:
        if batch_state == "collecting":
            preview = client.call(base + "/preview", {})
            preview_called = True
            current = preview.get("batch") or current
            batch_state = current.get("state")
            recognition = preview.get("recognition") or {}
            if batch_state != "collecting":
                continue
            if recognition.get("state") == "cancelled":
                break
            if clock() >= deadline:
                batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"
                print(
                    f"认篇还在进行（{recognition.get('recognized', 0)}/{recognition.get('total', 0)}），"
                    "认篇结束后服务端会自动入库。稍后以相同路径重跑即可查看进度与报告。",
                    file=output,
                )
                print(f"批次 {batch_id}：{batch_url}", file=output)
                return 1
            sleep(2)
            continue

        if batch_state == "running":
            progress = current.get("progress") or {}
            phase = progress.get("phase")
            if phase == "files":
                break
            if clock() >= deadline:
                batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"
                print(
                    f"服务端正在后台入库（阶段：{phase or 'metadata'}，"
                    f"{progress.get('processed_items', 0)}/{progress.get('total_items', 0)}）。"
                    "稍后以相同路径重跑即可继续并查看报告。",
                    file=output,
                )
                print(f"批次 {batch_id}：{batch_url}", file=output)
                return 1
            sleep(2)
            current = client.call(base + "/status", {})["batch"]
            batch_state = current.get("state")
            continue

        break

    if batch_state in ("cancelled", "withdrawn") or (
        batch_state == "collecting" and preview_called
    ):
        clear_state(config_dir, batch_id)
        batch_url = f"{client.address}/?view=disc&session={urllib.parse.quote(batch_id, safe='')}"
        print(f"批次 {batch_id} 状态为 {batch_state}，已停止。批次页：{batch_url}", file=output)
        return 2

    # Step 3: search given paths once more for any remaining pending files, then /finish.
    pending_failures = {}
    if batch_state == "running":
        indexed = index_paths(paths)
        upload_log = io.StringIO()
        upload_code = upload.run(
            client,
            batch_id,
            [],
            output=upload_log,
            sleep=sleep,
            locate=lambda item: upload.find(item, indexed),
            failures=pending_failures,
        )
        if upload_code == 130:
            print("已中断；以相同路径重跑会继续同一个批次。", file=output)
            return 130
        if upload_code == 2:
            # Forward sanitized upload failure reason (upload_files never prints secrets/paths).
            text = upload_log.getvalue().strip()
            if text:
                print(text, file=output)
            return 2

        current = client.call(base + "/status", {})["batch"]
        batch_state = current.get("state")
        while batch_state == "running":
            try:
                current = client.call(base + "/finish", {})["batch"]
                batch_state = current.get("state")
                break
            except upload.RequestFailure as error:
                if error.code == "intake-metadata-pending" and clock() < deadline:
                    sleep(2)
                    current = client.call(base + "/status", {})["batch"]
                    batch_state = current.get("state")
                    continue
                raise

    # Step 4: read report and print summary.
    report_batch, summary, report_items = fetch_report(client, batch_id)
    batch_items = fetch_items(client, batch_id)
    files_summary = summary.get("files") or {}
    file_statuses = (
        fetch_files(client, batch_id, pending=False)
        if (files_summary.get("missing") or files_summary.get("conflicts") or pending_failures)
        else []
    )
    _print_report(
        client,
        batch_id,
        report_batch or current,
        summary,
        report_items,
        batch_items,
        file_statuses,
        unknown,
        upload_item_failures,
        pending_failures,
        output,
    )
    if (report_batch or current).get("state") == "finished":
        clear_state(config_dir, batch_id)
    return 1 if upload_item_failures else 0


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
    config_dir = args.config_dir if args.config_dir is not None else Path.home() / ".config" / "sciretriever"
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
        print("已中断；以相同路径重跑会接着同一个批次，已交的文件不会重交。", file=output)
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
