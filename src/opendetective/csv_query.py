"""Validated, read-only DuckDB queries over selected case CSV stores."""

import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Timer
from uuid import UUID, uuid4

import duckdb
import sqlglot
from sqlglot import exp

from .chat_sources import ChatError
from .csv_store import ensure_csv_store, sql_string


MAX_RESULT = 32 * 1024
MAX_INTERMEDIATE = 24 * 1024 * 1024
QUERY_DESCRIPTION = """Query the full selected CSV datasets locally with read-only DuckDB SQL. Use file_1,
file_2, etc. according to the supplied table mapping. All raw fields are text to preserve exact
identifiers; use TRY_CAST for numbers and timestamps. Includes __source_id__ and __source_row__
(original record numbers, header row 1). Include those in exact record queries, and alias both
with distinct prefixes for joins, e.g. a_source_id, a_source_row. Use aggregates or filters to
keep returned results small. Supports SELECT, joins, CTEs prefixed q_, windows, and grouping.
No file functions, extensions, network or writes. Use this tool for large datasets and exact
cross-file calculations; use analyze_csv with a query argument for specialized pandas analysis."""


# Explicitly permit analytical functions. No generic dynamic SQL, table functions, environment,
# metadata, filesystem, extension, secret-management or external access functions are exposed.
FUNCTIONS = set("""
ABS ACOS AGE APPROX_COUNT_DISTINCT APPROX_QUANTILE ASIN ATAN AVG CAST CEIL CEILING COALESCE
CONCAT CONCAT_WS CORR COUNT COUNT_IF COVAR_POP COVAR_SAMP CUME_DIST DATE DATE_ADD DATE_DIFF
DATE_PART DATE_SUB DATE_TRUNC DENSE_RANK EPOCH EXP EXTRACT FIRST FIRST_VALUE FLOOR GREATEST
IF ILIKE INITCAP LAG LAST LAST_VALUE LEAD LEAST LEFT LENGTH LN LOG LOG10 LOWER LTRIM MAX
MEDIAN MIN MOD NOW NTH_VALUE NTILE NULLIF PERCENT_RANK PERCENTILE_CONT PERCENTILE_DISC
POWER QUANTILE QUANTILE_CONT QUANTILE_DISC RANK REGEXP_EXTRACT REGEXP_LIKE REGEXP_MATCHES
REGEXP_REPLACE REPLACE RIGHT ROUND ROW_NUMBER RTRIM SIGN SIN SPLIT_PART SQRT STDDEV
STDDEV_POP STDDEV_SAMP STRFTIME STRPTIME SUBSTRING SUM TAN TIME_TO_STR TIMESTAMP TRIM
TRY_CAST TRY_STRPTIME UPPER VAR_POP VAR_SAMP VARIANCE YEAR MONTH DAY HOUR MINUTE SECOND
CASE BETWEEN IN EXISTS ARRAY AGGREGATE ANY_VALUE BOOL_AND BOOL_OR LIST LIST_AGG STRING_AGG
""".split())


def validate_query(sql: str, tables: set[str]) -> tuple[str, set[str]]:
    if not isinstance(sql, str) or not sql.strip() or len(sql) > 16_000:
        raise ChatError("Enter a bounded SELECT query for CSV analysis.")
    try:
        statements = sqlglot.parse(sql, read="duckdb")
    except sqlglot.errors.ParseError as error:
        raise ChatError("Could not parse the CSV query. Use DuckDB SELECT syntax.") from error
    if len(statements) != 1 or not isinstance(statements[0], exp.Query):
        raise ChatError("Only one read-only SELECT query is allowed.")
    statement = statements[0]
    ctes = {cte.alias_or_name.lower() for cte in statement.find_all(exp.CTE)}
    if any(not name.startswith("q_") for name in ctes):
        raise ChatError("Name intermediate CTEs with the q_ prefix.")
    selected = set()
    for table in statement.find_all(exp.Table):
        if not isinstance(table.this, exp.Identifier) or table.db or table.catalog:
            raise ChatError("Use only the selected CSV table aliases.")
        name = table.name.lower()
        if name in tables:
            selected.add(name)
        elif name not in ctes:
            raise ChatError("The query references a table outside the selected CSV evidence.")
    if not selected:
        raise ChatError("The query must use at least one selected CSV table.")
    for node in statement.find_all(exp.Func):
        name = node.name.upper() if isinstance(node, exp.Anonymous) else node.sql_name().upper()
        if name not in FUNCTIONS:
            raise ChatError(f"The SQL function {name} is unavailable in CSV analysis.")
    if any(isinstance(node, (exp.Command, exp.DDL, exp.DML, exp.Into, exp.TableSample)) for node in statement.walk()):
        raise ChatError("Only read-only, unsampled CSV queries are allowed.")
    return statement.sql(dialect="duckdb"), selected


