"""Case-scoped model chat with local LangGraph checkpoints."""

import os
import re
import sys
from pathlib import Path
from typing import TypedDict

from dotenv import dotenv_values
from google import genai
from google.genai.types import HttpOptions
from langchain_core.messages import HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, MessagesState, StateGraph
from openai import OpenAI


PROVIDERS = {
    "gemini": ("Gemini", "GOOGLE_API_KEY"),
    "openai": ("OpenAI", "OPENAI_API_KEY"),
}


class ChatState(MessagesState, total=False):
    provider: str
    model: str
    requested_provider: str
    requested_model: str
    draft: str


class ChatInput(TypedDict):
    requested_provider: str
    requested_model: str
    draft: str


class ChatError(Exception):
    pass


def provider_key(provider: str, env_file: Path) -> str:
    name, variable = PROVIDERS[provider]
    key = os.environ.get(variable) or dotenv_values(env_file).get(variable)
    if not key:
        raise ChatError(f"Set {variable} in the local .env file to use {name}.")
    return key


def is_gemini_chat_model(model_id: str) -> bool:
    # The catalog lists supported methods, but image and audio generators can
    # also advertise generateContent. This chat requires text output.
    model_id = model_id.removeprefix("models/").lower()
    excluded_variants = {"image", "audio", "tts", "live", "omni", "embedding"}
    return (
        model_id.startswith("gemini-")
        and "nano-banana" not in model_id
        and excluded_variants.isdisjoint(model_id.split("-"))
    )


def is_openai_chat_model(model_id: str) -> bool:
    # OpenAI's model list does not declare which endpoint a model supports.
    model_id = model_id.lower()
    text_family = re.match(r"^(?:gpt-[0-9]+o?(?=[.-]|$)|o[0-9]+(?=-|$)|chatgpt-)", model_id)
    excluded_variants = {
        "audio", "realtime", "image", "tts", "transcribe", "instruct", "search",
        "embedding", "moderation", "transcription", "research", "computer", "codex", "diarize",
    }
    return bool(text_family) and excluded_variants.isdisjoint(model_id.split("-"))


def is_chat_model(provider: str | None, model_id: str) -> bool:
    if provider == "openai":
        return is_openai_chat_model(model_id)
    return provider == "gemini" and is_gemini_chat_model(model_id)


def list_models(provider: str, env_file: Path) -> list[dict[str, str]]:
    if provider not in PROVIDERS:
        raise ChatError("Choose a supported provider.")
    name, variable = PROVIDERS[provider]
    key = provider_key(provider, env_file)
    try:
        if provider == "openai":
            with OpenAI(api_key=key, timeout=10, max_retries=0) as client:
                models = [
                    {"id": model.id, "name": model.id}
                    for model in client.models.list() if is_openai_chat_model(model.id)
                ]
        else:
            with genai.Client(api_key=key, http_options=HttpOptions(timeout=10000)) as client:
                models = []
                for model in client.models.list():
                    model_id = (model.name or "").removeprefix("models/")
                    if is_gemini_chat_model(model_id) and "generateContent" in (model.supported_actions or []):
                        models.append({"id": model_id, "name": model.display_name or model_id})
    except Exception as error:
        status = getattr(error, "status_code", None) or getattr(error, "code", None)
        if status in (400, 401, 403):
            raise ChatError(f"{name} denied access to the model list. Check {variable}.") from error
        raise ChatError(f"Could not load {name} models. Try refreshing the list.") from error
    return sorted(models, key=lambda model: (model["name"].casefold(), model["id"]))


def case_chat(path: Path, case_id: str, request: dict, env_file: Path) -> dict:
    def reply(state: ChatState) -> dict:
        provider = state["requested_provider"]
        name, _ = PROVIDERS[provider]
        key = provider_key(provider, env_file)
        message = HumanMessage(content=state["draft"])
        model_args = {"model": state["requested_model"], "api_key": key, "timeout": 12, "max_retries": 2}
        try:
            if provider == "openai":
                model = ChatOpenAI(**model_args, store=False)
            else:
                model = ChatGoogleGenerativeAI(**model_args, vertexai=False)
            answer = model.invoke([*state.get("messages", []), message])
        except Exception as error:
            status = getattr(error, "status_code", None) or getattr(error.__cause__, "code", None)
            if status == 404:
                raise ChatError(f"{name} could not find this model. Choose another model and try again.") from error
            if status == 429:
                raise ChatError(f"{name} reported a rate limit or exhausted quota. Try again later or choose another model.") from error
            if status in (401, 403):
                raise ChatError(f"{name} denied access. Choose another model or check the API key and model permissions.") from error
            if status == 400:
                raise ChatError(f"{name} rejected the chat request. Try another model.") from error
            if status in (500, 502, 503, 504):
                raise ChatError(f"{name} is temporarily unavailable (HTTP {status}). Try again shortly.") from error
            print(f"{name} request failed ({type(error).__name__}).", file=sys.stderr)
            raise ChatError(
                f"{name} could not reply. Check the model, API key, and quota."
            ) from error
        if not answer.text:
            raise ChatError(f"{name} returned no text. Try rephrasing your message or choose another model.")
        return {
            "provider": provider, "model": state["requested_model"],
            "messages": [message, answer], "draft": "",
        }

    builder = StateGraph(ChatState, input_schema=ChatInput)
    builder.add_node("reply", reply)
    builder.add_edge(START, "reply")
    builder.add_edge("reply", END)
    config = {"configurable": {"thread_id": case_id}}
    path.parent.mkdir(parents=True, exist_ok=True)
    with SqliteSaver.from_conn_string(str(path)) as checkpointer:
        graph = builder.compile(checkpointer=checkpointer)
        values = graph.get_state(config).values
        if request["method"] == "chat:send":
            provider = request.get("provider")
            saved_provider = values.get("provider") or ("gemini" if values.get("messages") else None)
            if saved_provider and provider != saved_provider:
                raise ChatError("This chat session is locked to its original provider.")
            if provider not in PROVIDERS:
                raise ChatError("Choose a supported provider.")
            if not is_chat_model(provider, request["model"]):
                raise ChatError("Choose a model that supports text chat.")
            values = graph.invoke({
                "requested_provider": provider, "requested_model": request["model"],
                "draft": request["message"],
            }, config)

    saved_provider = values.get("provider") or ("gemini" if values.get("messages") else None)
    saved_model = values.get("model", "")
    return {
        "provider": saved_provider,
        "model": saved_model if is_chat_model(saved_provider, saved_model) else "",
        "messages": [
            {"role": message.type, "text": message.text}
            for message in values.get("messages", [])
        ],
    }
