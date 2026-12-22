"""Read JSON requests from Electron and write one JSON response per line."""

from __future__ import annotations

import json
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
            if isinstance(request, dict) and request.get("method") in ("chat:send", "processing:analyze"):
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
    if method in ("graph:load", "graph:remove"):
        from .graph import GraphError, remove_case_graph, sync_case_graph
        try:
            operation = sync_case_graph if method == "graph:load" else remove_case_graph
            return {"result": operation(Path(sys.argv[1]), request["caseId"], Path(sys.argv[2]) / ".env")}
        except (GraphError, ValueError) as error:
            return {"error": str(error)}
    if method == "csv:page":
        from .chat_sources import ChatError
        from .csv_store import csv_page
        try:
            path = Path(sys.argv[1]) / "evidence" / str(UUID(request["caseId"])) / str(UUID(request["evidenceId"]))
            return {"result": csv_page(path, request["page"], build=request.get("build", True))}
        except (ChatError, ValueError, OSError) as error:
            return {"error": str(error)}
    if method not in ("chat:load", "chat:send", "chat:models", "cases:models", "providers:environment", "providers:environment-key",
                      "processing:prepare", "processing:analyze"):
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
        if method in ("processing:prepare", "processing:analyze"):
            from .processing_workflow import stage_workflow
            directory = Path(sys.argv[1]) / "evidence" / case_id
            return {"result": stage_workflow(directory, request, env_file)}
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
