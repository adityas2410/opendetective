"""Execute bounded pandas computations using a local Docker container."""

import csv
import io
import json
import subprocess
import threading
from pathlib import Path
from uuid import UUID, uuid4

from .chat_sources import ChatError
from .evidence_processing import csv_profile


IMAGE = "opendetective-csv-sandbox:3"
MAX_OUTPUT = 32 * 1024
MAX_CODE = 12_000
MAX_SECONDS = 45
TOOL_DESCRIPTION = """Run a local pandas computation on the selected CSV evidence. Input code is Python.
The sandbox provides pandas as pd, tables keyed by evidence ID, and df for a single file.
Cells are strings to preserve exact values. Use pd.to_numeric or pd.to_datetime as needed.
Each table has __source_id__ and __source_row__ columns (original records, header is row 1).
Preserve these columns for filtering and joins. Set result to a JSON-compatible dictionary
{"value": computed values or concise summary, "references": [{"id": evidence ID, "start": row,
"end": row}]} with the source rows or ranges used. Keep results small. No other files or network
are available. Never copy large datasets into the result. Example reference for a nonempty single
table: {"id": str(df["__source_id__"].iloc[0]), "start": int(df["__source_row__"].min()),
"end": int(df["__source_row__"].max())}. Set result directly; ordinary print output is discarded."""


def docker_command() -> list[str]:
    try:
        info = subprocess.run(["docker", "context", "inspect"], capture_output=True, text=True, timeout=10, check=True)
        context = json.loads(info.stdout)[0]
        endpoint = context["Endpoints"]["docker"]["Host"]
        if not endpoint.startswith(("unix:///", "npipe:////./pipe/")):
            raise ChatError("Select a local Docker engine for CSV processing.")
        command = ["docker", "--context", context["Name"]]
        engine = subprocess.run([*command, "info", "--format", "{{.OSType}}"], capture_output=True,
                                text=True, timeout=10, check=True)
        if engine.stdout.strip() != "linux":
            raise ChatError("Switch Docker to Linux containers to analyze CSV evidence.")
        return command
    except ChatError:
        raise
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError) as error:
        raise ChatError("Start Docker Desktop to analyze CSV evidence, then retry.") from error


def ensure_image(command: list[str], project_directory: Path):
    try:
        inspected = subprocess.run([*command, "image", "inspect", IMAGE], stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, timeout=15)
        if inspected.returncode == 0:
            return
        context = project_directory / "docker" / "csv-sandbox"
        subprocess.run([*command, "build", "--tag", IMAGE, str(context)], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=300, check=True)
    except (OSError, subprocess.SubprocessError) as error:
        raise ChatError("Could not prepare the local CSV sandbox image. Check Docker and retry.") from error


def run_container(command: list[str], mounts: list[str], payload: dict) -> dict:
    name = f"opendetective-csv-{uuid4().hex}"
    args = [*command, "run", "--rm", "--name", name, "-i", "--network", "none", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534",
            "--pids-limit", "64", "--memory", "768m", "--memory-swap", "768m", "--cpus", "1",
            "--tmpfs", "/tmp:rw,nosuid,noexec,size=64m", *mounts, "--pull", "never", IMAGE]
    try:
        process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    except OSError as error:
        raise ChatError("Could not start the CSV sandbox. Check Docker and retry.") from error

    output = bytearray()
    exceeded = threading.Event()

    def read_output():
        assert process.stdout is not None
        try:
            while data := process.stdout.read(4096):
                if len(output) + len(data) > MAX_OUTPUT:
                    exceeded.set()
                    process.kill()
                    return
                output.extend(data)
        except (OSError, ValueError):
            pass

    def write_input():
        assert process.stdin is not None
        try:
            with process.stdin:
                process.stdin.write(json.dumps(payload).encode())
        except (OSError, ValueError):
            pass

    reader = threading.Thread(target=read_output, daemon=True)
    writer = threading.Thread(target=write_input, daemon=True)
    reader.start()
    writer.start()
    try:
        process.wait(timeout=MAX_SECONDS)
        reader.join(timeout=2)
        if exceeded.is_set():
            raise ChatError("CSV computation exceeded the output limit. Return a smaller result.")
        if process.returncode != 0:
            raise ChatError("CSV computation failed or exceeded its resource limits. Check Docker and retry.")
        result = json.loads(output)
        if not isinstance(result, dict):
            raise ValueError("invalid result")
        if "error" in result:
            diagnostic = result["error"]
            if not isinstance(diagnostic, str):
                diagnostic = "Invalid calculation result."
            raise ChatError(f"CSV calculation failed: {diagnostic[:500]}")
        return result
    except subprocess.TimeoutExpired as error:
        raise ChatError("CSV computation exceeded the execution time limit.") from error
    except (ValueError, UnicodeError) as error:
        raise ChatError("CSV computation returned an invalid or oversized result.") from error
    finally:
        if process.poll() is None:
            process.kill()
        try:
            subprocess.run([*command, "rm", "--force", name], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
        except (OSError, subprocess.SubprocessError):
            pass
        reader.join(timeout=2)
        writer.join(timeout=2)
        if process.stdout:
            process.stdout.close()
        if process.stdin and not process.stdin.closed:
            process.stdin.close()
        try:
            process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def run_csv_analysis(directory: Path, sources: list[dict], code: str, project_directory: Path) -> dict:
    if not isinstance(code, str) or not 0 < len(code.strip()) <= MAX_CODE:
        raise ChatError("Enter a bounded Python computation for the CSV evidence.")
    if not sources or len(sources) > 8:
        raise ChatError("Choose up to eight CSV files in the current case.")
    mounts = []
    limits = {}
    names: dict[str, list[str]] = {}
    for index, source in enumerate(sources):
        source_id = str(UUID(source["id"]))
        path = directory / source_id
        if source["format"] != "csv" or source_id in limits or not path.is_file() or path.resolve().parent != directory.resolve():
            raise ChatError("A selected CSV file is unavailable in this case.")
        _, limits[source_id] = csv_profile(path)
        names.setdefault(source["name"], []).append(source_id)
        fields = io.StringIO()
        csv.writer(fields, lineterminator="").writerow(["type=bind", f"source={path.resolve()}",
                                                        f"target=/evidence/{index}.csv", "readonly"])
        mounts.extend(["--mount", fields.getvalue()])
    command = docker_command()
    ensure_image(command, project_directory)
    result = run_container(command, mounts, {"ids": list(limits), "code": code})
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
        verified.append({"id": source_id, "start": start, "end": end})
    return {"id": str(uuid4()), "code": code, "value": result["value"], "references": verified}
