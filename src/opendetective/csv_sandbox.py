"""Execute bounded pandas computations using the local Electron Pyodide sandbox."""

import base64
from collections.abc import Callable
from contextvars import ContextVar
from pathlib import Path
from uuid import UUID, uuid4

from .chat_sources import ChatError
from .evidence_processing import csv_profile
from .csv_query import run_csv_query


MAX_INPUT = 32 * 1024 * 1024
MAX_CODE = 12_000
sandbox_executor: ContextVar[Callable[[dict], dict] | None] = ContextVar("sandbox_executor", default=None)
TOOL_DESCRIPTION = """Run a local pandas computation on the selected CSV evidence. Input code is Python.
The sandbox provides pandas as pd, tables keyed by evidence ID, and df for a single file.
Cells are strings to preserve exact values. Use pd.to_numeric or pd.to_datetime as needed.
Each table has __source_id__ and __source_row__ columns (original records, header is row 1).
Preserve these columns for filtering and joins. Set result to a JSON-compatible dictionary
{"value": computed values or concise summary, "references": [{"id": evidence ID, "start": row,
"end": row}]} with the source rows or ranges used. Keep results small. No other files or network
are available. Never copy large datasets into the result. Example reference for a nonempty single
table: {"id": str(df["__source_id__"].iloc[0]), "start": int(df["__source_row__"].min()),
"end": int(df["__source_row__"].max())}. Set result directly; ordinary print output is discarded.
For large files supply an optional read-only DuckDB query over the selected file_1, file_2 aliases
to produce a bounded intermediate DataFrame df. Its source_references variable contains the
original evidence ranges. Use a query for filtering, grouping or joining large files before pandas."""


def execute_sandbox(payload: dict) -> dict:
    executor = sandbox_executor.get()
    if executor is None:
        raise ChatError("CSV analysis requires the OpenDetective desktop sandbox.")
    result = executor(payload)
    if not isinstance(result, dict):
        raise ChatError("CSV computation returned an invalid result.")
    if "error" in result:
        diagnostic = result["error"]
        if not isinstance(diagnostic, str):
            diagnostic = "Invalid calculation result."
        raise ChatError(f"CSV calculation failed: {diagnostic[:500]}")
    return result


def run_csv_analysis(directory: Path, sources: list[dict], code: str, query: str | None = None) -> dict:
    if not isinstance(code, str) or not 0 < len(code.strip()) <= MAX_CODE:
        raise ChatError("Enter a bounded Python computation for the CSV evidence.")
    if not sources:
        raise ChatError("Choose CSV files in the current case.")
    files = []
    size = 0
    limits = {}
    names: dict[str, list[str]] = {}
    for source in sources:
        source_id = str(UUID(source["id"]))
        path = directory / source_id
        if source["format"] != "csv" or source_id in limits or not path.is_file() or path.resolve().parent != directory.resolve():
            raise ChatError("A selected CSV file is unavailable in this case.")
        try:
            _, limits[source_id] = csv_profile(path)
            if query is None:
                if len(sources) > 8 or path.stat().st_size > MAX_INPUT - size:
                    raise ChatError("Use query_csv or the analyze_csv query argument for datasets above the 32 MiB Python transfer limit.")
                with path.open("rb") as stream:
                    data = stream.read(MAX_INPUT - size + 1)
                size += len(data)
                if size > MAX_INPUT:
                    raise ChatError("Use query_csv or the analyze_csv query argument for datasets above the 32 MiB Python transfer limit.")
                files.append({"id": source_id, "data": base64.b64encode(data).decode("ascii")})
        except OSError as error:
            raise ChatError("A selected CSV file is unavailable in this case.") from error
        names.setdefault(source["name"], []).append(source_id)
    if query is not None:
        selected = run_csv_query(directory, sources, query, intermediate=True)
        scoped = {reference["id"] for reference in selected["references"]}
        limits = {key: value for key, value in limits.items() if key in scoped}
        query_ranges = {source_id: (min(ref["start"] for ref in selected["references"] if ref["id"] == source_id),
                                   max(ref["end"] for ref in selected["references"] if ref["id"] == source_id))
                        for source_id in scoped}
        payload = {"files": [], "code": code, "dataset": selected["value"], "sourceReferences": selected["references"]}
    else:
        payload = {"files": files, "code": code}
    result = execute_sandbox(payload)
    references = result.get("references")
    if "value" not in result or not isinstance(references, list) or not 1 <= len(references) <= 128:
        raise ChatError("Return computed values with supporting original CSV row references.")
    verified = []
    for reference in references:
        if not isinstance(reference, dict) or not isinstance(reference.get("id"), str):
            raise ChatError("A CSV computation returned an invalid source reference.")
        source_id, start, end = reference["id"], reference.get("start"), reference.get("end")
        if source_id not in limits and len(names.get(source_id, [])) == 1:
            source_id = names[source_id][0]
        if source_id not in limits or type(start) is not int or type(end) is not int or not 1 <= start <= end <= limits[source_id]:
            raise ChatError("A CSV computation cited rows outside the selected evidence.")
        if query is not None and not query_ranges[source_id][0] <= start <= end <= query_ranges[source_id][1]:
            raise ChatError("A CSV computation cited rows outside the query result's source range.")
        verified.append({"id": source_id, "start": start, "end": end})
    return {"id": str(uuid4()), "engine": "pandas", "code": code, "value": result["value"], "references": verified,
            **({"query": selected["code"]} if query is not None else {})}
