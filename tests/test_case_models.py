import json
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from httpx2 import MockTransport, Response
from openai import DefaultHttpxClient, OpenAI

from opendetective import model_catalog


class CaseModelCatalogTests(unittest.TestCase):
    def test_gemini_uses_supported_actions_for_embedding_models(self):
        with patch.object(model_catalog.genai, "Client") as client:
            client.return_value.__enter__.return_value.models.list.return_value = [
                SimpleNamespace(name="models/gemini-test", display_name="Test", supported_actions=["generateContent"]),
                SimpleNamespace(name="models/gemini-embedding-test", display_name="Embed", supported_actions=["embedContent"]),
                SimpleNamespace(name="models/gemini-test-image", display_name="Image generator", supported_actions=["generateContent"]),
                SimpleNamespace(name="models/gemini-test-transcribe", display_name="Transcribe", supported_actions=["generateContent"]),
            ]
            result = model_catalog.list_case_models("gemini", Path("unused"), "synthetic-key")
        self.assertEqual([model["id"] for model in result["investigation"]], ["gemini-test"])
        self.assertEqual([model["id"] for model in result["embedding"]], ["gemini-embedding-test"])

    def test_openai_distinguishes_chat_and_embedding_families(self):
        with patch.object(model_catalog, "OpenAI") as client:
            client.return_value.__enter__.return_value.models.list.return_value = [
                SimpleNamespace(id=model) for model in ("gpt-6.1-terra", "gpt-5.6-luna", "gpt-5.4-mini", "gpt-5-unknown", "text-embedding-3-small", "gpt-image-1")
            ]
            result = model_catalog.list_case_models("openai", Path("unused"), "synthetic-key")
        self.assertEqual([model["id"] for model in result["investigation"]], ["gpt-5-unknown", "gpt-5.4-mini", "gpt-5.6-luna", "gpt-6.1-terra"])
        self.assertEqual([model["id"] for model in result["embedding"]], ["text-embedding-3-small"])
        self.assertEqual(result["investigation"][0], {"id": "gpt-5-unknown", "name": "gpt-5-unknown"})
        for model in result["investigation"][1:]:
            self.assertTrue(model["imageInput"])
            self.assertTrue(model["toolCalling"])
            self.assertTrue(model["structuredOutput"])

    def test_openrouter_uses_separate_embedding_catalog_and_capabilities(self):
        requests = []

        def respond(request):
            requests.append((request.method, request.url.path))
            if request.url.path == "/api/v1/models":
                return Response(200, json={"data": [
                    {"id": "vendor/vision", "name": "Vision", "architecture": {"input_modalities": ["text", "image"],
                     "output_modalities": ["text"]}, "supported_parameters": ["tools", "structured_outputs"]},
                    {"id": "vendor/image", "architecture": {"output_modalities": ["image"]}},
                ]})
            if request.url.path == "/api/v1/embeddings/models":
                return Response(200, json={"data": [{"id": "vendor/embed", "name": "Embed"}]})
            raise AssertionError(request.url.path)

        def client(**kwargs):
            return OpenAI(**kwargs, http_client=DefaultHttpxClient(transport=MockTransport(respond)))

        with patch.object(model_catalog, "OpenAI", side_effect=client):
            result = model_catalog.list_case_models("openrouter", Path("unused"), "synthetic-key")
        self.assertEqual(requests, [("GET", "/api/v1/models"), ("GET", "/api/v1/embeddings/models")])
        self.assertEqual(result["investigation"], [{"id": "vendor/vision", "name": "Vision", "imageInput": True,
                                                      "toolCalling": True, "structuredOutput": True}])
        self.assertEqual(result["embedding"], [{"id": "vendor/embed", "name": "Embed"}])

    def test_ollama_uses_model_capabilities_and_excludes_cloud(self):
        def respond(request):
            if request.url.path == "/api/tags":
                return Response(200, json={"models": [{"name": name} for name in ("chat:latest", "embed:latest", "other:cloud")]})
            if request.url.path == "/api/show":
                name = json.loads(request.content)["model"]
                self.assertNotEqual(name, "other:cloud")
                return Response(200, json={"capabilities": ["completion", "vision", "tools"] if name == "chat:latest" else ["embedding"]})
            raise AssertionError(request.url.path)

        with patch.object(model_catalog, "endpoint_client", side_effect=lambda _: DefaultHttpxClient(transport=MockTransport(respond))):
            result = model_catalog.list_case_models("ollama", Path("unused"))
        self.assertEqual(result["investigation"], [{"id": "chat:latest", "name": "chat:latest", "imageInput": True, "toolCalling": True}])
        self.assertEqual(result["embedding"], [{"id": "embed:latest", "name": "embed:latest"}])

    def test_provider_without_embedding_catalog_is_rejected(self):
        with self.assertRaisesRegex(model_catalog.ChatError, "embedding model catalogs"):
            model_catalog.list_case_models("anthropic", Path("unused"), "synthetic-key")


if __name__ == "__main__":
    unittest.main()