def table_mapping(directory: Path, sources: list[dict]) -> list[dict]:
    result = []
    seen = set()
    for source in sources:
        evidence_id = str(UUID(source["id"]))
        if source["format"] != "csv" or evidence_id in seen:
            raise ChatError("Choose distinct CSV files from the current case.")
        seen.add(evidence_id)
        store = ensure_csv_store(directory / evidence_id)
        result.append({"alias": f"file_{len(result) + 1}", "id": evidence_id, "name": source["name"], "store": store})
    return result


def _references(mapping: list[dict], selected: set[str], columns: list[str], rows: list[list]) -> list[dict]:
    ranges = {item["id"]: (2 if item["store"].total > 1 else 1, item["store"].total)
              for item in mapping if item["alias"] in selected}
    found: dict[str, set[int]] = {}
    names = [name.lower().rstrip('_') for name in columns]
    for index, name in enumerate(names):
        if not name.endswith("source_id") or name[:-2] + "row" not in names:
            continue
        position = names.index(name[:-2] + "row")
        for row in rows:
            source_id, number = row[index], row[position]
            if isinstance(source_id, str) and source_id in ranges and type(number) is int and ranges[source_id][0] <= number <= ranges[source_id][1]:
                found.setdefault(source_id, set()).add(number)
    references = []
    for source_id, (start, end) in ranges.items():
        numbers = sorted(found.get(source_id, ()))
        if numbers and len(numbers) <= 100:
            references.extend({"id": source_id, "start": number, "end": number} for number in numbers)
        elif numbers:
            references.append({"id": source_id, "start": numbers[0], "end": numbers[-1]})
        else:
            references.append({"id": source_id, "start": start, "end": end})
    if len(references) > 128:
        references = [{"id": source_id, "start": start, "end": end} for source_id, (start, end) in ranges.items()]
    return references


def run_csv_query(directory: Path, sources: list[dict], sql: str, *, intermediate: bool = False) -> dict:
    mapping = table_mapping(directory, sources)
    query, selected = validate_query(sql, {item["alias"] for item in mapping})
    limit = MAX_INTERMEDIATE if intermediate else MAX_RESULT
    try:
        with TemporaryDirectory(prefix=f"csv-query-{os.getpid()}-", dir=directory) as spill, duckdb.connect(config={
            "threads": 2, "memory_limit": "768MB", "temp_directory": spill,
            "autoinstall_known_extensions": False, "autoload_known_extensions": False,
            "allow_community_extensions": False,
        }) as db:
            for item in mapping:
                alias = item["alias"]
                if alias not in selected:
                    continue
                db.execute(f"ATTACH {sql_string(str(item['store'].path))} AS data_{alias} (READ_ONLY)")
                db.execute(f"CREATE VIEW {alias} AS SELECT * FROM data_{alias}.main.records")
            db.execute("SET enable_external_access = false")
            db.execute("SET lock_configuration = true")
            timer = Timer(240 if intermediate else 180, db.interrupt)
            timer.daemon = True
            timer.start()
            try:
                cursor = db.execute(query)
                columns = [column[0] for column in cursor.description]
                if not columns:
                    raise ChatError("The query returned no analytical columns.")
                rows = []
                used = len(json.dumps(columns, ensure_ascii=False).encode("utf-8"))
                while batch := cursor.fetchmany(256):
                    for row in batch:
                        encoded = json.dumps(row, ensure_ascii=False, default=str, allow_nan=False)
                        used += len(encoded.encode("utf-8")) + 1
                        if used > limit:
                            raise ChatError("The query result is too large. Select necessary columns, filter or aggregate it first.")
                        rows.append(json.loads(encoded))
            finally:
                timer.cancel()
                timer.join()
    except (duckdb.Error, OSError, ValueError) as error:
        if isinstance(error, duckdb.InterruptException):
            raise ChatError("The CSV query exceeded its execution time. Narrow the calculation and retry.") from error
        if isinstance(error, (duckdb.BinderException, duckdb.ParserException, duckdb.ConversionException)):
            raise ChatError(f"CSV query failed: {str(error)[:400]}") from error
        raise ChatError("CSV query failed. Check its expressions, available memory and disk space, then retry.") from error
    return {"id": str(uuid4()), "engine": "duckdb", "code": query, "value": {"columns": columns, "rows": rows},
            "references": _references(mapping, selected, columns, rows)}
