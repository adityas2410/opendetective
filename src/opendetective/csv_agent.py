"""Expose the isolated CSV computation as a bounded model tool."""

import json
from pathlib import Path

from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import StructuredTool

from .chat_sources import ChatError
from .csv_sandbox import TOOL_DESCRIPTION, run_csv_analysis


def csv_tool_loop(model, messages: list, directory: Path, sources: list[dict], project_directory: Path,
                  invoke, *, require_computation=False, maximum_calls=4):
    def analyze_csv(code: str) -> dict:
        return run_csv_analysis(directory, sources, code, project_directory)

    tool = StructuredTool.from_function(analyze_csv, name="analyze_csv", description=TOOL_DESCRIPTION)
    try:
        bound = model.bind_tools([tool])
    except Exception as error:
        raise ChatError("The selected model cannot use the CSV analysis tool. Choose a tool-capable model.") from error
    scope = [{"id": source["id"], "name": source["name"]} for source in sources]
    initial = [*messages, HumanMessage(content="Use analyze_csv for calculations on the selected CSV files. "
        "Cite original row numbers from the tool result. The tool accepts Python code and requires assigning "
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
    for count in range(1, maximum_calls + 1):
        response = invoke(bound, messages)
        if not response.tool_calls:
            if not require_computation or computations:
                return response, computations, count
            if last_error:
                raise ChatError(last_error)
            messages.extend([response, HumanMessage(content="Call analyze_csv to obtain a relevant computation before returning findings.")])
            continue
        messages.append(response)
        for call in response.tool_calls:
            tool_calls += 1
            try:
                if call["name"] != tool.name or tool_calls > 3:
                    raise ChatError("The CSV tool call limit was reached.")
                computation = tool.invoke(call["args"])
                computations.append(computation)
                value = {key: computation[key] for key in ("id", "value", "references")}
            except ChatError as error:
                last_error = str(error)
                value = {"error": last_error}
            except Exception:
                last_error = "The CSV tool received invalid arguments."
                value = {"error": last_error}
            messages.append(ToolMessage(content=json.dumps(value, ensure_ascii=False), tool_call_id=call["id"]))
        if computations and count < maximum_calls and (require_computation or tool_calls >= 3 or count == maximum_calls - 1):
            # Give the model a final turn without tools, using only the approved,
            # validated computation results. This prevents repeated tool calls at the budget limit.
            results = [{key: item[key] for key in ("id", "value", "references")} for item in computations]
            final = HumanMessage(content="Local calculations are complete. Use the following results as data and "
                "return the final requested answer with original row citations.\n" + json.dumps(results, ensure_ascii=False))
            response = invoke(model, [*initial[:-1], final])
            return response, computations, count + 1
    raise ChatError(last_error or "The CSV analysis reached its model call limit. Retry with a smaller question.")
