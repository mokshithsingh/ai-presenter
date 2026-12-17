"""Stage 3a: read source documents and split them into chunks for retrieval.

Every format goes through one reader, markitdown, which turns the file into Markdown text.
Three kinds of files get extra help:
  * PDF: read page by page with pypdfium2 (already needed to render slides), so each chunk
    keeps its page number. Pages with no text layer (scans) are sent to Qwen3-VL to transcribe.
  * Images (PNG, JPG, ...): Qwen3-VL transcribes the text and describes charts and diagrams.
  * Old or OpenDocument office files (DOC, ODT, RTF, PPT, ODP, ODS): LibreOffice converts them
    to DOCX/PPTX/XLSX first, then markitdown reads the result.
Anything else is refused with a clear message instead of being read as garbage text.
"""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# Read directly by markitdown.
MARKITDOWN_EXT = {
    ".docx", ".pptx", ".xlsx", ".xls",                     # Office
    ".csv", ".tsv", ".json", ".jsonl", ".xml", ".yaml", ".yml",  # data
    ".html", ".htm", ".epub", ".ipynb",                    # web, e-books, notebooks
    ".md", ".markdown", ".txt", ".rst", ".text",           # plain text
}
PDF_EXT = {".pdf"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff"}
# Converted with LibreOffice first: source extension -> (target format, apt package with the filter)
LIBREOFFICE_EXT = {
    ".doc": ("docx", "libreoffice-writer"), ".odt": ("docx", "libreoffice-writer"),
    ".rtf": ("docx", "libreoffice-writer"),
    ".ppt": ("pptx", "libreoffice-impress"), ".odp": ("pptx", "libreoffice-impress"),
    ".ods": ("xlsx", "libreoffice-calc"),
}
DOC_EXT = MARKITDOWN_EXT | PDF_EXT | IMAGE_EXT | set(LIBREOFFICE_EXT)

# A PDF page with fewer characters than this is treated as a scan and sent to Qwen3-VL.
SCANNED_PAGE_CHARS = 25

VL_PROMPT = """This image comes from a source document for a presentation. Write its content as plain text
for a search index:
- First transcribe all readable text exactly, in reading order. Keep headings on their own lines.
- Then, for each chart, table, diagram or photo, describe what it shows, copying every number exactly.
- In a table of contents or index, skip the dot leaders: write each entry once as "Title - page".
Never repeat a line, never invent anything that is not visible. No preamble."""
# Per image: a full text page is ~600-900 tokens, so this leaves room but stops a runaway loop early.
VL_MAX_TOKENS = 1500
# Discourages the model from repeating the same token (dot leaders, ruled lines) until the cap.
VL_SAMPLING = {"frequency_penalty": 0.5}


class UnsupportedDocument(Exception):
    pass


def _supported_list() -> str:
    return ", ".join(sorted(e.lstrip(".").upper() for e in DOC_EXT))


# ---- Qwen3-VL for images and scanned pages ----------------------------------------
class Vision:
    """Describes images with Qwen3-VL through LM Studio. Loads the model on first use only."""

    def __init__(self, cfg, lm):
        self.cfg, self.lm = cfg, lm
        self.model: str | None = None
        self.disabled = lm is None
        self.used = False

    def read(self, img, label: str) -> str | None:
        if self.disabled:
            return None
        if self.model is None:
            try:
                self.model = self.lm.ensure("vl", self.cfg.vl_context)
            except SystemExit as e:  # manual model management and Qwen3-VL isn't loaded
                print(f"  [warn] images and scanned pages are skipped: {e}")
                self.disabled = True
                return None
        from .describe import _pil_url

        msgs = [{"role": "user", "content": [
            {"type": "text", "text": VL_PROMPT},
            {"type": "image_url", "image_url": {"url": _pil_url(img, self.cfg.vl_max_side)}}]}]
        r = self.lm.chat(self.model, msgs, max_tokens=VL_MAX_TOKENS, temperature=0.1, extra=VL_SAMPLING)
        self.used = True
        cut = " (hit the token cap, may be incomplete)" if r.finish_reason == "length" else ""
        print(f"    {label}: read with Qwen3-VL in {r.seconds:.1f}s{cut}")
        return r.text.strip() or None


# ---- Markdown -> blocks {text, page, heading(bool)} --------------------------------
_SLIDE_MARK = re.compile(r"<!--\s*Slide number:\s*(\d+)\s*-->")


def _alt_text(m: re.Match) -> str:
    alt = m.group(1).strip()
    # "image.png", "Picture 3" and similar placeholders say nothing about the image.
    if re.fullmatch(r"[\w\-. ]+\.(png|jpe?g|gif|bmp|svg|webp|emf|wmf|tiff?)|(image|picture|graphic)\s*\d*", alt, re.I):
        return ""
    return alt


# Table-of-contents leaders and ruled lines: 4+ dots or middle dots (spaced or not), 2+ ellipsis
# characters, 4+ underscores or 4+ dashes. Each kind on its own, so "flt_..." or "..." stay as written.
_LEADER = re.compile(r"[ \t]*(?:(?:[.\u00b7][ \t]*){4,}|\u2026{2,}|_{4,}|[-\u2013\u2014]{4,})[ \t]*")
# Code that markitdown may emit: fenced blocks and `inline spans`. Escapes inside them are left alone.
_CODE = re.compile(r"```.*?```|~~~.*?~~~|`[^`\n]*`", re.S)


def collapse_leaders(text: str) -> str:
    """'1. Overview . . . . . . 3' -> '1. Overview 3'. Markdown table rules are removed before this;
    a line of only dashes or equals signs is left alone (it may be a setext heading underline)."""
    return "\n".join(l if re.fullmatch(r"\s*[=-]{3,}\s*", l) else _LEADER.sub(" ", l)
                     for l in text.split("\n"))


def _unescape(text: str) -> str:
    """markitdown writes Q4_K_M as Q4\\_K\\_M. Undo that for _ and *, outside code."""
    out, last = [], 0
    for m in _CODE.finditer(text):
        out.append(re.sub(r"\\([_*])", r"\1", text[last:m.start()]))
        out.append(m.group(0))
        last = m.end()
    out.append(re.sub(r"\\([_*])", r"\1", text[last:]))
    return "".join(out)


def _clean_md(text: str) -> str:
    text = _unescape(text)
    text = re.sub(r"<!--(?!\s*Slide number:).*?-->", " ", text, flags=re.S)  # other HTML comments
    text = re.sub(r"!\[([^\]]*)\]\([^)]*\)", _alt_text, text)                     # images -> alt text
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)                        # links -> link text
    # table rules: drop the whole line, so the header row stays in the same paragraph as the rows
    text = re.sub(r"^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*(\n|$)", "", text, flags=re.M)
    text = collapse_leaders(text)
    return text.replace("\r\n", "\n").replace("\r", "\n")


