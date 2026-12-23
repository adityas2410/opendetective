"""Record model request timing and safe diagnostic metadata for case processing."""

from time import monotonic

from .model_errors import error_diagnostics


def traced_model_call(record, operation, provider, model, call):
    if record is None:
        return call()
    details = {"operation": operation, "provider": provider, "model": model}
    record("model.request", **details)
    started = monotonic()
    try:
        result = call()
    except Exception as error:
        record("model.failed", **details, elapsedMs=round((monotonic() - started) * 1000), **error_diagnostics(error))
        raise
    usage = getattr(result, "usage_metadata", None)
    tokens = {key: value for key in ("input_tokens", "output_tokens", "total_tokens")
              if isinstance(usage, dict) and type(value := usage.get(key)) is int}
    record("model.completed", **details, elapsedMs=round((monotonic() - started) * 1000), **tokens)
    return result
