"""Content extraction for the tank AI index.

Every extractor is best-effort and bounded: file size, text length, archive
entries and OCR pages all have limits so one pathological file cannot stall the
worker.  Heavy libraries are imported lazily so the metadata indexer still
starts when an optional extractor is unavailable.
"""

from __future__ import annotations

import base64
import email
import email.policy
import json
import mailbox
import os
import re
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from ai_config import AISettings

TEXT_EXTS = {
    "txt", "text", "md", "markdown", "rst", "log", "csv", "tsv", "json",
    "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "xml",
    "xsl", "xsd", "css", "scss", "sass", "less", "js", "mjs", "cjs", "ts",
    "tsx", "jsx", "py", "pyi", "go", "rs", "c", "h", "cc", "cpp", "hpp",
    "cxx", "java", "kt", "kts", "scala", "sh", "bash", "zsh", "fish", "ps1",
    "bat", "cmd", "sql", "nix", "lua", "rb", "php", "swift", "m", "mm",
    "vue", "svelte", "astro", "graphql", "gql", "proto", "tf", "hcl",
    "dockerfile", "makefile", "cmake", "gradle", "groovy", "pl", "r",
    "tex", "bib", "org", "adoc", "asc", "diff", "patch", "lock",
}

HTML_EXTS = {"html", "htm", "xhtml", "shtml"}

IMAGE_EXTS = {
    "jpg", "jpeg", "png", "tif", "tiff", "webp", "bmp", "gif", "heic",
    "heif", "avif", "svg",
}

MEDIA_EXTS = {
    "mp3", "flac", "m4a", "aac", "wav", "ogg", "oga", "opus", "wma",
    "mp4", "mkv", "avi", "mov", "webm", "m4v", "wmv", "flv", "ts", "mts",
    "m2ts", "mpg", "mpeg", "3gp",
}

ARCHIVE_EXTS = {"zip", "tar", "tgz", "tbz2", "txz", "gz", "bz2", "xz", "7z"}

OFFICE_EXTS = {"docx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp", "rtf"}

PDF_EXTS = {"pdf"}

MAIL_EXTS = {"eml", "mbox"}

SQLITE_EXTS = {"sqlite", "sqlite3", "db"}

SUPPORTED_EXTS = (
    TEXT_EXTS | HTML_EXTS | IMAGE_EXTS | MEDIA_EXTS | ARCHIVE_EXTS
    | OFFICE_EXTS | PDF_EXTS | MAIL_EXTS | SQLITE_EXTS
)

SENSITIVE_PATTERNS = (
    re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----"),
    re.compile(r"(?i)\b(?:password|passwd|passwort|kennwort)\b\s*[:=]\s*\S+"),
    re.compile(r"(?i)\b(?:api[ _-]?key|secret|token)\b\s*[:=]\s*\S+"),
    re.compile(r"(?i)\b(?:pin|tan)\b[^\n]{0,40}\n?\s*\d{4,}"),
    re.compile(r"(?i)\b(?:anmeldename|benutzername)\b[^\n]{0,40}\n?\s*\S+"),
    re.compile(r"(?i)\b(?:seed phrase|mnemonic|recovery phrase)\b"),
    re.compile(r"(?i)\b(?:IBAN|BIC|Kreditkarte|card number)\b"),
)


def contains_sensitive(text: str) -> bool:
    """Conservative credential check applied before chunks are stored."""
    if not text:
        return False
    return any(pattern.search(text) for pattern in SENSITIVE_PATTERNS)


@dataclass
class Extraction:
    text: str
    extractor: str
    ocr: bool = False
    notes: list[str] = field(default_factory=list)


