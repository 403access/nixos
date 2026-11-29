"""File type groups shared by metrics, coverage views and the SQL report."""

from __future__ import annotations

CATEGORY_NAMES = (
    "images",
    "videos",
    "music",
    "audio",
    "code",
    "documents",
    "data",
    "archives",
    "executables",
    "other",
)

EXTENSION_CATEGORIES = {
    "images": (
        "jpg", "jpeg", "jpe", "png", "gif", "bmp", "tif", "tiff", "webp",
        "heic", "heif", "avif", "svg", "ico", "icns", "raw", "cr2", "cr3",
        "nef", "arw", "dng", "orf", "rw2", "raf", "pef", "srw", "psd", "xcf",
        "ai", "eps", "jxl",
    ),
    "videos": (
        "mp4", "m4v", "mkv", "avi", "mov", "webm", "wmv", "flv", "mpg",
        "mpeg", "mpe", "mpv", "m2v", "mts", "m2ts", "3gp", "3g2",
        "vob", "ogv", "rm", "rmvb", "asf", "divx", "hevc", "av1",
    ),
    # Compressed music-library formats.  Folder context can move these to
    # "audio" when they live under Audio/Sounds/Recordings.
    "music": (
        "mp3", "flac", "m4a", "aac", "ogg", "oga", "opus", "wma", "ape",
        "wv", "alac", "mpc", "dsf", "dff", "mka",
    ),
    # Uncompressed or non-music audio, including voice and MIDI.
    "audio": (
        "wav", "aiff", "aif", "aifc", "caf", "au", "snd", "mid", "midi",
        "amr", "ac3", "dts", "m4b", "m4p", "ra", "voc", "8svx", "sf2",
    ),
    "code": (
        "py", "pyi", "js", "mjs", "cjs", "ts", "tsx", "jsx", "go", "rs",
        "c", "h", "cc", "cpp", "cxx", "hpp", "hxx", "java", "kt", "kts",
        "scala", "groovy", "sh", "bash", "zsh", "fish", "ps1", "psm1",
        "bat", "cmd", "sql", "nix", "lua", "rb", "php", "swift", "m", "mm",
        "cs", "fs", "fsx", "vb", "vue", "svelte", "astro", "graphql", "gql",
        "proto", "thrift", "tf", "tfvars", "hcl", "cmake", "mk", "gradle",
        "pl", "pm", "r", "rmd", "tex", "sty", "bib", "org", "adoc",
        "asciidoc", "diff", "patch", "asm", "s", "sln", "vcxproj",
        "csproj", "fsproj", "ipynb", "html", "htm", "css", "scss", "sass",
        "less", "wasm",
    ),
    "documents": (
        "pdf", "doc", "docx", "xls", "xlsx", "xlsm", "xlsb", "ppt", "pptx",
        "pps", "ppsx", "odt", "ods", "odp", "rtf", "epub", "mobi", "azw",
        "azw3", "txt", "text", "md", "markdown", "rst", "log", "eml",
        "mbox", "msg", "pages", "numbers", "key", "djvu", "texinfo",
    ),
    "data": (
        "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml",
        "ini", "cfg", "conf", "env", "properties", "xml", "xsd", "xsl",
        "plist", "sqlite", "sqlite3", "db", "parquet", "avro", "orc",
        "feather", "hdf5", "h5", "npz", "npy", "pkl", "pickle", "msgpack",
        "m3u", "m3u8", "pls",
    ),
    "archives": (
        "zip", "tar", "gz", "tgz", "bz2", "tbz2", "xz", "txz", "zst",
        "tzst", "7z", "rar", "lz", "lzma", "lz4", "cpio", "ar", "deb",
        "rpm", "cab",
    ),
    "executables": (
        "exe", "dll", "so", "dylib", "bin", "elf", "o", "a", "lib", "obj",
        "class", "jar", "war", "ear", "msi", "app", "appimage", "dmg",
        "pkg", "iso", "img", "vmdk", "vdi", "vhd", "vhdx", "qcow2", "ova",
        "ovf", "apk", "ipa", "pyc", "pyo", "beam", "sys", "drv",
    ),
}

