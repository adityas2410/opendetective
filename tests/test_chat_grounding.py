import unittest

from opendetective.chat_grounding import bind_links
from opendetective.chat_search import rank_results


def citation(filename, row):
    unit = "page" if filename.endswith(".pdf") else "row"
    return dict(id=filename, name=filename, start=row, end=row, location=f"{unit} {row}")


def company(key, *sources):
    return dict(kind="entity", label="Acme", id=key, support=list(sources))


def payment(row, value):
    return dict(kind="relationship", id=f"edge{row}", label="paid", source="customer", target="carrier",
                support=[citation("Payments.csv", row)], supportText=[f"Paid {value} for delivery"],
                **{"from": "Acme", "to": "Delta"})


class GroundingTests(unittest.TestCase):
    def setUp(self):
        self.lease = citation("Lease.pdf", 1)
        self.delivery = citation("Shipments.csv", 2)
        self.items = {"G1": company("shipper", self.delivery), "G2": company("occupier", self.lease),
                      "G3": payment(2, "$120.00"), "G4": payment(3, "$150.00")}
        self.audit = []

    def check_links(self, text, *refs):
        return bind_links(text, self.items, refs, self.audit)

    def test_mixed_support_and_ambiguous_identity(self):
        body, links = self.check_links(
            "The lease lists [[G1|Acme]]. The shipments identify [[G1|Acme]]. "
            "(Lease.pdf, page 1) (Shipments.csv, row 2)", self.lease, self.delivery)
        self.assertIn("[Acme](#G2)", body)
        self.assertIn("[Acme](#G1)", body)
        self.assertIn("Identity", body)
        self.assertEqual(links["G2"]["id"], "occupier")
        self.assertEqual(self.audit[0]["replacement"], "G2")
        plain, links = self.check_links("See [[G1|Acme]]. (Lease.pdf, page 1) (Shipments.csv, row 2)",
                                        self.lease, self.delivery)
        self.assertFalse(links)
        self.assertNotIn("#G", plain)

    def test_unsupported_name_never_invents_a_replacement(self):
        del self.items["G2"]
        body, links = self.check_links("The lease lists [[G1|Acme]]. (Lease.pdf, page 1)", self.lease)
        self.assertFalse(links)
        self.assertIn("Acme.", body)
        self.assertEqual(self.audit[0]["reason"], "missing-support")

    def test_payment_edges_require_matching_rows_and_direction(self):
        two, three = citation("Payments.csv", 2), citation("Payments.csv", 3)
        text = "Acme paid $120 to Delta and a $150 payment followed. (Payments.csv, row 2) (Payments.csv, row 3)"
        body, links = self.check_links(text, two, three)
        self.assertEqual(set(links), {"G3", "G4"})
        self.assertIn("Acme → paid → Delta", body)
        for claim in ("Delta paid $120 to Acme", "Acme never paid $120 to Delta", "Acme paid $150 to Delta",
                      "Acme paid $120 to Another", "Acme paid $120 million to Delta",
                      "Delta [[G3|paid]] Acme"):
            with self.subTest(claim=claim):
                self.assertFalse(self.check_links(claim + " (Payments.csv, row 2)", two)[1])

    def test_paraphrase_and_broad_excerpt_are_bound_to_the_exact_row(self):
        excerpt = dict(citation("Payments.csv", 3), start=2, end=7)
        body, links = self.check_links("Acme [[G3|made a payment to]] Delta (Payments.csv, row 3)", excerpt)
        self.assertIn("made a payment to", body)
        self.assertEqual(list(links), ["G4"])
        self.assertEqual(links["G4"]["id"], "edge3")
        self.assertNotIn("supportText", links["G4"])

    def test_parallel_edges_are_not_chosen_by_amount_alone(self):
        self.items["G5"] = payment(2, "$120")
        text = "Acme paid $120 to Delta (Payments.csv, row 2)"
        self.assertFalse(self.check_links(text, citation("Payments.csv", 2))[1])
        self.assertEqual(self.audit[0]["reason"], "ambiguous-payment")

    def test_same_named_people_on_same_page_remain_plain_and_citations_are_not_invented(self):
        self.items["G1"]["support"].append(self.lease)
        _, links = self.check_links("Lease: [[G1|Acme]]. (Lease.pdf, page 1)", self.lease)
        self.assertFalse(links)
        self.assertFalse(self.check_links("[[G1|Acme]] (Shipments.csv, row 2)", self.lease)[1])

    def test_same_row_conflicting_endpoints_and_inferences(self):
        self.items["G4"]["source"] = "other"
        two, three = citation("Payments.csv", 2), citation("Payments.csv", 3)
        claim = "Acme [[G3|transferred funds to]] Delta (Payments.csv, row 3)"
        self.assertFalse(self.check_links(claim, three)[1])
        self.assertEqual(self.audit[0]["reason"], "different-endpoints")
        self.items["G3"]["inferred"] = True
        self.assertFalse(self.check_links("Acme paid $120 to Delta (Payments.csv, row 2)", two)[1])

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
