"""Prepare reusable evidence chunks with references to the imported file."""

import re
from bisect import bisect_right
from pathlib import Path
from typing import TypedDict, Literal
from uuid import UUID, uuid5

from langchain_text_splitters import RecursiveCharacterTextSplitter
from PIL import Image
from pypdf import PdfReader, Transformation

from .chat_sources import ChatError, Evidence
from .csv_store import csv_profile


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


def visually_significant(page, text: str) -> bool:
    if not text.strip():
        return True
    contents = page.get_contents()
    if contents is None:
        return False
    box = page.cropbox
    matrix = Transformation()
    stack = []
    path = []
    for operands, operator in contents.operations:
        if operator in (b"Do", b"INLINE IMAGE", b"sh"):
            return True
        if operator == b"q":
            stack.append(matrix)
        elif operator == b"Q" and stack:
            matrix = stack.pop()
        elif operator == b"cm":
            matrix = Transformation(tuple(map(float, operands))).transform(matrix)
        elif operator in (b"m", b"l"):
            path.append((operator, matrix.apply_on(tuple(map(float, operands)))))
        elif operator in (b"c", b"v", b"y", b"re", b"h"):
            path.append((operator, None))
        elif operator in (b"S", b"s"):
            # A long, single horizontal stroke in the header or footer is
            # normally a decorative rule. Keep other vector artwork for review.
            if [operation for operation, _ in path] != [b"m", b"l"]:
                return True
            (x1, y1), (x2, y2) = path[0][1], path[1][1]
            in_margin = min(abs(y1 - float(box.bottom)), abs(y1 - float(box.top))) <= float(box.height) * 0.12
            if abs(y1 - y2) > 0.5 or abs(x1 - x2) < float(box.width) * 0.65 or not in_margin:
                return True
            path.clear()
        elif operator in (b"f", b"F", b"f*", b"B", b"B*", b"b", b"b*"):
            if path:
                return True
        elif operator == b"n":
            path.clear()
    return False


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
            # The CSV tools operate on the complete dataset. Analyze its profile once;
            # searchable findings can be split later when the embedding index is built.
            append("csv", profile, 1, last_row)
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
