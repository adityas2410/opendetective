"""Discover case analysis and embedding models without generating content."""

from pathlib import Path

from google import genai
from google.genai.types import HttpOptions
from openai import OpenAI

from .chat import (
    COMPATIBLE_URLS, PROVIDERS, NO_API_KEY, ChatError, endpoint_client,
    is_chat_model, provider_key,
)

CASE_PROVIDERS = {"gemini", "openai", "openrouter", "ollama"}

def model_entry(model_id: str, name: str | None = None) -> dict:
    return {"id": model_id, "name": name or model_id}


def gemini_models(key: str) -> dict:
    investigation, embedding = [], []
    with genai.Client(api_key=key, http_options=HttpOptions(timeout=10000)) as client:
        for model in client.models.list():
            model_id = (model.name or "").removeprefix("models/")
            actions = model.supported_actions or []
            name = model.display_name
            if "embedContent" in actions:
                embedding.append(model_entry(model_id, name))
            if ("generateContent" in actions and is_chat_model("gemini", model_id)
                    and {"transcribe", "translate", "robotics", "computer"}.isdisjoint(model_id.lower().split("-"))):
                investigation.append(model_entry(model_id, name))
    return {"investigation": investigation, "embedding": embedding}


def openai_models(key: str) -> dict:
    investigation, embedding = [], []
    with OpenAI(api_key=key, timeout=10, max_retries=0) as client:
        for model in client.models.list():
            if model.id.startswith("text-embedding-"):
                embedding.append(model_entry(model.id))
            elif is_chat_model("openai", model.id):
                investigation.append(model_entry(model.id))
    return {"investigation": investigation, "embedding": embedding}


def openrouter_models(key: str) -> dict:
    investigation, embedding = [], []
    with OpenAI(api_key=key, base_url=COMPATIBLE_URLS["openrouter"], timeout=10, max_retries=0) as client:
        for model in client.models.list():
            architecture = getattr(model, "architecture", None) or {}
            if not isinstance(architecture, dict) or "text" not in (architecture.get("output_modalities") or []):
                continue
            if not is_chat_model("openrouter", model.id):
                continue
            investigation.append(model_entry(model.id, getattr(model, "name", None)))
        result = client.get("/embeddings/models", cast_to=object)
        for model in result["data"]:
            embedding.append(model_entry(model["id"], model.get("name")))
    return {"investigation": investigation, "embedding": embedding}


def ollama_models() -> dict:
    investigation, embedding = [], []
    base_url = "http://127.0.0.1:11434/api"
    with endpoint_client(NO_API_KEY) as client:
        response = client.get(f"{base_url}/tags", timeout=10)
        response.raise_for_status()
        for model in response.json()["models"]:
            model_id = model.get("name") or model.get("model")
            if not isinstance(model_id, str) or not is_chat_model("ollama", model_id) or model.get("remote_model"):
                continue
            details = client.post(f"{base_url}/show", json={"model": model_id}, timeout=10)
            details.raise_for_status()
            capabilities = details.json().get("capabilities") or []
            if "embedding" in capabilities:
                embedding.append(model_entry(model_id))
            if "completion" in capabilities:
                investigation.append(model_entry(model_id))
    return {"investigation": investigation, "embedding": embedding}


def list_case_models(provider: str, env_file: Path, api_key: str | None = None) -> dict:
    if provider not in CASE_PROVIDERS:
        raise ChatError("Choose a provider with supported investigation and embedding model catalogs.")
    key = api_key or provider_key(provider, env_file)
    try:
        if provider == "gemini":
            catalog = gemini_models(key)
        elif provider == "openai":
            catalog = openai_models(key)
        elif provider == "openrouter":
            catalog = openrouter_models(key)
        else:
            catalog = ollama_models()
    except Exception as error:
        name = PROVIDERS[provider][0]
        raise ChatError(f"Could not load the {name} case model catalog. Check the connection and try refreshing.") from error
    for models in catalog.values():
        models.sort(key=lambda model: (model["name"].casefold(), model["id"]))
    return catalog