def extract_file(path: str, ext: str, size: int, cfg: AISettings) -> Extraction:
    """Extract searchable text and metadata from one regular file."""
    os.makedirs(cfg.tmp_dir, exist_ok=True)
    ext = ext.lower().lstrip(".")

    if size > cfg.max_file_bytes and ext not in MEDIA_EXTS and ext not in SQLITE_EXTS:
        raise ValueError(
            "file is %d bytes, above AI_MAX_FILE_BYTES=%d"
            % (size, cfg.max_file_bytes)
        )

    if ext in TEXT_EXTS or ext == "":
        text = read_text_file(path, cfg)
        if text is None:
            raise ValueError("binary or unreadable text file")
        return _finish(text, "text", cfg)

    if ext in HTML_EXTS or ext == "svg":
        return _finish(_html_file(path, cfg), "html", cfg)

    if ext in PDF_EXTS:
        return _pdf(path, cfg)

    if ext in OFFICE_EXTS:
        return _office(path, ext, cfg)

    if ext in IMAGE_EXTS:
        return _image(path, ext, cfg)

    if ext in MEDIA_EXTS:
        return _media(path, cfg)

    if ext in MAIL_EXTS:
        return _mail(path, ext, cfg)

    if ext in ARCHIVE_EXTS:
        return _archive(path, ext, cfg)

    if ext in SQLITE_EXTS:
        return _sqlite(path, cfg)

    # Unknown extension: only take it if it really looks like text.
    text = read_text_file(path, cfg)
    if text is not None:
        return _finish(text, "text", cfg)
    raise ValueError("unsupported binary format: %s" % (ext or "no extension"))


