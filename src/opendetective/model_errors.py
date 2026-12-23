"""Classify model errors without exposing provider payloads to investigators."""

import re
import traceback
from pathlib import Path


def _causes(error: BaseException):
    for _ in range(5):
        yield error
        if error.__cause__ is None:
            return
        error = error.__cause__


def provider_status(error: BaseException) -> int | None:
    for cause in _causes(error):
        for value in (getattr(cause, "status_code", None), getattr(cause, "code", None)):
            if isinstance(value, int):
                return value
            if isinstance(value, str) and value.isdigit():
                return int(value)
    return None


def provider_request_id(error: BaseException) -> str | None:
    return next((value for cause in _causes(error)
                 if isinstance(value := getattr(cause, "request_id", None), str)
                 and re.fullmatch(r"req_[a-zA-Z0-9_-]{1,80}", value)), None)


def request_timed_out(error: BaseException) -> bool:
    return provider_status(error) in (408, 504) or any(
        isinstance(cause, TimeoutError) or type(cause).__name__ in (
            "APITimeoutError", "ReadTimeout", "ConnectTimeout", "WriteTimeout", "PoolTimeout", "DeadlineExceeded"
        ) for cause in _causes(error))


def connection_failed(error: BaseException) -> bool:
    return any(isinstance(cause, ConnectionError) or type(cause).__name__ in (
        "APIConnectionError", "ConnectError", "NetworkError", "RemoteProtocolError", "ServiceUnavailable"
    ) for cause in _causes(error))


def error_diagnostics(error: BaseException) -> dict:
    """Only record exception metadata, never raw provider messages or request bodies."""
    causes = list(_causes(error))
    frames = traceback.extract_tb(causes[-1].__traceback__)[-5:]
    status = provider_status(error)
    code = next((value for cause in causes if isinstance(value := getattr(cause, "code", None), str)
                 and re.fullmatch(r"[a-z][a-z0-9_]{1,63}", value)), None)
    if request_timed_out(error):
        category = "timeout"
    elif status == 429:
        category = "rate_limit_or_quota"
    elif status in (401, 403):
        category = "access_denied"
    elif status is not None:
        category = "provider_response"
    elif connection_failed(error):
        category = "connection"
    else:
        category = "error"
    return {
        "exceptionTypes": [type(cause).__name__ for cause in causes],
        "httpStatus": status, "providerCode": code, "requestId": provider_request_id(error), "category": category,
        "stack": [f"{Path(frame.filename).name}:{frame.lineno} in {frame.name}" for frame in frames],
    }


def _description(error: BaseException) -> str:
    return " ".join(str(cause).lower() for cause in _causes(error))


def request_too_large(error: BaseException) -> bool:
    status = provider_status(error)
    description = _description(error)
    return status == 413 or (status in (None, 400, 422) and any(phrase in description for phrase in (
        "context_length_exceeded", "maximum context", "context window", "input token count", "too many tokens",
        "request too large", "payload too large", "payload size exceeds", "maximum file size", "request entity too large",
    )))


def rejected_feature(error: BaseException, feature: str) -> bool:
    if provider_status(error) not in (None, 400, 404, 422) or request_too_large(error):
        return False
    if any(isinstance(cause, NotImplementedError) for cause in _causes(error)):
        return True
    description = _description(error)
    terms = ("tool", "function call", "function_call") if feature == "tools" else (
        "image", "vision", "multimodal", "pdf", "file input", "input_file", "visual evidence",
    )
    rejection = ("not support", "not currently support", "doesn't support", "doesn't currently support", "unsupported",
                 "not available", "not enabled", "not allowed", "no endpoints found", "only supports", "cannot use")
    return any(term in description for term in terms) and any(phrase in description for phrase in rejection)


def csv_request_error(error: BaseException, *, after_tool: bool) -> str | None:
    status = provider_status(error)
    if request_too_large(error):
        return None
    description = _description(error)
    if status in (400, 422) and any(phrase in description for phrase in (
        "invalid schema", "invalid function parameters", "invalid tool schema", "invalid tool definition",
        "invalid function definition", "invalid_function_parameters",
    )):
        message = "The provider rejected the CSV calculation tool definition."
    elif status in (400, 422) and any(phrase in description for phrase in (
        "function_call_output", "tool_call_id", "tool calls must", "reasoning item", "no tool output found",
        "following tool calls", "function call output",
    )):
        message = "The provider rejected the conversation containing the CSV calculation results."
    elif rejected_feature(error, "tools"):
        return CSV_MODEL_ERROR
    elif status in (400, 422):
        stage = "while returning calculation results" if after_tool else "before running a calculation"
        message = f"The provider rejected the CSV analysis request {stage} (HTTP {status})."
    else:
        return None
    request_id = provider_request_id(error)
    return f"{message} Retry the file. If it happens again, report this error." + (f" Request ID: {request_id}." if request_id else "")


VISUAL_MODEL_ERROR = "The selected model does not support this visual evidence. Change to a model that supports images or PDFs as required, then retry."
CSV_MODEL_ERROR = "The selected model does not support the tool calling required for CSV analysis. Change to a model that supports tool calling, then retry."
