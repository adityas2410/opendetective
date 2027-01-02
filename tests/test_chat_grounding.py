import unittest

from opendetective.chat_grounding import bind_links, evidence_navigation
from opendetective.chat_search import rank_results


def citation(filename, row):
    unit = "page" if filename.endswith(".pdf") else "row"
    return dict(id=filename, name=filename, start=row, end=row, location=f"{unit} {row}")


def company(key, *sources):
    return dict(kind="entity", label="Acme", id=key, support=list(sources))


def payment(row):
    return dict(kind="relationship", id=f"edge{row}", label="paid", source="customer", target="carrier",
                support=[citation("Payments.csv", row)],
                **{"from": "Acme", "to": "Delta"})


class GroundingTests(unittest.TestCase):
    def setUp(self):
        self.lease = citation("Lease.pdf", 1)
        self.delivery = citation("Shipments.csv", 2)
        self.items = {"G1": company("shipper", self.delivery), "G2": company("occupier", self.lease),
                      "G3": payment(2), "G4": payment(3)}
        self.audit = []

    def check_links(self, text, *refs):
        return bind_links(text, self.items, refs, self.audit)

    def test_each_occurrence_uses_its_own_handle_even_with_unhelpful_names(self):
        self.lease["name"] = self.delivery["name"] = "document"
        body, links = self.check_links(
            "The shipment lists [[G1|Acme|E1]]. The lease names [[G1|Acme|E2]].", self.lease, self.delivery)
        self.assertIn("[Acme](#G2) [[E1]]", body)
        self.assertIn("[Acme](#G1) [[E2]]", body)
        self.assertIn("Identity", body)
        self.assertEqual(links["G2"]["id"], "occupier")
        self.assertTrue(any(d.get("replacement") == "G2" for d in self.audit))

    def test_nearby_citations_and_source_words_never_authorize_a_link(self):
        for suffix in ("", "|E0", "|E99", "|P1", "|E1|E2", "|Lease.pdf"):
            block = "The lease lists [[G1|Acme" + suffix + "]]. [[E1]] [[E2]] (Lease.pdf, page 1)"
            body, links = self.check_links(block, self.lease, self.delivery)
            self.assertFalse(links)
            self.assertEqual(body, "The lease lists Acme. [[E1]] [[E2]] (Lease.pdf, page 1)")

    def test_unsupported_or_ambiguous_name_keeps_only_valid_citation(self):
        self.items["G1"]["support"].append(self.lease)
        body, links = self.check_links("[[G1|Acme|E1]]", self.lease)
        self.assertNotIn("#G", body)
        self.assertIn("Acme [[E1]]", body)
        self.assertFalse(links)
        del self.items["G2"]
        self.assertFalse(self.check_links("[[G1|Acme|E1]]", citation("Other.pdf", 1))[1])

    def test_payment_requires_explicit_binding_and_correct_direction(self):
        two, three = citation("Payments.csv", 2), citation("Payments.csv", 3)
        text = "Acme paid $120 to Delta and a $150 payment followed. [[E1]] [[E2]]"
        self.assertEqual(self.check_links(text, two, three), (text, {}))
        self.assertFalse(self.check_links("Delta [[G3|paid|E1]] Acme", two)[1])
        body, links = self.check_links("Acme [[G3|paid|E1]] Delta and [[G4|paid|E2]] Delta.", two, three)
        self.assertEqual(set(links), {"G3", "G4"})
        self.assertIn("[paid](#G4) [[E2]]", body)

    def test_broad_read_cannot_choose_a_row_from_a_separate_citation(self):
        excerpt = dict(citation("Payments.csv", 3), start=2, end=7)
        claim = "Acme [[G3|transferred funds to|E1]] Delta (Payments.csv, row 3)"
        self.assertFalse(self.check_links(claim, excerpt)[1])
        body, links = self.check_links(claim, citation("Payments.csv", 3))
        self.assertIn("Acme → paid → Delta", body)
        self.assertEqual(list(links), ["G4"])
        self.items["G4"]["source"] = "other"
        self.assertFalse(self.check_links(claim, citation("Payments.csv", 3))[1])

    def test_payment_amount_cannot_break_a_tie(self):
        self.items["G5"] = payment(2)
        text = "Acme [[G3|paid|E1]] $120 to Delta"
        self.assertFalse(self.check_links(text, citation("Payments.csv", 2))[1])

    def test_cross_file_edge_survives_cutoff_but_requires_active_support(self):
        entries = {str(n): {"text": str(n), "citations": [citation("a", n)]} for n in range(1, 23)}
        locations = {key: {"evidenceId": "a"} for key in entries}
        locations["22"] = {"evidenceId": "b"}
        row = dict(source="a", direct=list(entries), shared=[], adjacent=[], related=["1", "21"], score=1,
                   nodeId="x", nodeLabel="X", otherLabel="Y", origin="x", destination="y", revision=1,
                   edgeId="xy", relation="knows", inferred=False, uncertainty=None)
        hits = rank_results("", entries, locations, [row], {"a": {}, "b": {}})
        self.assertIn("22", [hit.get("text") for hit in hits])
        self.assertEqual([c["start"] for c in hits[-1]["citations"]], [1, 21])
        row["related"] = ["1", "22"]
        self.assertFalse(any("relationship" in h for h in rank_results("", entries, locations, [row], {"a": {}})))


