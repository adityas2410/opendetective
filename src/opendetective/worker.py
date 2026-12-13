"""Read JSON requests from Electron and write one JSON response per line."""

import json
import sys
from pathlib import Path
from uuid import UUID


def main() -> None:
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            print(json.dumps({"id": None, "error": "Invalid JSON"}), flush=True)
            continue

        request_id = request.get("id") if isinstance(request, dict) else None
        try:
            response = {"id": request_id, **dispatch(request)}
        except Exception:
            # Provider exceptions can contain request details. Keep them off the wire and logs.
            response = {"id": request_id, "error": "The local chat worker could not complete the request."}
        print(json.dumps(response), flush=True)


def dispatch(request: object) -> dict:
    if not isinstance(request, dict):
        return {"error": "Unknown method"}
    method = request.get("method")
    if method == "ping":
        return {"result": "pong"}
    if method not in ("chat:load", "chat:send", "chat:models"):
        return {"error": "Unknown method"}
    try:
        from .chat import ChatError, case_chat, list_models
    except ImportError:
        return {"error": "Install the Python chat dependencies in the project's .venv."}
    env_file = Path(sys.argv[2]) / ".env"
    try:
        if method == "chat:models":
            return {"result": list_models(request["provider"], env_file)}
        case_id = str(UUID(request["caseId"]))
        chat_id = str(UUID(request.get("chatId", case_id)))
        # The migrated chat keeps its old file and thread ID. New chats get their own
        # checkpoint database in the same folder so they share the case's imported evidence.
        history = "chat.sqlite" if chat_id == case_id else f"chat-{chat_id}.sqlite"
        path = Path(sys.argv[1]) / "evidence" / case_id / history
        return {"result": case_chat(path, chat_id, request, env_file)}
    except ChatError as error:
        return {"error": str(error)}


if __name__ == "__main__":
    main()