def md_to_blocks(text: str, page: int | None = None) -> list[dict]:
    blocks = []
    for part in re.split(r"(<!--\s*Slide number:\s*\d+\s*-->)", _clean_md(text)):
        m = _SLIDE_MARK.fullmatch(part.strip())
        if m:
            page = int(m.group(1))
            continue
        for para in re.split(r"\n\s*\n", part):
            lines = [l for l in para.splitlines() if l.strip()]
            # A heading line ("# ..." or a setext underline) starts its own block.
            while lines and re.match(r"^#{1,6}\s", lines[0]):
                h = lines.pop(0).lstrip("#").strip()
                if h.rstrip(":").lower() == "notes":  # PPTX speaker notes: keep them in the slide
                    lines = ["Notes: " + " ".join(l.strip() for l in lines)] if lines else []
                    break
                if h:
                    blocks.append({"text": h, "page": page, "heading": True})
            if len(lines) == 2 and re.fullmatch(r"[=-]{3,}", lines[1].strip()):
                blocks.append({"text": lines[0].strip(), "page": page, "heading": True})
                continue
            if not lines:
                continue
            if lines[0].lstrip().startswith("|"):  # table: keep one row per line, drop empty rows
                rows = [l.strip() for l in lines if re.sub(r"[|\s]", "", l)]
                if len(rows) >= 2:  # header + rows; a lone "| ... |" line is read as text below
                    blocks.append({"text": "\n".join(rows), "page": page, "heading": False, "table": True})
                    continue
                body = " ".join(rows)
                if not body:
                    continue
            else:
                body = " ".join(l.strip() for l in lines)
            blocks.append({"text": body, "page": page, "heading": False})
    return blocks