class EvidenceNavigationTests(unittest.TestCase):
    def setUp(self):
        self.ship = citation("Carrier.csv", 2)
        self.lease = citation("Lease.pdf", 1)
        self.targets = {"G1": company("customer", self.ship), "G2": company("occupier", self.lease),
                        "G3": payment(2), "G4": payment(3)}
        for target in self.targets.values():
            target.update(caseId="case", revision=3, findingId="support")
        self.two = dict(citation("Payments.csv", 2), start=1, end=7)
        self.three = dict(self.two, location="row 3")

    def render(self, body, *citations):
        return evidence_navigation(body, citations, self.targets, {}, [])

    def test_count_only_navigable_occurrences(self):
        from opendetective.chat_grounding import answer_link_count
        body = ("[Acme](#G1) [Acme](#G1) [Other](#G1) [Unknown](#G9) "
                "`[Acme](#G1)`\n```\n[Acme](#G1)\n```")
        body = body.replace("Acme", self.targets["G1"]["label"])
        self.assertEqual(answer_link_count(body, self.targets, "case"), 2)
        self.assertEqual(answer_link_count(body, self.targets, "other"), 0)

    def test_overlapping_reads_preserve_row_links_on_reopen(self):
        from langchain_core.messages import AIMessage
        from opendetective.chat import transcript_message
        rows = [self.two, self.three, citation("Payments.csv", 2), citation("Payments.csv", 3)]
        body = "Acme paid Delta (Payments.csv, row 2).\nAcme paid Delta (Payments.csv, row 3)."
        rendered, links = self.render(body, *rows)
        self.assertEqual(set(links), {"G3", "G4"})
        saved = AIMessage(content=body, additional_kwargs={"citations": rows,
            "graphAudit": {"navigationVersion": 3, "offered": self.targets}})
        self.assertEqual(transcript_message(saved)["text"], rendered)
        self.assertEqual(saved.text, body)
        other = dict(self.two, id="different-file")
        self.assertFalse(self.render(body, self.two, other)[1])

    def test_next_sentence_starts_below_graph_links(self):
        claim = "Acme paid Delta (Payments.csv, row 2)."
        body, _ = self.render(claim + " Another payment followed (Payments.csv, row 3).", self.two, self.three)
        self.assertTrue(body.startswith(claim + "  \n"))
        self.assertIn("](#G3)  \nAnother payment followed", body)
        self.assertTrue(body.endswith("](#G4)"))

    def test_reopen_repairs_only_generated_graph_lines(self):
        from langchain_core.messages import AIMessage
        from opendetective.chat import transcript_message
        text = "Acme [paid](#G3) Delta.  \n[Acme → paid → Delta](#G3) · row 2 Another claim."
        reply = AIMessage(content=text, additional_kwargs={
            "graphAudit": {"navigationVersion": 1}, "citations": [self.two],
            "graphLinks": {"G3": dict(self.targets["G3"], context="Payments.csv · row 2")}})
        entry = transcript_message(reply)
        self.assertEqual(entry["text"], text.replace(" · row 2 Another", "  \nAnother"))
        self.assertEqual(reply.text, text)

    def test_ordinary_prose_with_citations_does_not_need_model_handles(self):
        body = "Acme shipped (Carrier.csv, row 2). Acme occupied the site (Lease.pdf, page 1)."
        result, links = self.render(body, self.lease, self.ship)
        self.assertIn("[Acme](#G1) shipped", result)
        self.assertIn("[Acme](#G2) occupied", result)
        self.assertEqual(set(links), {"G1", "G2"})
        self.assertEqual(result.count("(Carrier.csv, row 2)"), 1)
        self.assertEqual(result.count("(Lease.pdf, page 1)"), 1)

    def test_two_namesakes_on_one_page_do_not_create_navigation(self):
        self.targets["G1"]["support"].append(self.lease)
        body = "Acme appears here (Lease.pdf, page 1)"
        self.assertEqual(self.render(body, self.lease), (body, {}))

    def test_new_reply_storage_and_reopen_have_the_same_links(self):
        from langchain_core.messages import AIMessage
        from opendetective.chat import transcript_message
        body, links = self.render("Acme paid Delta (Payments.csv, row 2)", self.two)
        reply = AIMessage(content=body, additional_kwargs={
            "graphAudit": {"offered": self.targets, "navigationVersion": 1},
            "citations": [self.two], "graphLinks": links})
        entry = transcript_message(reply)
        self.assertEqual(entry["text"], body)
        self.assertEqual(list(entry["graphLinks"]), ["G3"])
        self.assertEqual(entry["text"].count("(Payments.csv, row 2)"), 1)

    def test_saved_labels_are_hidden_but_metadata_and_file_citations_survive(self):
        from langchain_core.messages import AIMessage
        from opendetective.chat import transcript_message
        text = ("Acme (Lease.pdf, page 1)  \n[Acme](#G2) · Lease.pdf  \n"
                "[Acme → paid → Delta](#G3) · row 2\n[Unknown](#G99) · page 3")
        links = {"G2": dict(self.targets["G2"], context="Lease.pdf · page 1"),
                 "G3": dict(self.targets["G3"], context="Payments.csv · row 2")}
        reply = AIMessage(content=text, additional_kwargs={
            "graphAudit": {"navigationVersion": 2}, "citations": [self.lease], "graphLinks": links})
        entry = transcript_message(reply)
        self.assertEqual(entry["text"], text.replace(" · Lease.pdf", "").replace(" · row 2", ""))
        self.assertEqual(entry["graphLinks"], links)
        self.assertEqual(reply.text, text)

    def test_grouped_namesakes_stay_source_qualified(self):
        body = "Acme appears twice. (Lease.pdf, page 1) (Carrier.csv, row 2)"
        result, links = self.render(body, self.lease, self.ship)
        self.assertTrue(result.startswith(body))
        self.assertIn("[Acme](#G1)", result)
        self.assertIn("[Acme](#G2)", result)
        self.assertNotIn(" · ", result)
        self.assertEqual(links["G1"]["context"], "Carrier.csv · row 2")
        self.assertEqual(links["G2"]["context"], "Lease.pdf · page 1")
        self.assertEqual({t["id"] for t in links.values()}, {"customer", "occupier"})

    def test_payments_without_handles_preserve_exact_row_direction_and_green_sources(self):
        body = "Payments to Delta. (Payments.csv, row 3) (Payments.csv, row 2)"
        result, links = self.render(body, self.two, self.three)
        self.assertTrue(result.startswith(body))
        self.assertEqual(links["G3"]["id"], "edge2")
        self.assertTrue(links["G4"]["context"].endswith("row 3"))
        self.assertEqual(result.count("[Acme → paid → Delta]"), 2)
        self.assertNotIn("support", links["G3"])
        self.assertFalse(self.render(body, dict(self.two, id="another"))[1])

    def test_discontinuous_rows_and_ambiguous_sources(self):
        grouped = dict(self.two, location="rows 2, 4")
        text = "Acme paid Delta (Payments.csv, rows 2, 4)"
        self.assertEqual(set(self.render(text, grouped)[1]), {"G3"})
        self.assertFalse(self.render(text, grouped, dict(grouped, id="other"))[1])
        self.assertFalse(self.render(text, dict(grouped, end=2))[1])

    def test_filenames_alone_code_and_uncited_text_do_not_create_targets(self):
        for message in ("Acme (Lease.pdf, page 1)", "Acme (Carrier.csv, row 3)",
                        "Acme\n(Other.csv, row 2)", "`Acme` (Carrier.csv, row 2)",
                        "```\nAcme (Carrier.csv, row 2)\n```", "Acme tells us nothing."):
            self.assertEqual(self.render(message, self.ship), (message, {}))

    def test_reopened_chat_uses_the_audit_without_mutating_the_saved_reply(self):
        from copy import deepcopy
        from langchain_core.messages import AIMessage
        from opendetective.chat import transcript_message
        reply = AIMessage(content="Acme (Lease.pdf, page 1)", additional_kwargs={
            "graphAudit": {"offered": self.targets}, "citations": [self.lease],
            "activity": {"files": [], "attempted": True}})
        before = deepcopy(reply)
        entry = transcript_message(reply)
        self.assertEqual(reply, before)
        self.assertIn("[Acme](#G2)", entry["text"])
        self.assertEqual(entry["graphLinks"]["G2"]["id"], "occupier")
        self.assertNotIn("graphAudit", entry)
        self.assertEqual(entry, transcript_message(reply))
