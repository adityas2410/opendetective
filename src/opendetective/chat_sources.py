"""Prepare selected evidence excerpts with locations in the imported original."""

import csv
import io
import json
from base64 import b64encode
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict
from uuid import UUID

from pypdf import PdfReader, PdfWriter
from pypdf.errors import PdfReadError


MEDIA_TYPES = {
    "pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg",
    "jpeg": "image/jpeg", "webp": "image/webp",
}
UNITS = {"txt": "line", "csv": "row", "pdf": "page"}


class ChatError(Exception):
    pass


class Evidence(TypedDict):
    id: str
    name: str
    format: str


class ReadRequest(TypedDict):
    id: str
    start: int
    end: int | None


class Excerpt(TypedDict):
    id: str
    start: int
    end: int


@dataclass
class ReadContent:
    excerpt: Excerpt
    block: dict | None


def location(format_: str, start: int, end: int) -> str | None:
    unit = UNITS.get(format_)
    if unit is None:
        return None
    return f"{unit} {start}" if start == end else f"{unit}s {start}–{end}"


def text_excerpt(path: Path, source: Evidence, spec: ReadRequest, include_content: bool) -> ReadContent:
    format_ = source["format"]
    start, end = spec["start"], spec["end"]
    lines: list[str] = []
    last = start - 1
    with path.open(encoding="utf-8-sig", newline="") as stream:
        if format_ == "csv":
            # Preserve record numbering even when a quoted CSV cell spans multiple lines.
            records = csv.reader(stream, strict=True)
        else:
            records = stream
        for number, record in enumerate(records, 1):
            if number < start:
                continue
            if end is not None and number > end:
                break
            last = number
            if include_content:
                value = json.dumps(record, ensure_ascii=False) if format_ == "csv" else record.rstrip("\r\n")
                lines.append(f"{UNITS[format_]} {number}: {value}\n")
    if last < start:
        raise ChatError(f'No {UNITS[format_]} {start} in "{source["name"]}".')
    excerpt: Excerpt = {"id": spec["id"], "start": start, "end": last}
    return ReadContent(excerpt, {"type": "text", "text": "".join(lines)} if include_content else None)


def media_excerpt(path: Path, source: Evidence, spec: ReadRequest, include_content: bool) -> ReadContent:
    format_, name = source["format"], source["name"]
    start, requested_end = spec["start"], spec["end"]
    end = start
    data = b""
    if format_ == "pdf":
        with path.open("rb") as stream:
            reader = PdfReader(stream)
            if start > len(reader.pages):
                raise ChatError(f'No page {start} in "{name}".')
            end = min(requested_end or len(reader.pages), len(reader.pages))
            if include_content:
                writer = PdfWriter()
                for page in reader.pages[start - 1:end]:
                    writer.add_page(page, excluded_keys=("/Annots", "/AA", "/B"))
                output = io.BytesIO()
                writer.write(output)
                data = output.getvalue()
    else:
        if not path.stat().st_size:
            raise ChatError(f'"{name}" is empty.')
        if include_content:
            data = path.read_bytes()
    excerpt: Excerpt = {"id": spec["id"], "start": start, "end": end}
    if not include_content:
        return ReadContent(excerpt, None)
    block = {
        "type": "file" if format_ == "pdf" else "image",
        "base64": b64encode(data).decode("ascii"),
        "mime_type": MEDIA_TYPES[format_],
        **({"filename": name} if format_ == "pdf" else {}),
    }
    return ReadContent(excerpt, block)


def read_excerpt(directory: Path, source: Evidence, spec: ReadRequest, *, include_content: bool = True) -> ReadContent:
    try:
        # Case membership is checked by the caller. Only canonical IDs become paths.
        path = directory / str(UUID(source["id"]))
        if source["format"] in MEDIA_TYPES:
            return media_excerpt(path, source, spec, include_content)
        return text_excerpt(path, source, spec, include_content)
    except (OSError, UnicodeError, ValueError, csv.Error, PdfReadError) as error:
        raise ChatError(f'Could not read "{source["name"]}" from this case.') from error
