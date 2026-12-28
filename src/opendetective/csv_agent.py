"""Expose the isolated CSV computation as a bounded model tool."""

import json
from pathlib import Path

from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import StructuredTool

from .chat_sources import ChatError
from .csv_sandbox import MAX_INPUT, TOOL_DESCRIPTION, run_csv_analysis
from .csv_query import QUERY_DESCRIPTION, run_csv_query, table_mapping
from .model_errors import CSV_MODEL_ERROR, csv_request_error, rejected_feature


def csv_tools(directory: Path, sources: list[dict]):
    def analyze_csv(code: str, query: str | None = None) -> dict:
        return run_csv_analysis(directory, sources, code, query)

    def query_csv(sql: str) -> dict:
        return run_csv_query(directory, sources, sql)

    return [StructuredTool.from_function(analyze_csv, name="analyze_csv", description=TOOL_DESCRIPTION),
             StructuredTool.from_function(query_csv, name="query_csv", description=QUERY_DESCRIPTION)]


def csv_tool_loop(model, messages: list, directory: Path, sources: list[dict],
                  invoke, *, require_computation=False, maximum_calls=4):
    tools = csv_tools(directory, sources)
    by_name = {tool.name: tool for tool in tools}
    try:
        bound = model.bind_tools(tools)
    except Exception as error:
        message = CSV_MODEL_ERROR if rejected_feature(error, "tools") else "Could not configure the CSV calculation tools. Retry the file."
        raise ChatError(message) from error
    scope = [{"id": item["id"], "name": item["name"], "alias": item["alias"], "columns": item["store"].columns,
              "records": item["store"].total - 1, "sizeBytes": (directory / item["id"]).stat().st_size}
             for item in table_mapping(directory, sources)]
    large = len(scope) > 8 or sum(item["sizeBytes"] for item in scope) > MAX_INPUT
    initial = [*messages, HumanMessage(content="Use query_csv for full-dataset filtering, aggregation, joins and timelines. "
        "Use analyze_csv for specialized Python calculations, with an optional query to reduce a large dataset locally first. "
        + ("The selected files exceed the Python transfer budget: use query_csv or supply a query to analyze_csv. " if large else "")
        + "Cite original row numbers from the tool result. The Python tool accepts code and requires assigning "
        "a result dictionary, not printing a value. For one file, this is an example of valid code:\n"
        'result = {"value": len(df), "references": [{"id": str(df["__source_id__"].iloc[0]), '
        '"start": int(df["__source_row__"].min()), "end": int(df["__source_row__"].max())}]}\n'
        "Use pd.to_numeric for numeric columns. The selected file IDs and names are "
        + json.dumps(scope, ensure_ascii=False) + ". "
        + ("Use the tool to examine the dataset before drawing findings." if require_computation else ""))]
    messages = list(initial)
    computations = []
    last_error = ""
    tool_calls = 0

    def invoke_csv(selected_model, current):
        try:
            return invoke(selected_model, current)
        except ChatError as error:
            message = csv_request_error(error, after_tool=tool_calls > 0)
            if message:
                raise ChatError(message) from error
            raise

    for count in range(1, maximum_calls + 1):
        response = invoke_csv(bound, messages)
        if not response.tool_calls:
            if not require_computation or computations:
                return response, computations, count
            if last_error:
                raise ChatError(last_error)
            messages.extend([response, HumanMessage(content="Call query_csv or analyze_csv to obtain a relevant computation before returning findings.")])
            continue
        messages.append(response)
        for call in response.tool_calls:
            tool_calls += 1
            try:
                if call["name"] not in by_name or tool_calls > 3:
                    raise ChatError("The CSV tool call limit was reached.")
                computation = by_name[call["name"]].invoke(call["args"])
                computations.append(computation)
                value = {key: computation[key] for key in ("id", "value", "references")}
            except ChatError as error:
                last_error = str(error)
                value = {"error": last_error}
            except Exception:
                last_error = "The CSV tool received invalid arguments."
                value = {"error": last_error}
            messages.append(ToolMessage(content=json.dumps(value, ensure_ascii=False), tool_call_id=call["id"]))
        if computations and count < maximum_calls and (tool_calls >= 3 or count == maximum_calls - 1):
            # Give the model a final turn without tools, using only the approved,
            # validated computation results. This prevents repeated tool calls at the budget limit.
            results = [{key: item[key] for key in ("id", "value", "references")} for item in computations]
            final = HumanMessage(content="Local calculations are complete. Use the following results as data and "
                "return the final requested answer with original row citations.\n" + json.dumps(results, ensure_ascii=False))
            response = invoke_csv(model, [*initial[:-1], final])
            return response, computations, count + 1
    if require_computation and not computations and not tool_calls:
        raise ChatError("The selected model did not call the tools required for CSV analysis. Change to a model that supports tool calling, then retry.")
    raise ChatError(last_error or "The CSV analysis reached its model call limit. Retry with a smaller question.")
