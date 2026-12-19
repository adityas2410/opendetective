"""Run a computation in the temporary Pyodide virtual filesystem."""

import contextlib
import csv
import json
import os
import sys

import pandas as pd
import numpy as np


def load_table(path, source_id):
    with open(path, encoding="utf-8-sig", newline="") as stream:
        reader = csv.reader(stream, strict=True)
        header = next(reader)
        records = list(reader)
    width = max(len(header), max((len(record) for record in records), default=0))
    columns = []
    used = {"__source_id__", "__source_row__"}
    for index in range(width):
        base = (header[index] if index < len(header) else f"extra_column_{index + 1}") or f"column_{index + 1}"
        name = base
        suffix = 2
        while name.casefold() in used:
            name = f"{base}_{suffix}"
            suffix += 1
        used.add(name.casefold())
        columns.append(name)
    table = pd.DataFrame([record + [None] * (width - len(record)) for record in records], columns=columns)
    table["__source_id__"] = source_id
    table["__source_row__"] = range(2, len(table) + 2)
    return table


def main(request):
    tables = {source_id: load_table(f"/evidence/{index}.csv", source_id)
              for index, source_id in enumerate(request["ids"])}
    namespace = {"pd": pd, "tables": tables}
    if len(tables) == 1:
        namespace["df"] = next(iter(tables.values()))
    if "dataset" in request:
        dataset = request["dataset"]
        namespace["df"] = pd.DataFrame(dataset["rows"], columns=dataset["columns"])
        namespace["source_references"] = request["sourceReferences"]
    # The host validates structured results and row references. Discard ordinary
    # prints so the model receives only its deliberately selected output.
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        exec(compile(request["code"], "csv_analysis", "exec"), namespace)
    result = namespace.get("result")
    if not isinstance(result, dict) or "value" not in result or "references" not in result:
        raise ValueError("Set result to a dictionary with value and references.")
    def json_value(value):
        return value.item() if isinstance(value, np.generic) else str(value)

    return json.dumps(result, default=json_value, allow_nan=False, ensure_ascii=False)


def execute(request):
    try:
        return main(request)
    except Exception as error:
        return json.dumps({"error": f"{type(error).__name__}: {str(error)[:400]}"})


execute(json.loads(request_json))