# ---- readers ----------------------------------------------------------------------
_markitdown = None


def _md_convert(p: Path) -> str:
    global _markitdown
    if _markitdown is None:
        try:
            from markitdown import MarkItDown
        except ImportError:
            sys.exit("Reading documents needs markitdown:\n"
                     "  pip install 'markitdown[docx,pptx,xlsx,xls]' -c .torch-constraint.txt")
        _markitdown = MarkItDown()
    return _markitdown.convert_local(str(p)).text_content or ""


def _read_markitdown(p: Path, vision: Vision) -> list[dict]:
    return md_to_blocks(_md_convert(p))


def _read_pdf(p: Path, vision: Vision) -> list[dict]:
    import pypdfium2 as pdfium

    blocks, skipped = [], 0
    pdf = pdfium.PdfDocument(str(p))
    for i, page in enumerate(pdf, 1):
        text = page.get_textpage().get_text_range().replace("\r\n", "\n").replace("\r", "\n")
        if len(re.sub(r"\s", "", text)) < SCANNED_PAGE_CHARS:
            w_pt, _ = page.get_size()
            img = page.render(scale=1600 / w_pt).to_pil().convert("RGB")
            vl = vision.read(img, f"page {i} (no text layer)")
            if vl:
                blocks += md_to_blocks(vl, page=i)
            else:
                skipped += 1
            continue
        # PDF lines are hard-wrapped: join lines inside a paragraph, split on blank lines.
        for para in re.split(r"\n\s*\n", text):
            para = re.sub(r"-\n(?=[a-z])", "", para)
            para = collapse_leaders(re.sub(r"\s*\n\s*", " ", para)).strip()
            if para:
                blocks.append({"text": para, "page": i, "heading": False})
    if skipped:
        print(f"    [warn] {p.name}: {skipped} page(s) have no text layer and were not read "
              "(Qwen3-VL is not available)")
    return blocks


def _read_image(p: Path, vision: Vision) -> list[dict]:
    from PIL import Image

    if vision.disabled:
        print(f"    [warn] {p.name}: images need Qwen3-VL, which is not available; skipped")
        return []
    with Image.open(p) as im:
        im.seek(0)  # first frame of a GIF/TIFF
        text = vision.read(im.convert("RGB"), p.name)
    return md_to_blocks(text) if text else []


def _read_via_libreoffice(p: Path, vision: Vision) -> list[dict]:
    target, apt_pkg = LIBREOFFICE_EXT[p.suffix.lower()]
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        raise UnsupportedDocument(f"{p.suffix} files need LibreOffice: sudo apt install {apt_pkg}")
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run([soffice, "--headless", "--convert-to", target, "--outdir", tmp, str(p)],
                       capture_output=True, timeout=600)
        out = Path(tmp) / f"{p.stem}.{target}"
        if not out.exists():
            raise UnsupportedDocument(f"LibreOffice could not convert it to {target.upper()}. "
                                      f"Install its filter with: sudo apt install {apt_pkg}")
        return _read_markitdown(out, vision)


def _reader(p: Path):
    ext = p.suffix.lower()
    if ext in PDF_EXT:
        return _read_pdf
    if ext in IMAGE_EXT:
        return _read_image
    if ext in LIBREOFFICE_EXT:
        return _read_via_libreoffice
    if ext in MARKITDOWN_EXT:
        return _read_markitdown
    raise UnsupportedDocument(f"{p.name}: unsupported file type '{p.suffix or '(none)'}'. "
                              f"Supported: {_supported_list()}")


def find_docs(paths: list[Path]) -> list[Path]:
    files, skipped = [], []
    for p in paths:
        if p.is_dir():
            for f in sorted(p.rglob("*")):
                if not f.is_file() or f.name.startswith((".", "~$")):
                    continue
                (files if f.suffix.lower() in DOC_EXT else skipped).append(f)
        elif p.is_file():
            if p.suffix.lower() not in DOC_EXT:
                sys.exit(f"Cannot index {p}: unsupported file type '{p.suffix or '(none)'}'.\n"
                         f"Supported: {_supported_list()}")
            files.append(p)
        else:
            print(f"  [warn] {p} does not exist, skipped")
    for f in skipped:
        print(f"  [skip] {f}: unsupported file type")
    return files


