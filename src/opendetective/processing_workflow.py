"""Checkpoint each independently persisted evidence processing stage."""

import hashlib
import json
from pathlib import Path
from typing import TypedDict
from uuid import UUID

from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph

from .chat_sources import ChatError
from .evidence_processing import prepare_evidence
from .evidence_analysis import analyze_chunk


class ProcessingState(TypedDict, total=False):
    stage: str
    result: object


def stage_workflow(directory: Path, request: dict, env_file: Path) -> object:
    method = request["method"]
    source = request["source"]
    evidence_id = str(UUID(source["id"]))
    if request.get("evidenceId") != evidence_id or not (directory / evidence_id).is_file():
        raise ChatError("Evidence is no longer available for processing.")
    if method == "processing:prepare":
        identity = [method, evidence_id, request["embeddingModel"], request.get("preparationVersion", 1)]

        def run_stage(_state):
            return {"result": prepare_evidence(directory, source, request["embeddingModel"])}
    elif method == "processing:analyze":
        identity = [method, evidence_id, request["chunk"]["id"], request["provider"], request["model"], request["description"]]

        def run_stage(_state):
            return {"result": analyze_chunk(directory, request, env_file)}
    else:
        raise ChatError("Unknown evidence processing stage.")

    thread_id = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    config = {"configurable": {"thread_id": thread_id}}
    builder = StateGraph(ProcessingState)
    builder.add_node("process", run_stage)
    builder.add_edge(START, "process")
    builder.add_edge("process", END)
    checkpoint_path = directory / f"processing-{evidence_id}.sqlite"
    with SqliteSaver.from_conn_string(str(checkpoint_path)) as saver:
        graph = builder.compile(checkpointer=saver)
        snapshot = graph.get_state(config)
        if "result" in snapshot.values and not snapshot.next:
            return snapshot.values["result"]
        state = graph.invoke(None if snapshot.next else {"stage": method}, config)
        return state["result"]
