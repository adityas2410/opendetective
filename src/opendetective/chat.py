"""Case-scoped Gemini chat with local LangGraph checkpoints."""

import os
import sys
from pathlib import Path
from typing import TypedDict

from dotenv import dotenv_values
from google import genai
from google.genai.types import HttpOptions
from langchain_core.messages import HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, MessagesState, StateGraph


class ChatState(MessagesState, total=False):
    provider: str
    model: str
    requested_model: str
    draft: str


class ChatInput(TypedDict):
    requested_model: str
    draft: str


class ChatError(Exception):
    pass


def gemini_key(env_file: Path) -> str:
    key = os.environ.get("GOOGLE_API_KEY") or dotenv_values(env_file).get("GOOGLE_API_KEY")
    if not key:
        raise ChatError("Set GOOGLE_API_KEY in the local .env file to use Gemini.")
    return key


def list_models(provider: str, env_file: Path) -> list[dict[str, str]]:
    if provider != "gemini":
        raise ChatError("Choose a supported provider.")
    key = gemini_key(env_file)
    try:
        with genai.Client(api_key=key, http_options=HttpOptions(timeout=10000)) as client:
            models = []
            for model in client.models.list():
                model_id = (model.name or "").removeprefix("models/")
                if model_id.startswith("gemini-") and "generateContent" in (model.supported_actions or []):
                    models.append({"id": model_id, "name": model.display_name or model_id})
    except Exception as error:
        status = getattr(error, "code", None)
        if status in (400, 401, 403):
            raise ChatError("Gemini denied access to the model list. Check GOOGLE_API_KEY.") from error
        raise ChatError("Could not load Gemini models. Try refreshing the list.") from error
    return sorted(models, key=lambda model: (model["name"].casefold(), model["id"]))


def case_chat(path: Path, case_id: str, request: dict, env_file: Path) -> dict:
    def reply(state: ChatState) -> dict:
        key = gemini_key(env_file)
        message = HumanMessage(content=state["draft"])
        model = ChatGoogleGenerativeAI(
            model=state["requested_model"], api_key=key, vertexai=False, timeout=12, max_retries=2,
        )
        try:
            answer = model.invoke([*state.get("messages", []), message])
        except Exception as error:
            status = getattr(error.__cause__, "code", None)
            if status == 404:
                raise ChatError("Gemini could not find this model. Choose another model and try again.") from error
            if status == 429:
                raise ChatError("Gemini reported a rate limit or exhausted quota. Try again later or choose another model.") from error
            if status in (401, 403):
                raise ChatError("Gemini denied access. Choose another model or check the API key and model permissions.") from error
            if status == 400:
                raise ChatError("Gemini rejected the chat request.") from error
            if status in (500, 502, 503, 504):
                raise ChatError(f"Gemini is temporarily unavailable (HTTP {status}). Try again shortly.") from error
            print(f"Gemini request failed ({type(error).__name__}).", file=sys.stderr)
            raise ChatError(
                "Gemini could not reply. Check the model ID, API key, and quota."
            ) from error
        if not answer.text:
            raise ChatError("Gemini returned no text. Try rephrasing your message.")
        return {
            "provider": "gemini", "model": state["requested_model"],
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
            if provider != "gemini":
                raise ChatError("Choose a supported provider.")
            values = graph.invoke({"requested_model": request["model"], "draft": request["message"]}, config)

    return {
        "provider": values.get("provider") or ("gemini" if values.get("messages") else None),
        "model": values.get("model", ""),
        "messages": [
            {"role": message.type, "text": message.text}
            for message in values.get("messages", [])
        ],
    }