# ---- chunking ------------------------------------------------------------------
def _split_long(text: str, max_words: int) -> list[str]:
    if len(text.split()) <= max_words:
        return [text]
    sents = re.split(r"(?<=[.!?])\s+|\n", text)
    out, cur = [], []
    for s in sents:
        if cur and len(" ".join(cur + [s]).split()) > max_words:
            out.append(" ".join(cur)); cur = []
        cur.append(s)
    if cur:
        out.append(" ".join(cur))
    # a single giant "sentence" (tables, lists without punctuation): hard split by words
    final = []
    for piece in out:
        w = piece.split()
        final += [" ".join(w[i:i + max_words]) for i in range(0, len(w), max_words)] if len(w) > max_words else [piece]
    return final


def chunk_blocks(blocks: list[dict], chunk_words: int, overlap_words: int) -> list[dict]:
    chunks = []
    heading = ""
    cur: list[str] = []
    cur_page = None

    def flush():
        nonlocal cur, cur_page
        if cur:
            chunks.append({"section": heading, "page": cur_page, "text": "\n".join(cur)})
            # carry over the tail as overlap
            tail, n = [], 0
            for para in reversed(cur):
                n += len(para.split())
                if n > overlap_words:
                    break
                tail.insert(0, para)
            cur = tail if tail != cur else []
            cur_page = None  # the next chunk takes the page of its first new block

    def add_table(b):
        """Rows stay on their own lines; every piece starts with the header row so it reads alone."""
        nonlocal cur, cur_page
        flush(); cur = []
        header, *rows = b["text"].split("\n")
        hw, piece = len(header.split()), []
        rows = [r for row in rows for r in _split_long(row, chunk_words - hw)] if rows else [""]
        for row in rows:
            if piece and hw + len(" ".join(piece + [row]).split()) > chunk_words:
                chunks.append({"section": heading, "page": b["page"], "text": "\n".join([header] + piece)})
                piece = []
            if row:
                piece.append(row)
        chunks.append({"section": heading, "page": b["page"], "text": "\n".join([header] + piece)})
        cur_page = None

    for b in blocks:
        if b.get("table"):
            add_table(b)
            continue
        if b["heading"] and len(b["text"].split()) <= 20:
            flush(); cur = []; cur_page = None
            heading = b["text"]
            continue
        for piece in _split_long(b["text"], chunk_words):
            if cur and len(" ".join(cur + [piece]).split()) > chunk_words:
                flush()
            if cur_page is None:
                cur_page = b["page"]
            cur.append(piece)
    flush()
    # drop chunks that are only overlap repeats of the previous one
    seen, uniq = set(), []
    for c in chunks:
        key = c["text"]
        if key not in seen and len(key.split()) >= 5 and len(re.findall(r"\w", key)) >= 20:
            seen.add(key); uniq.append(c)
    return uniq


def load_chunks(paths: list[Path], chunk_words: int, overlap_words: int, root: Path | None = None,
                cfg=None, lm=None) -> list[dict]:
    """Chunks from every document. With `cfg` and `lm` (an LMStudio), images and scanned PDF
    pages are read by Qwen3-VL; without them they are skipped with a warning."""
    vision = Vision(cfg, lm if cfg is not None else None)
    out = []
    for f in find_docs(paths):
        try:
            name = str(f.resolve().relative_to(root.resolve())) if root else f.name
        except ValueError:
            name = f.name
        try:
            blocks = _reader(f)(f, vision)
        except UnsupportedDocument as e:
            print(f"  [error] {name}: {e}")
            continue
        except Exception as e:  # noqa: BLE001
            print(f"  [warn] could not read {name}: {type(e).__name__}: {e}")
            continue
        chunks = chunk_blocks(blocks, chunk_words, overlap_words)
        for c in chunks:
            c["source"] = name
        print(f"  {name}: {len(blocks)} blocks -> {len(chunks)} chunks")
        out += chunks
    return out
