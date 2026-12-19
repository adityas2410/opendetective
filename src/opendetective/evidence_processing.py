"""Prepare reusable evidence chunks with references to the imported file."""

import csv
import json
import re
from bisect import bisect_right
from pathlib import Path
from typing import TypedDict, Literal
from uuid import UUID, uuid5

from langchain_text_splitters import RecursiveCharacterTextSplitter
from PIL import Image
from pypdf import PdfReader

from .chat_sources import ChatError, Evidence


class Chunk(TypedDict):
    id: str
    evidenceId: str
    index: int
    kind: Literal["text", "media", "csv"]
    text: str
    start: int
    end: int
    offset: int


def estimated_tokens(text: str) -> int:
    # Work offline even when a provider's tokenizer vocabulary is unavailable.
    # Dense punctuation and non-ASCII text need more headroom than plain prose.
    return max((len(text.encode("utf-8")) + 2) // 3, len(re.findall(r"\w+|[^\w\s]", text)))


class EvidenceTextSplitter:
    def __init__(self, embedding_model: str, chunk_tokens: int | None = None):
        size = chunk_tokens or (180 if "minilm" in embedding_model.lower() else 400)
        self.overlap = min(60, size // 6)
        self.splitter = RecursiveCharacterTextSplitter(
            chunk_size=size - self.overlap, chunk_overlap=0, length_function=estimated_tokens,
            separators=["\r\n\r\n", "\n\n", "\r\n", "\n", "\r", " ", ""],
            strip_whitespace=False, keep_separator=True,
        )

    def split(self, text: str):
        # Reserve overlap ourselves so source offsets remain exact even for
        # repeated text and a token-based length function.
        position = 0
        for document in self.splitter.create_documents([text]):
            content = document.page_content
            if text[position:position + len(content)] != content:
                raise ChatError("Could not preserve a source location while splitting evidence.")
            start = max(0, position - self.overlap * 3)
            while start < position and estimated_tokens(text[start:position]) > self.overlap:
                start += 1
            position += len(content)
            if content.strip():
                yield text[start:position], start
        if position != len(text):
            raise ChatError("Could not preserve the complete source while splitting evidence.")


def csv_profile(path: Path) -> tuple[str, int]:
    """Summarize the dataset locally without creating a chunk per record."""
    with path.open(encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream, strict=True)
        header = next(reader, None)
        if not header:
            raise ChatError("The CSV has no header or data.")
        missing = [0] * len(header)
        types: list[set[str]] = [set() for _ in header]
        count = 0
        irregular = 0
        for row in reader:
            count += 1
            if len(row) != len(header):
                irregular += 1
            for i in range(len(header)):
                value = row[i].strip() if i < len(row) else ""
                if not value:
                    missing[i] += 1
                elif re.fullmatch(r"[+-]?[0-9]+", value):
                    types[i].add("integer")
                elif re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", value):
                    types[i].add("number")
                else:
                    types[i].add("text")
    profile = {
        "dataRecords": count, "headerRow": 1, "irregularRecords": irregular,
        "columns": [{"column": i + 1, "name": name, "missing": missing[i], "observedTypes": sorted(types[i])}
                    for i, name in enumerate(header)],
    }
    return json.dumps(profile, ensure_ascii=False, indent=2), count + 1


def visually_significant(page, text: str) -> bool:
    if not text.strip():
        return True
    # Image and form XObjects, or paths painted by vector drawing operations,
    # may carry findings that are missing from extracted PDF text.
    resources = page.get("/Resources")
    if resources and resources.get_object().get("/XObject"):
        return True
    contents = page.get_contents()
    return contents is not None and any(operator in (b"S", b"s", b"f", b"f*", b"B", b"B*", b"b", b"b*")
                                        for _, operator in contents.operations)


def prepare_evidence(directory: Path, source: Evidence, embedding_model: str, *, chunk_tokens: int | None = None) -> list[Chunk]:
    evidence_id = str(UUID(source["id"]))
    path = directory / evidence_id
    splitter = EvidenceTextSplitter(embedding_model, chunk_tokens)
    chunks: list[Chunk] = []

    def append(kind: Literal["text", "media", "csv"], text: str, start: int, end: int, offset: int = 0):
        index = len(chunks)
        chunks.append({"id": str(uuid5(UUID(evidence_id), f"{index}:{kind}:{start}:{end}:{offset}")),
                       "evidenceId": evidence_id, "index": index, "kind": kind,
                       "text": text, "start": start, "end": end, "offset": offset})

    try:
        format_ = source["format"]
        if format_ == "txt":
            with path.open(encoding="utf-8-sig", newline="") as stream:
                text = stream.read()
            line_starts = [0, *(match.end() for match in re.finditer(r"\r\n|\r|\n", text))]
            for content, offset in splitter.split(text):
                start = bisect_right(line_starts, offset)
                end = bisect_right(line_starts, offset + len(content) - 1)
                append("text", content, start, end, offset)
        elif format_ == "pdf":
            with path.open("rb") as stream:
                reader = PdfReader(stream)
                if reader.is_encrypted:
                    raise ChatError("Encrypted PDFs must be unlocked before importing.")
                for number, page in enumerate(reader.pages, 1):
                    try:
                        text = page.extract_text() or ""
                    except Exception:
                        text = ""
                    for content, offset in splitter.split(text):
                        append("text", content, number, number, offset)
                    if visually_significant(page, text):
                        append("media", "", number, number)
        elif format_ == "csv":
            profile, last_row = csv_profile(path)
            for content, offset in splitter.split(profile):
                append("csv", content, 1, last_row, offset)
        elif format_ in ("png", "jpg", "jpeg", "webp"):
            with Image.open(path) as image:
                image.verify()
            append("media", "", 1, 1)
        else:
            raise ChatError("This evidence format cannot be processed.")
    except ChatError:
        raise
    except Exception as error:
        raise ChatError(f'Could not prepare "{source["name"]}". Check that the saved file is valid.') from error
    if not chunks:
        raise ChatError(f'"{source["name"]}" has no readable content.')
    return chunks
