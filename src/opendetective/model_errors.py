"""Classify model errors without exposing provider payloads to investigators."""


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


VISUAL_MODEL_ERROR = "The selected model does not support this visual evidence. Change to a model that supports images or PDFs as required, then retry."
CSV_MODEL_ERROR = "The selected model does not support the tool calling required for CSV analysis. Change to a model that supports tool calling, then retry."
