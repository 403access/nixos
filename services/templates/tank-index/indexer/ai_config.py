"""Configuration shared by the AI extractor, embedder and HTTP API."""

from __future__ import annotations

import os
from dataclasses import dataclass


def _bool(name: str, default: bool) -> bool:
    value = os.environ.get(name)
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, str(default)))
    except ValueError:
        return default


def _float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, str(default)))
    except ValueError:
        return default


SENSITIVE_EXCLUDES = (
    "Credentials", "credentials", ".ssh", ".gnupg", ".aws", ".kube",
    ".docker", "keychains", "Keychain", "Passwords", "passwords",
    "Wallets", "wallets", "id_rsa", "id_ed25519", ".env", ".netrc",
    ".pgpass", "Zugänge", "Zugang", "Passwort", "Passwörter", "Kennwort",
    "Mine", "hashnest", "hashnest.txt", "card.txt",
)

GENERATED_EXCLUDES = (
    "node_modules", ".git", ".svn", ".hg", ".bzr", "target", "dist",
    "build", "out", ".next", ".nuxt", ".svelte-kit", ".parcel-cache",
    ".turbo", ".cache", "__pycache__", ".pytest_cache", ".mypy_cache",
    ".ruff_cache", ".tox", ".venv", "venv", "env", ".gradle", ".idea",
    ".vs", "DerivedData", "Pods", "Carthage", ".terraform", ".serverless",
    "coverage", ".nyc_output", ".yarn", "bower_components",
)


@dataclass(frozen=True)
class AISettings:
    enabled: bool
    extract: bool
    embed: bool
    ocr: bool
    sensitive_filter: bool
    model: str
    dim: int
    tmp_dir: str
    exclude_names: tuple
    exclude_paths: tuple
    generated_excluded: bool
    chunk_chars: int
    chunk_overlap: int
    max_chunks: int
    max_text_chars: int
    max_file_bytes: int
    extract_batch: int
    embed_batch: int
    extract_pause: float
    embed_pause: float
    max_attempts: int
    error_backoff: int
    ocr_provider: str
    ocr_lab_url: str
    ocr_lab_engine: str
    ocr_lab_token: str
    ocr_lab_timeout: int
    ocr_lab_fallback: bool
    ocr_langs: str
    ocr_images: bool
    ocr_max_pages: int
    ocr_min_chars: int
    ocr_timeout: int
    ocr_image_max_pixels: int
    pdf_timeout: int
    ffprobe_timeout: int
    archive_max_entries: int
    archive_max_bytes: int
    archive_max_entry: int
    sheet_max_rows: int
    sheet_max_cols: int
    mail_max: int
    snippet_chars: int
    fts_candidates: int
    vec_candidates: int
    rrf_k: int
    coverage_cache_seconds: int
    hardlink_dedupe: bool
    report: bool
    report_interval: int
    report_path: str


