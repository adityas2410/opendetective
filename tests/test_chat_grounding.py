import unittest

from opendetective.chat_grounding import bind_links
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
