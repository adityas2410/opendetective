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
        hit = dict(source="a", nodeId="merged", nodeKind="entity", nodeLabel="Trigate", revision=7, direct=["a"], shared=["a", "b", "c"], related=["c"], adjacent=[],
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
        self.assertEqual([h["targets"][0]["id"] for h in hits], ["merged", "merged"])
        self.assertEqual([h["targets"][0]["findingId"] for h in hits], ["a", "b"])
        self.assertFalse(any("relationship" in h for h in hits))
        self.assertEqual(chat_search.rank_results("Shipment", findings, locations, [], {"a": {}}), [findings["a"]])

    def test_namesakes_and_parallel_edges_keep_exact_ids_and_direction(self):
        findings = {k: {"text": k, "citations": [{"id": k, "start": 1, "end": 1}]} for k in ("lease", "shipment")}
        locations = {k: {"evidenceId": k} for k in findings}
        row = dict(source="lease", direct=[], shared=["lease"], adjacent=["shipment"], related=["shipment"],
                   nodeId="tenant", nodeKind="entity", nodeLabel="Trigate", otherId="payer", otherKind="entity",
                   otherLabel="Trigate", origin="payer", destination="tenant", revision=7, score=.8,
                   relation="Paid", inferred=True, uncertainty="Unverified")
        rows = [dict(row, edgeId=edge) for edge in ("payment1", "payment2")]
        hits = chat_search.rank_results("Who paid?", findings, locations, rows, locations)
        targets = {hit["text"]: hit["targets"][0]["id"] for hit in hits if "text" in hit}
        self.assertEqual(targets, {"lease": "tenant", "shipment": "payer"})
        edges = [hit["targets"][0] for hit in hits if "relationship" in hit]
        self.assertEqual([edge["id"] for edge in edges], ["payment1", "payment2"])
        self.assertEqual((edges[0]["source"], edges[0]["target"]), ("payer", "tenant"))
        self.assertEqual((edges[0]["from"], edges[0]["to"]), ("Trigate", "Trigate"))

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