def from_env() -> AISettings:
    return AISettings(
        enabled=_bool("AI_ENABLE", True),
        extract=_bool("AI_EXTRACT", True),
        embed=_bool("AI_EMBED", True),
        # The user asked for "everything possible"; OCR is the slowest phase
        # and can be disabled with AI_OCR=0 without disabling extraction.
        ocr=_bool("AI_OCR", True),
        sensitive_filter=_bool("AI_SENSITIVE_FILTER", True),
        model=os.environ.get(
            "AI_MODEL",
            "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
        ),
        dim=_int("AI_DIM", 384),
        tmp_dir=os.environ.get("AI_TMP_DIR", "/data/tmp"),
        exclude_names=tuple(
            dict.fromkeys(
                (SENSITIVE_EXCLUDES if _bool("AI_EXCLUDE_SENSITIVE", True) else ())
                + (GENERATED_EXCLUDES if _bool("AI_EXCLUDE_GENERATED", True) else ())
                + tuple(
                    name.strip()
                    for name in os.environ.get("AI_EXCLUDE_NAMES", "").split(",")
                    if name.strip()
                )
            )
        ),
        exclude_paths=tuple(
            path.strip().strip("/")
            for path in os.environ.get("AI_EXCLUDE_PATHS", "").split(",")
            if path.strip().strip("/")
        ),
        generated_excluded=_bool("AI_EXCLUDE_GENERATED", True),
        chunk_chars=_int("AI_CHUNK_CHARS", 1200),
        chunk_overlap=_int("AI_CHUNK_OVERLAP", 200),
        max_chunks=_int("AI_MAX_CHUNKS", 500),
        max_text_chars=_int("AI_MAX_TEXT_CHARS", 2_000_000),
        max_file_bytes=_int("AI_MAX_FILE_BYTES", 100 * 1024 * 1024),
        extract_batch=_int("AI_EXTRACT_BATCH", 8),
        embed_batch=_int("AI_EMBED_BATCH", 32),
        extract_pause=_float("AI_EXTRACT_PAUSE", 0.0),
        embed_pause=_float("AI_EMBED_PAUSE", 0.0),
        max_attempts=_int("AI_MAX_ATTEMPTS", 3),
        error_backoff=_int("AI_ERROR_BACKOFF", 3600),
        # ``tesseract`` keeps the historical behaviour. ``ocrlab`` sends each
        # rendered page to the local OCR Lab HTTP endpoint and falls back to
        # Tesseract when the lab is unreachable, so an index pass cannot depend
        # on the experiment service being up.
        ocr_provider=os.environ.get("AI_OCR_PROVIDER", "tesseract").strip().lower(),
        ocr_lab_url=os.environ.get("AI_OCR_URL", "http://ocr-lab:8790").rstrip("/"),
        ocr_lab_engine=os.environ.get("AI_OCR_ENGINE", "tesseract"),
        ocr_lab_token=os.environ.get("AI_OCR_TOKEN", ""),
        ocr_lab_timeout=_int("AI_OCR_LAB_TIMEOUT", 300),
        ocr_lab_fallback=_bool("AI_OCR_LAB_FALLBACK", True),
        ocr_langs=os.environ.get("AI_OCR_LANGS", "eng+deu"),
        ocr_images=_bool("AI_OCR_IMAGES", True),
        ocr_max_pages=_int("AI_OCR_MAX_PAGES", 25),
        ocr_min_chars=_int("AI_OCR_MIN_CHARS", 40),
        ocr_timeout=_int("AI_OCR_TIMEOUT", 120),
        ocr_image_max_pixels=_int("AI_OCR_IMAGE_MAX_PIXELS", 40_000_000),
        pdf_timeout=_int("AI_PDF_TIMEOUT", 180),
        ffprobe_timeout=_int("AI_FFPROBE_TIMEOUT", 30),
        archive_max_entries=_int("AI_ARCHIVE_MAX_ENTRIES", 5000),
        archive_max_bytes=_int("AI_ARCHIVE_MAX_BYTES", 20 * 1024 * 1024),
        archive_max_entry=_int("AI_ARCHIVE_MAX_ENTRY", 5 * 1024 * 1024),
        sheet_max_rows=_int("AI_SHEET_MAX_ROWS", 5000),
        sheet_max_cols=_int("AI_SHEET_MAX_COLS", 100),
        mail_max=_int("AI_MAIL_MAX", 50),
        snippet_chars=_int("AI_SNIPPET_CHARS", 400),
        fts_candidates=_int("AI_FTS_CANDIDATES", 100),
        vec_candidates=_int("AI_VEC_CANDIDATES", 100),
        rrf_k=_int("AI_RRF_K", 60),
        coverage_cache_seconds=_int("AI_COVERAGE_CACHE_SECONDS", 300),
        hardlink_dedupe=_bool("AI_HARDLINK_DEDUPE", True),
        report=_bool("AI_REPORT", True),
        report_interval=_int("AI_REPORT_INTERVAL", 300),
        report_path=os.environ.get("AI_REPORT_PATH", "/data/report.db"),
    )
