"""Disk-backed, source-numbered CSV evidence for local analysis and preview."""

import csv
import json
import re
from dataclasses import dataclass
from pathlib import Path
from uuid import UUID, uuid4

import duckdb
from filelock import FileLock, Timeout

from .chat_sources import ChatError


@dataclass(frozen=True)
class CsvStore:
    path: Path
    profile: str
    total: int
    columns: list[str]


def quote_identifier(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def sql_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _columns(header: list[str], width: int) -> list[str]:
    used = {"__source_id__", "__source_row__"}
    result = []
    for index in range(width):
        base = (header[index] if index < len(header) else f"extra_column_{index + 1}") or f"column_{index + 1}"
        name, suffix = base, 2
        while name.casefold() in used:
            name = f"{base}_{suffix}"
            suffix += 1
        used.add(name.casefold())
        result.append(name)
    return result


def _connect(path: Path, *, read_only: bool = False):
    return duckdb.connect(str(path), read_only=read_only, config={"threads": 2, "memory_limit": "768MB"})


def _read_metadata(path: Path) -> CsvStore:
    with _connect(path, read_only=True) as db:
        profile, total, columns = db.execute("SELECT profile, total, columns FROM metadata").fetchone()
    return CsvStore(path, profile, total, columns)


def _build(source: Path, path: Path, evidence_id: str) -> None:
    with source.open(encoding="utf-8-sig", newline="") as stream, _connect(path) as db:
        reader = csv.reader(stream, strict=True)
        header = next(reader, None)
        if not header:
            raise ChatError("The CSV has no header or data.")
        db.execute("CREATE TABLE source_rows (row_number BIGINT, cells VARCHAR[])")
        batch = [header]
        batch_bytes = sum(len(cell) for cell in header)
        first = 1
        missing = [0] * len(header)
        types: list[set[str]] = [set() for _ in header]
        count, irregular, width = 0, 0, len(header)

        def flush():
            nonlocal first, batch_bytes
            if batch:
                db.execute("INSERT INTO source_rows SELECT unnest(?::BIGINT[]), unnest(?::VARCHAR[][])",
                           [list(range(first, first + len(batch))), batch])
                first += len(batch)
                batch.clear()
                batch_bytes = 0

        for row in reader:
            count += 1
            width = max(width, len(row))
            irregular += len(row) != len(header)
            for index in range(len(header)):
                value = row[index].strip() if index < len(row) else ""
                if not value:
                    missing[index] += 1
                elif re.fullmatch(r"[+-]?[0-9]+", value):
                    types[index].add("integer")
                elif re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?", value):
                    types[index].add("number")
                else:
                    types[index].add("text")
            batch.append(row)
            batch_bytes += sum(len(cell.encode("utf-8")) for cell in row)
            if len(batch) >= 4096 or batch_bytes >= 2 * 1024 * 1024:
                flush()
        flush()
        columns = _columns(header, width)
        profile = {"dataRecords": count, "headerRow": 1, "irregularRecords": irregular,
                   "columns": [{"column": i + 1, "name": name, "queryName": columns[i], "missing": missing[i],
                                "observedTypes": sorted(types[i])} for i, name in enumerate(header)],
                   "extraColumns": columns[len(header):]}
        fields = [f"cells[{index}] AS {quote_identifier(name)}" for index, name in enumerate(columns, 1)]
        db.execute(f"CREATE VIEW records AS SELECT {sql_string(evidence_id)} AS __source_id__, "
                   f"row_number AS __source_row__, {', '.join(fields)} FROM source_rows WHERE row_number > 1")
        db.execute("CREATE TABLE metadata (profile VARCHAR, total BIGINT, columns VARCHAR[])")
        db.execute("INSERT INTO metadata VALUES (?, ?, ?)", [json.dumps(profile, ensure_ascii=False, indent=2), count + 1, columns])
        db.execute("CHECKPOINT")


def cited_cells(directory: Path, evidence_id: str, rows: set[int]):
    """Read only cited records from an existing store. Never prepare or rebuild a dataset."""
    path = directory / f"csv-{UUID(evidence_id)}" / "data.duckdb"
    if not rows or not path.is_file():
        return
    with _connect(path, read_only=True) as db:
        records = db.execute("SELECT row_number, cells FROM source_rows WHERE row_number IN (SELECT unnest(?::BIGINT[]))",
                             [sorted(rows)])
        while batch := records.fetchmany(100):
            yield from batch


def ensure_csv_store(source: Path) -> CsvStore:
    evidence_id = str(UUID(source.name))
    if not source.is_file() or source.resolve().parent != source.parent.resolve():
        raise ChatError("The selected CSV is unavailable in this case.")
    folder = source.parent / f"csv-{evidence_id}"
    target = folder / "data.duckdb"
    if target.is_file():
        return _read_metadata(target)
    folder.mkdir(exist_ok=True)
    try:
        with FileLock(folder / "build.lock", timeout=900):
            if target.is_file():
                return _read_metadata(target)
            # No other builder is active; discard abandoned work from an interrupted import.
            for file in folder.glob("build-*.duckdb*"):
                if file.is_file():
                    file.unlink()
            temporary = folder / f"build-{uuid4()}.duckdb"
            try:
                _build(source, temporary, evidence_id)
                temporary.replace(target)
                return _read_metadata(target)
            finally:
                for file in (temporary, Path(str(temporary) + ".wal")):
                    file.unlink(missing_ok=True)
    except Timeout as error:
        raise ChatError("Another operation is preparing this CSV. Wait for it to finish, then retry.") from error
    except (OSError, ValueError, csv.Error, duckdb.Error) as error:
        raise ChatError("Could not prepare the CSV for local analysis. Check its format and available disk space.") from error


def csv_profile(path: Path) -> tuple[str, int]:
    store = ensure_csv_store(path)
    return store.profile, store.total


def csv_page(path: Path, page: int, size: int = 100, *, build: bool = True) -> dict:
    if type(page) is not int or page < 0 or page > 100_000_000:
        raise ChatError("Invalid CSV page number.")
    if not build and not (path.parent / f"csv-{str(UUID(path.name))}" / "data.duckdb").is_file():
        return {"pending": True}
    store = ensure_csv_store(path)
    total = store.total - 1
    page = min(page, max(0, (total - 1) // size))
    start = page * size + 2
    with _connect(store.path, read_only=True) as db:
        header, = db.execute("SELECT cells FROM source_rows WHERE row_number = 1").fetchone()
        rows = db.execute("SELECT cells FROM source_rows WHERE row_number >= ? AND row_number < ? "
                          "ORDER BY row_number", [start, start + size]).fetchall()
    # Limit the display of unusually long individual cells while retaining the original data in the store.
    def display(cells):
        return [cell if len(cell) <= 4000 else cell[:4000] + "…" for cell in cells]

    header += [""] * (len(store.columns) - len(header))
    return {"page": page, "total": total, "header": display(header), "rows": [display(cells) for cells, in rows]}