EXT_TO_CATEGORY = {
    extension: category
    for category, extensions in EXTENSION_CATEGORIES.items()
    for extension in extensions
}

AUDIO_LIKE = set(EXTENSION_CATEGORIES["music"]) | set(
    EXTENSION_CATEGORIES["audio"]
)

MUSIC_DIR_TOKENS = ("music", "musik", "song", "album", "itunes", "spotify")
AUDIO_DIR_TOKENS = (
    "audio", "sound", "recording", "aufnahme", "voicememo", "voice memo",
    "podcast", "audiobook", "hörbuch", "hoerbuch",
)
VIDEO_DIR_TOKENS = (
    "movie", "video", "film", "bluray", "dvd", "serien", "series",
)
CODE_BASENAMES = {
    "dockerfile", "containerfile", "makefile", "gnumakefile", "cmakelists.txt",
    "justfile", "rakefile", "gemfile", "podfile", "build", "workspace",
    "procfile",
}
DOCUMENT_BASENAMES = {
    "readme", "license", "licence", "changelog", "authors", "notice",
    "copying",
}


def _ext(ext: str) -> str:
    return (ext or "").lower().lstrip(".")


def _path_parts(path: str) -> tuple[str, str]:
    normalized = (path or "").lower()
    return normalized.rsplit("/", 1)[-1], normalized


def category_for(ext: str, path: str = "") -> str:
    ext = _ext(ext)
    basename, normalized = _path_parts(path)
    if ext in AUDIO_LIKE:
        if any(token in normalized for token in MUSIC_DIR_TOKENS):
            return "music"
        if any(token in normalized for token in AUDIO_DIR_TOKENS):
            return "audio"
    if ext == "ts" and any(token in normalized for token in VIDEO_DIR_TOKENS):
        return "videos"
    if ext in EXT_TO_CATEGORY:
        return EXT_TO_CATEGORY[ext]
    if basename in CODE_BASENAMES:
        return "code"
    if basename in DOCUMENT_BASENAMES:
        return "documents"
    return "other"


def _quoted(values) -> str:
    return ",".join("'%s'" % value.replace("'", "''") for value in values)


def _path_has_any(path_column: str, tokens) -> str:
    expressions = []
    for token in tokens:
        escaped = token.replace("'", "''")
        expressions.append(
            "lower('/' || %s || '/') LIKE '%%/%s%%'" % (path_column, escaped)
        )
    return "(" + " OR ".join(expressions) + ")"


def sql_expression(ext_column: str = "f.ext", path_column: str = "f.path") -> str:
    """SQLite CASE expression mapping a row to a category name."""
    audio_like = _quoted(sorted(AUDIO_LIKE))
    clauses = [
        "WHEN %s IN (%s) AND %s THEN 'music'"
        % (ext_column, audio_like, _path_has_any(path_column, MUSIC_DIR_TOKENS)),
        "WHEN %s IN (%s) AND %s THEN 'audio'"
        % (ext_column, audio_like, _path_has_any(path_column, AUDIO_DIR_TOKENS)),
        "WHEN %s = 'ts' AND %s THEN 'videos'"
        % (ext_column, _path_has_any(path_column, VIDEO_DIR_TOKENS)),
    ]
    for category, extensions in EXTENSION_CATEGORIES.items():
        clauses.append(
            "WHEN %s IN (%s) THEN '%s'"
            % (ext_column, _quoted(extensions), category)
        )
    for name in sorted(CODE_BASENAMES):
        clauses.append(
            "WHEN lower(%s) = '%s' OR lower(%s) LIKE '%%/%s' THEN 'code'"
            % (path_column, name, path_column, name)
        )
    for name in sorted(DOCUMENT_BASENAMES):
        clauses.append(
            "WHEN lower(%s) = '%s' OR lower(%s) LIKE '%%/%s' THEN 'documents'"
            % (path_column, name, path_column, name)
        )
    return "CASE " + " ".join(clauses) + " ELSE 'other' END"
