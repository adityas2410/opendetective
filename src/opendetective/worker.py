"""Read JSON requests from Electron and write one JSON response per line."""

from __future__ import annotations

import json
import sqlite3
import sys
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import UUID

if TYPE_CHECKING:
    from .chat import ChatProgress


def main() -> None:
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            print(json.dumps({"id": None, "error": "Invalid JSON"}), flush=True)
            continue

        request_id = request.get("id") if isinstance(request, dict) else None

        def report(progress: ChatProgress) -> None:
            print(json.dumps({"id": request_id, "progress": progress}), flush=True)

        def sandbox(payload: dict) -> dict:
            print(json.dumps({"id": request_id, "sandbox": payload}), flush=True)
            reply = json.loads(sys.stdin.readline())
            if not isinstance(reply, dict) or reply.get("id") != request_id or "sandboxResult" not in reply:
                raise ValueError("Invalid sandbox response")
            return reply["sandboxResult"]

        try:
            if isinstance(request, dict) and request.get("method") in ("chat:send", "processing:run"):
                if request["method"] == "chat:send":
                    # Only Electron's main process can attach a scoped grant.
                    grant = request.get("sharingGrant") or {}
                    request["review"] = lambda kind, *_: grant.get(kind) is True
                    if request.get("provider") != "ollama" and grant.get("chat") is not True:
                        raise ValueError("Missing hosted chat approval")
                from .csv_sandbox import sandbox_executor
                token = sandbox_executor.set(sandbox)
                try:
                    response = {"id": request_id, **dispatch(request, report)}
                finally:
                    sandbox_executor.reset(token)
            else:
                response = {"id": request_id, **dispatch(request, report)}
        except Exception:
            # Provider exceptions can contain request details. Keep them off the wire and logs.
            response = {"id": request_id, "error": "The local chat worker could not complete the request."}
        print(json.dumps(response), flush=True)


def dispatch(request: object, on_progress: Callable[[ChatProgress], None] | None = None) -> dict:
    if not isinstance(request, dict):
        return {"error": "Unknown method"}
    method = request.get("method")
    if method == "ping":
        return {"result": "pong"}
    if method in ("graph:load", "graph:test", "graph:cleanup", "graph:checkpoints", "graph:decide", "processing:run"):
        from .graph import GraphError, GRAPH_SCHEMA, load_saved_graph, test_connection
        from .chat_sources import ChatError
        from .processing_workflow import cleanup_graph, run_processing
        from neo4j.exceptions import DriverError, Neo4jError
        try:
            data = Path(sys.argv[1])
            if method == "graph:test":
                return {"result": test_connection(request["graphDatabase"])}
            case_id = str(UUID(request["caseId"]))
            if method == "graph:checkpoints":
                from .checkpoints import checkpoints
                return {"result": checkpoints(data, case_id, request)}
            if method == "graph:decide":
                from .chat_updates import decide
                return {"result": decide(data, str(UUID(request["chatId"])), request)}
            if method == "graph:load":
                return {"result": {"graph": load_saved_graph(data, case_id), "schema": GRAPH_SCHEMA}}
            if method == "graph:cleanup":
                cleanup_graph(data, case_id, request.get("graphDatabase"), on_progress or (lambda progress: None))
                return {"result": None}
            return {"result": run_processing(data, request, Path(sys.argv[2]) / ".env", on_progress)}
        except (GraphError, ChatError, ValueError) as error:
            return {"error": str(error)}
        except (DriverError, Neo4jError):
            return {"error": "The local Neo4j graph database is unavailable. Check its connection and retry."}
        except (OSError, sqlite3.Error):
            return {"error": "Could not save the evidence processing results or graph. Check local storage and retry."}
    if method == "csv:page":
        from .chat_sources import ChatError
        from .csv_store import csv_page
        try:
            path = Path(sys.argv[1]) / "evidence" / str(UUID(request["caseId"])) / str(UUID(request["evidenceId"]))
            return {"result": csv_page(path, request["page"], build=request.get("build", True))}
        except (ChatError, ValueError, OSError) as error:
            return {"error": str(error)}
    if method not in ("chat:load", "chat:send", "chat:models", "cases:models", "providers:environment", "providers:environment-key"):
        return {"error": "Unknown method"}
    try:
        from .chat import PROVIDERS, ChatError, case_chat, environment_key, list_models
    except ImportError:
        return {"error": "Install the Python chat dependencies in the project's .venv."}
    env_file = Path(sys.argv[2]) / ".env"
    try:
        if method == "providers:environment":
            return {"result": [provider for provider in PROVIDERS if environment_key(provider, env_file)]}
        if method == "providers:environment-key":
            return {"result": environment_key(request["provider"], env_file)}
        if method == "chat:models":
            return {"result": list_models(request["provider"], env_file, request.get("apiKey"), request.get("custom"))}
        if method == "cases:models":
            from .model_catalog import list_case_models
            return {"result": list_case_models(request["provider"], env_file, request.get("apiKey"))}
        case_id = str(UUID(request["caseId"]))
        chat_id = str(UUID(request.get("chatId", case_id)))
        # The migrated chat keeps its old file and thread ID. New chats get their own
        # checkpoint database in the same folder so they share the case's imported evidence.
        history = "chat.sqlite" if chat_id == case_id else f"chat-{chat_id}.sqlite"
        path = Path(sys.argv[1]) / "evidence" / case_id / history
        return {"result": case_chat(path, chat_id, request, env_file, on_progress)}
    except ChatError as error:
        return {"error": str(error)}


if __name__ == "__main__":
    main()