def _finish(
    text: str,
    extractor: str,
    cfg: AISettings,
    ocr: bool = False,
    notes: Optional[list[str]] = None,
) -> Extraction:
    text = text.replace("\x00", "")
    text = re.sub(r"\r\n?", "\n", text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{4,}", "\n\n\n", text).strip()
    notes = list(notes or [])
    if len(text) > cfg.max_text_chars:
        text = text[: cfg.max_text_chars]
        notes.append("truncated to AI_MAX_TEXT_CHARS")
    return Extraction(text=text, extractor=extractor, ocr=ocr, notes=notes)


def _looks_binary(data: bytes) -> bool:
    if not data:
        return False
    if b"\x00" in data[:8192]:
        return True
    sample = data[:8192]
    control = sum(
        1 for byte in sample
        if byte < 9 or (13 < byte < 32)
    )
    return control / max(len(sample), 1) > 0.30


def _decode(data: bytes) -> str:
    if not data:
        return ""
    probe = data[:262144]
    encoding = "utf-8"
    try:
        from charset_normalizer import from_bytes

        best = from_bytes(probe).best()
        if best is not None and best.encoding:
            encoding = best.encoding
    except Exception:  # noqa: BLE001 - fall back to UTF-8
        pass
    try:
        return data.decode(encoding, errors="replace")
    except LookupError:
        return data.decode("utf-8", errors="replace")


def _read_bytes(path: str, limit: int) -> bytes:
    with open(path, "rb") as handle:
        return handle.read(limit)


def read_text_file(
    path: str, cfg: AISettings, limit_bytes: Optional[int] = None
) -> Optional[str]:
    data = _read_bytes(path, limit_bytes or cfg.max_file_bytes)
    if _looks_binary(data):
        return None
    return _decode(data)


def _html_text(markup: bytes) -> str:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(markup, "html.parser")
    for tag in soup(["script", "style", "noscript", "template"]):
        tag.decompose()
    return soup.get_text("\n")


def _html_file(path: str, cfg: AISettings) -> str:
    return _html_text(_read_bytes(path, cfg.max_file_bytes))


def _run(argv: list[str], timeout: int) -> subprocess.CompletedProcess:
    return subprocess.run(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
    )


def _which(name: str) -> bool:
    return shutil.which(name) is not None


def _pdf(path: str, cfg: AISettings) -> Extraction:
    pages = None
    if _which("pdfinfo"):
        try:
            info = _run(["pdfinfo", path], 30)
            for line in info.stdout.decode("utf-8", "replace").splitlines():
                if line.lower().startswith("pages:"):
                    pages = int(line.split(":", 1)[1].strip())
                    break
        except Exception:  # noqa: BLE001 - OCR is optional
            pages = None

    text = ""
    notes: list[str] = []
    if _which("pdftotext"):
        try:
            result = _run(
                ["pdftotext", "-layout", "-enc", "UTF-8", path, "-"],
                cfg.pdf_timeout,
            )
            text = result.stdout.decode("utf-8", "replace")
        except subprocess.TimeoutExpired:
            notes.append("pdftotext timed out")
        except Exception as exc:  # noqa: BLE001
            notes.append("pdftotext failed: %s" % exc)
    else:
        notes.append("poppler-utils not installed")

    ocr_used = False
    if cfg.ocr and pages:
        alnum = sum(ch.isalnum() for ch in text)
        ratio = alnum / max(len(text.strip()), 1)
        if len(text.strip()) < max(200, pages * cfg.ocr_min_chars) or ratio < 0.20:
            ocr_text, used, ocr_notes = _ocr_pdf(path, pages, cfg)
            notes.extend(ocr_notes)
            if ocr_text.strip():
                text = (text + "\n\n" + ocr_text).strip()
                ocr_used = used
    return _finish(
        text,
        "pdf+ocr" if ocr_used else "pdf",
        cfg,
        ocr=ocr_used,
        notes=notes,
    )


def _ocr_pdf(path: str, pages: int, cfg: AISettings):
    if not _which("pdftoppm"):
        return "", False, ["pdftoppm not installed"]
    if cfg.ocr_provider == "tesseract" and not _which("tesseract"):
        return "", False, ["tesseract not installed"]
    limit = min(pages, cfg.ocr_max_pages)
    parts: list[str] = []
    notes: list[str] = []
    used = False
    with tempfile.TemporaryDirectory(dir=cfg.tmp_dir) as tmp:
        prefix = os.path.join(tmp, "page")
        for page in range(1, limit + 1):
            try:
                render = _run(
                    [
                        "pdftoppm", "-f", str(page), "-l", str(page),
                        "-r", "200", "-png", "-singlefile", path, prefix,
                    ],
                    cfg.pdf_timeout,
                )
            except subprocess.TimeoutExpired:
                notes.append("OCR render timed out on page %d" % page)
                break
            image_path = prefix + ".png"
            if render.returncode != 0 or not os.path.exists(image_path):
                notes.append("OCR render failed on page %d" % page)
                break
            page_text = _tesseract(image_path, cfg)
            if page_text:
                parts.append("\n\n--- page %d OCR ---\n%s" % (page, page_text))
                used = True
            try:
                os.unlink(image_path)
            except OSError:
                pass
    if pages > limit:
        notes.append("OCR limited to %d of %d pages" % (limit, pages))
    return "\n".join(parts), used, notes


def _ocr_lab(path: str, cfg: AISettings) -> str:
    """Send one rendered page to OCR Lab, read-only and loopback by default."""
    try:
        with open(path, "rb") as handle:
            data = handle.read()
        if not data or len(data) > 40 * 1024 * 1024:
            return ""
        payload = json.dumps(
            {
                "engine": cfg.ocr_lab_engine,
                "imageBase64": base64.b64encode(data).decode("ascii"),
                "mime": "image/png" if path.lower().endswith(".png") else "image/jpeg",
            }
        ).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if cfg.ocr_lab_token:
            headers["Authorization"] = "Bearer " + cfg.ocr_lab_token
        request = urllib.request.Request(
            cfg.ocr_lab_url + "/api/ocr",
            data=payload,
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=cfg.ocr_lab_timeout) as response:
            body = json.loads(response.read().decode("utf-8"))
        text = body.get("text")
        return text if isinstance(text, str) else ""
    except Exception:  # noqa: BLE001 - the lab is optional; fall back below
        return ""


def _tesseract(path: str, cfg: AISettings) -> str:
    if cfg.ocr_provider == "ocrlab":
        text = _ocr_lab(path, cfg)
        if text.strip():
            return text
        if not cfg.ocr_lab_fallback:
            return ""
    for langs in (cfg.ocr_langs, "eng"):
        try:
            result = _run(
                ["tesseract", path, "stdout", "-l", langs, "--psm", "3"],
                cfg.ocr_timeout,
            )
            if result.returncode == 0:
                return result.stdout.decode("utf-8", "replace")
        except subprocess.TimeoutExpired:
            return ""
        except Exception:  # noqa: BLE001
            continue
    return ""


def _office(path: str, ext: str, cfg: AISettings) -> Extraction:
    if ext == "docx":
        return _finish(_docx(path), "docx", cfg)
    if ext in {"xlsx", "xlsm"}:
        return _finish(_xlsx(path, cfg), ext, cfg)
    if ext == "pptx":
        return _finish(_pptx(path), "pptx", cfg)
    if ext in {"odt", "ods", "odp"}:
        return _finish(_odf(path), ext, cfg)
    if ext == "rtf":
        return _finish(_rtf(path, cfg), "rtf", cfg)
    raise ValueError("unsupported office format: %s" % ext)


def _docx(path: str) -> str:
    from docx import Document

    document = Document(path)
    parts = [paragraph.text for paragraph in document.paragraphs]
    for table in document.tables:
        for row in table.rows:
            parts.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def _xlsx(path: str, cfg: AISettings) -> str:
    from openpyxl import load_workbook

    workbook = load_workbook(path, read_only=True, data_only=True)
    parts: list[str] = []
    try:
        for sheet in workbook.worksheets:
            parts.append("\n## sheet: %s" % sheet.title)
            for index, row in enumerate(sheet.iter_rows(values_only=True)):
                if index >= cfg.sheet_max_rows:
                    parts.append("... sheet truncated")
                    break
                values = [
                    "" if value is None else str(value)
                    for value in row[: cfg.sheet_max_cols]
                ]
                if any(values):
                    parts.append(" | ".join(values))
    finally:
        workbook.close()
    return "\n".join(parts)


def _pptx(path: str) -> str:
    from pptx import Presentation

    presentation = Presentation(path)
    parts: list[str] = []
    for number, slide in enumerate(presentation.slides, start=1):
        parts.append("\n## slide %d" % number)
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                parts.append(shape.text)
            if getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    parts.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(parts)


def _odf(path: str) -> str:
    from xml.etree import ElementTree

    with zipfile.ZipFile(path) as archive:
        try:
            data = archive.read("content.xml")
        except KeyError:
            return ""
    root = ElementTree.fromstring(data)
    return "\n".join(
        text.strip() for text in root.itertext() if text and text.strip()
    )


def _rtf(path: str, cfg: AISettings) -> str:
    raw = _decode(_read_bytes(path, cfg.max_file_bytes))
    raw = re.sub(r"\\'[0-9a-fA-F]{2}", " ", raw)
    raw = re.sub(r"\\[a-zA-Z]+-?\d* ?", " ", raw)
    raw = raw.replace("{", " ").replace("}", " ")
    return raw


def _exif_text(image) -> list[str]:
    try:
        from PIL.ExifTags import TAGS
    except Exception:  # noqa: BLE001
        return []
    lines: list[str] = []
    try:
        exif = image.getexif()
        for tag_id, value in exif.items():
            name = TAGS.get(tag_id, str(tag_id))
            if isinstance(value, bytes):
                try:
                    value = value.decode("utf-8", "replace")
                except Exception:  # noqa: BLE001
                    continue
            text = str(value).strip()
            if text and len(text) < 2000:
                lines.append("%s: %s" % (name, text))
    except Exception:  # noqa: BLE001
        pass
    return lines


def _image(path: str, ext: str, cfg: AISettings) -> Extraction:
    if ext == "svg":
        return _finish(_html_text(_read_bytes(path, cfg.max_file_bytes)), "svg", cfg)
    from PIL import Image

    parts: list[str] = []
    notes: list[str] = []
    ocr_used = False
    with Image.open(path) as image:
        width, height = image.size
        parts.append("image: %dx%d %s" % (width, height, image.mode))
        parts.extend(_exif_text(image))
        if cfg.ocr and cfg.ocr_images and width * height <= cfg.ocr_image_max_pixels:
            text = _tesseract(path, cfg)
            if text.strip():
                parts.append("\n--- OCR ---\n" + text)
                ocr_used = True
        elif cfg.ocr and not cfg.ocr_images:
            notes.append("image OCR disabled by AI_OCR_IMAGES")
        elif cfg.ocr:
            notes.append("image too large for OCR")
    return _finish(
        "\n".join(parts), "image+ocr" if ocr_used else "image", cfg,
        ocr=ocr_used, notes=notes,
    )


def _media(path: str, cfg: AISettings) -> Extraction:
    if not _which("ffprobe"):
        raise ValueError("ffprobe not installed")
    result = _run(
        [
            "ffprobe", "-v", "error", "-print_format", "json",
            "-show_format", "-show_streams", path,
        ],
        cfg.ffprobe_timeout,
    )
    if result.returncode != 0:
        raise ValueError("ffprobe failed: %s" %
                         result.stderr.decode("utf-8", "replace")[:300])
    data = json.loads(result.stdout.decode("utf-8", "replace"))
    parts = ["media: %s" % os.path.basename(path)]
    fmt = data.get("format", {})
    for key in ("format_name", "format_long_name", "duration", "bit_rate", "size"):
        if fmt.get(key):
            parts.append("%s: %s" % (key, fmt[key]))
    for key, value in (fmt.get("tags") or {}).items():
        parts.append("tag %s: %s" % (key, value))
    for index, stream in enumerate(data.get("streams", [])):
        kind = stream.get("codec_type", "stream")
        details = [
            "%s: %s" % ("codec", stream.get("codec_name", "?")),
        ]
        for key in (
            "width", "height", "sample_rate", "channels", "channel_layout",
            "duration", "bit_rate", "display_aspect_ratio",
        ):
            if stream.get(key):
                details.append("%s=%s" % (key, stream[key]))
        for key, value in (stream.get("tags") or {}).items():
            details.append("tag %s=%s" % (key, value))
        parts.append("stream %d (%s): %s" % (index, kind, ", ".join(details)))
    return _finish("\n".join(parts), "media", cfg)


def _mail(path: str, ext: str, cfg: AISettings) -> Extraction:
    if ext == "eml":
        with open(path, "rb") as handle:
            message = email.message_from_binary_file(
                handle, policy=email.policy.default
            )
        return _finish(_message_text(message), "eml", cfg)

    box = mailbox.mbox(path, create=False)
    parts: list[str] = []
    try:
        for index, message in enumerate(box):
            if index >= cfg.mail_max:
                parts.append("... mailbox truncated")
                break
            parts.append("\n===== message %d =====" % (index + 1))
            parts.append(_message_text(message))
    finally:
        box.close()
    return _finish("\n".join(parts), "mbox", cfg)


def _message_text(message) -> str:
    parts: list[str] = []
    for header in ("From", "To", "Cc", "Date", "Subject"):
        value = message.get(header)
        if value:
            parts.append("%s: %s" % (header, str(value)))
    body_parts: list[str] = []
    if message.is_multipart():
        for part in message.walk():
            if part.get_content_maintype() == "multipart":
                continue
            filename = part.get_filename()
            if filename:
                body_parts.append("attachment: %s" % filename)
                continue
            payload = part.get_payload(decode=True)
            if payload is None:
                continue
            charset = part.get_content_charset() or "utf-8"
            try:
                text = payload.decode(charset, errors="replace")
            except LookupError:
                text = payload.decode("utf-8", errors="replace")
            if part.get_content_type() == "text/html":
                text = _html_text(text.encode("utf-8", "replace"))
            body_parts.append(text)
    else:
        payload = message.get_payload(decode=True)
        if payload:
            charset = message.get_content_charset() or "utf-8"
            try:
                text = payload.decode(charset, errors="replace")
            except LookupError:
                text = payload.decode("utf-8", errors="replace")
            if message.get_content_type() == "text/html":
                text = _html_text(text.encode("utf-8", "replace"))
            body_parts.append(text)
    return "\n".join(parts + body_parts)


def _archive_supported(name: str) -> bool:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    return ext in TEXT_EXTS | HTML_EXTS | {"json", "csv", "xml"}


def _archive(path: str, ext: str, cfg: AISettings) -> Extraction:
    parts = ["archive: %s" % os.path.basename(path)]
    notes: list[str] = []
    total = 0
    entries = 0
    try:
        for name, size, data in _archive_entries(path, ext, cfg):
            entries += 1
            if entries > cfg.archive_max_entries:
                parts.append("... archive entry list truncated")
                notes.append("archive entry limit reached")
                break
            parts.append("\n=== %s (%d bytes) ===" % (name, size))
            if data is None:
                continue
            if total + len(data) > cfg.archive_max_bytes:
                notes.append("archive text extracted up to AI_ARCHIVE_MAX_BYTES")
                continue
            total += len(data)
            text = _archive_text(name, data, cfg)
            if text:
                parts.append(text)
    except Exception as exc:  # noqa: BLE001
        notes.append("archive read error: %s" % exc)
    return _finish("\n".join(parts), "archive", cfg, notes=notes)


def _archive_text(name: str, data: bytes, cfg: AISettings) -> str:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext in HTML_EXTS:
        return _html_text(data)
    if ext in TEXT_EXTS:
        if _looks_binary(data):
            return ""
        return _decode(data)
    return ""


def _archive_entries(path: str, ext: str, cfg: AISettings):
    if ext == "zip":
        with zipfile.ZipFile(path) as archive:
            for info in archive.infolist():
                if info.is_dir():
                    yield info.filename, 0, None
                elif info.flag_bits & 0x1:
                    yield info.filename, info.file_size, None
                elif info.file_size <= cfg.archive_max_entry:
                    yield info.filename, info.file_size, archive.read(info)
                else:
                    yield info.filename, info.file_size, None
        return

    if ext in {"tar", "tgz", "tbz2", "txz", "gz", "bz2", "xz"}:
        mode = "r:*"
        with tarfile.open(path, mode) as archive:
            for member in archive:
                if member.isdir():
                    yield member.name, 0, None
                    continue
                if not member.isfile():
                    continue
                if member.size <= cfg.archive_max_entry:
                    handle = archive.extractfile(member)
                    data = handle.read() if handle else None
                    yield member.name, member.size, data
                else:
                    yield member.name, member.size, None
        return

    if ext == "7z":
        import py7zr

        with py7zr.SevenZipFile(path) as archive:
            infos = archive.list()
            for info in infos[: cfg.archive_max_entries]:
                size = getattr(info, "uncompressed", 0) or 0
                if info.is_directory:
                    yield info.filename, 0, None
                elif size <= cfg.archive_max_entry and _archive_supported(info.filename):
                    try:
                        data = archive.read(targets=[info.filename])
                        payload = data.get(info.filename)
                        raw = payload.read() if payload is not None else None
                    except Exception:  # noqa: BLE001
                        raw = None
                    yield info.filename, size, raw
                else:
                    yield info.filename, size, None
        return

    raise ValueError("unsupported archive format: %s" % ext)


def _sqlite(path: str, cfg: AISettings) -> Extraction:
    uri = Path(os.path.abspath(path)).as_uri() + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=5)
    try:
        con.execute("PRAGMA query_only=1")
        tables = con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name"
        ).fetchall()
        parts = ["sqlite: %s" % os.path.basename(path)]
        for (table,) in tables[:500]:
            columns = con.execute(
                "PRAGMA table_info(%s)" % _quote_ident(table)
            ).fetchall()
            parts.append(
                "table %s: %s" % (
                    table,
                    ", ".join(
                        "%s %s" % (column[1], column[2]) for column in columns
                    ),
                )
            )
    finally:
        con.close()
    return _finish("\n".join(parts), "sqlite", cfg)


def _quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'
