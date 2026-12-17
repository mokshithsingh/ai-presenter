"""Stage 1: turn a deck (PDF, PPTX/ODP/KEY via LibreOffice, or a folder of images) into
slides/slide_001.png ... plus each slide's own text and speaker notes."""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path

from PIL import Image

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp"}
OFFICE_EXT = {".pptx", ".ppt", ".odp", ".key"}


def _natural(s: str):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def _clean(text: str) -> str:
    text = text.replace("\r", "\n").replace("\x00", "")
    text = re.sub(r"[ \t]+", " ", text)
    return re.sub(r"\n\s*\n+", "\n", text).strip()


def office_to_pdf(src: Path, workdir: Path) -> Path:
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        sys.exit("Converting PowerPoint/Keynote/ODP needs LibreOffice:\n"
                 "  sudo apt install libreoffice-impress\n"
                 "or export the deck to PDF yourself and pass the PDF with --deck.")
    workdir.mkdir(parents=True, exist_ok=True)
    print(f"  converting {src.name} to PDF with LibreOffice ...")
    subprocess.run([soffice, "--headless", "--convert-to", "pdf", "--outdir", str(workdir), str(src)],
                   check=True, capture_output=True, timeout=600)
    pdf = workdir / (src.stem + ".pdf")
    if not pdf.exists():
        sys.exit(f"LibreOffice did not produce {pdf}")
    return pdf


def pptx_text_and_notes(path: Path) -> list[tuple[str, str]]:
    """(slide text, speaker notes) for each slide that is not hidden."""
    from pptx import Presentation

    out = []
    for slide in Presentation(str(path)).slides:
        if slide._element.get("show") == "0":  # hidden slide; LibreOffice skips it too
            continue
        parts = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                parts.append(shape.text_frame.text)
            elif getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    parts.append(" | ".join(c.text for c in row.cells))
        notes = ""
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
            notes = slide.notes_slide.notes_text_frame.text
        out.append((_clean("\n".join(parts)), _clean(notes)))
    return out


def render_pdf(pdf: Path, slides_dir: Path, width: int) -> list[str]:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf))
    texts = []
    for i, page in enumerate(doc, 1):
        w_pt, _ = page.get_size()
        img = page.render(scale=width / w_pt).to_pil().convert("RGB")
        img.save(slides_dir / f"slide_{i:03d}.png", optimize=True)
        texts.append(_clean(page.get_textpage().get_text_range()))
        print(f"\r  rendered {i}/{len(doc)}", end="", flush=True)
    print()
    return texts


def render(deck: Path, out: Path, width: int) -> list[dict]:
    slides_dir = out / "slides"
    if slides_dir.exists():
        for old in slides_dir.glob("slide_*.png"):
            old.unlink()
    slides_dir.mkdir(parents=True, exist_ok=True)
    notes: list[str] = []
    office_texts: list[tuple[str, str]] | None = None

    if deck.is_dir():
        imgs = sorted([p for p in deck.iterdir() if p.suffix.lower() in IMAGE_EXT], key=lambda p: _natural(p.name))
        if not imgs:
            sys.exit(f"No images ({', '.join(sorted(IMAGE_EXT))}) found in {deck}")
        texts = []
        for i, p in enumerate(imgs, 1):
            img = Image.open(p).convert("RGB")
            if img.width > width:
                img = img.resize((width, round(img.height * width / img.width)), Image.LANCZOS)
            img.save(slides_dir / f"slide_{i:03d}.png", optimize=True)
            texts.append("")
    else:
        ext = deck.suffix.lower()
        if ext == ".pdf":
            pdf = deck
        elif ext in OFFICE_EXT:
            pdf = office_to_pdf(deck, out / "work")
            if ext == ".pptx":
                office_texts = pptx_text_and_notes(deck)
        else:
            sys.exit(f"Unsupported deck type {ext}. Use PDF, PPTX/PPT/ODP/KEY, or a folder of images.")
        texts = render_pdf(pdf, slides_dir, width)

    if office_texts is not None:
        if len(office_texts) == len(texts):
            texts = [t or texts[i] for i, (t, _) in enumerate(office_texts)]
            notes = [n for _, n in office_texts]
        else:
            print(f"  [warn] PPTX has {len(office_texts)} visible slides but the PDF has {len(texts)} pages; "
                  "speaker notes skipped, PDF text used.")

    slides = []
    for i, t in enumerate(texts, 1):
        slides.append({"n": i, "image": f"slides/slide_{i:03d}.png", "native_text": t,
                       "notes": notes[i - 1] if i - 1 < len(notes) else ""})
    return slides
