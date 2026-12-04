"""Read JSON requests from Electron and write one JSON response per line."""

import json
import sys


def main() -> None:
    for line in sys.stdin:
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            print(json.dumps({"id": None, "error": "Invalid JSON"}), flush=True)
            continue

        if isinstance(request, dict) and request.get("method") == "ping":
            response = {"id": request.get("id"), "result": "pong"}
        else:
            request_id = request.get("id") if isinstance(request, dict) else None
            response = {"id": request_id, "error": "Unknown method"}
        print(json.dumps(response), flush=True)


if __name__ == "__main__":
    main()
