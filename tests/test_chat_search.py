import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock
from uuid import uuid4

from opendetective import chat_search


class RetrievalTests(unittest.TestCase):
    def test_shared_support_is_scoped_and_uses_original_locations(self):
        findings = {key: {"text": text, "citations": [{"id": key, "start": row, "end": row}]}
                    for key, text, row in (("a", "Shipment A-12", 4), ("b", "Payment", 7), ("c", "Private", 9))}
        locations = {k: {"evidenceId": k} for k in findings}
        hit = dict(source="a", entity="merged", direct=["a"], shared=["a", "b", "c"], related=["c"], adjacent=[],
                   relation="Unapproved", score=.91)
        catalog = {"a": {}, "b": {}}
        for query, rows, expected, saved in (
            ("unrelated", [hit], "matched", False),
            ("Shipment", [hit], "matched", True),
            ("Shipment", [], "empty", True),
            ("unrelated", [], "empty", False),
        ):
            activity = {"graph": "searched"}
            hits = chat_search.rank_results(query, findings, locations, rows, catalog, activity)
            self.assertEqual(activity, {"graph": expected, "saved": saved})
        hits = chat_search.rank_results("Shipment", findings, locations, [hit], catalog)
        self.assertEqual([h["citations"][0]["start"] for h in hits], [4, 7])
        self.assertEqual([h["graphEntityIds"] for h in hits], [["merged"], ["merged"]])
        self.assertEqual(chat_search.rank_results("Shipment", findings, locations, [], {"a": {}}), [findings["a"]])

    def test_query_embedding_only_after_online_index_and_review(self):
        settings = {"provider": "openai", "embeddingModel": "case-model"}
        case = str(uuid4())
        driver = MagicMock()
        review = MagicMock(return_value=False)
        with patch.object(chat_search, "graph_connection", return_value=(driver, "neo4j")), \
                patch("opendetective.vector_index.embedding_model") as embed, \
                patch("neo4j_graphrag.retrievers.VectorCypherRetriever") as retriever:
            run = lambda: chat_search.graph_rows(Path.cwd(), case, {"a": {}}, "question", settings, Path(), review)
            online = driver.session.return_value.__enter__.return_value.run.return_value.single
            online.return_value = None
            run()
            review.assert_not_called()
            online.return_value = {"name": "online"}
            run()
            embed.assert_not_called()
            review.return_value = True
            run()
            embed.return_value.embed_query.assert_called_once_with("question")
            params = retriever.return_value.get_search_results.call_args.kwargs["query_params"]
            self.assertEqual((params["caseId"], params["allowed"]), (case, ["a"]))
