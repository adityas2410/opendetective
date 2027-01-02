"""Turn-local native Case Chat tools. No provider messages or credentials enter checkpoints."""

import json
from collections import Counter
import sqlite3
from pathlib import Path

from langchain_core.messages import HumanMessage, ToolMessage
from langchain_core.tools import StructuredTool

from .chat_sources import ChatError, location, read_excerpt
from .chat_search import search_case


def evidence_tools():
    def read_evidence(id: str, start: int = 1, end: int | None = None):
        """Read a case file by ID. Specify original 1-based page, row or line range. Omit end for remainder."""

    def search_case_graph(query: str):
        """Discover connected findings, timelines or semantic matches across evidence. Use a standalone query."""

    def propose_graph_update(source: str, fact: str, subject: str = "", predicate: str = "", object: str = "",
                             start: int = 0, end: int = 0):
        """Offer one new directly supported finding for review. Never writes. Use F number for a saved finding
        or E number from read_evidence with exact original start/end. Give a concise fact and exact names.
        For an entity give subject, for a directed connection give subject, predicate and object, for a
        standalone observation omit all three and quote text verbatim. Call once per independent finding."""

    return [StructuredTool.from_function(f) for f in (read_evidence, search_case_graph, propose_graph_update)]


class TurnTools:
    def __init__(self, directory: Path, request, catalog, env_file, report):
        self.directory = directory
        self.request = request
        self.catalog = catalog
        self.env_file = env_file
        self.report = report
        self.searches = []
        self.saved_support = {}
        self.originals = {}
        self.proposals = []
        self.proposal_results = []
        self.graph_refs = {}
        self.graph_keys = {}
        self.link_audit = []
        self.ranges = []
        self.checked = []
        self.computations = []
        self.cache = {}
        self.csv_calls = 0
        self.count = 0
        selected = set(request.get("mentions", []))
        self.sources = [f for f in catalog.values() if f["format"] == "csv" and f["id"] in selected]
        if not self.sources:
            self.sources = [f for f in catalog.values() if f["format"] == "csv"]
        self.tools = evidence_tools() if catalog else []
        if not request.get("graphUpdates"):
            self.tools = [tool for tool in self.tools if tool.name != "propose_graph_update"]
        if self.sources and request.get("csvTools"):
            from .csv_agent import csv_tools
            self.tools.extend(csv_tools(directory, self.sources))
        self.by_name = {tool.name: tool for tool in self.tools}

    def review(self, kind, recipient, items):
        review = self.request.get("review")
        return bool(review and review(kind, recipient, items))

    def label(self, source, start, end):
        from .chat import source_label
        item = dict(id=source["id"], name=source["name"], format=source["format"], start=start, end=end)
        if item not in self.checked:
            self.checked.append(item)
        return source_label(self.checked.index(item) + 1, item)

    def read(self, args):
        from .chat import read_requests
        specs = read_requests([args], self.catalog, self.ranges)
        if not specs:
            raise ChatError("Unknown file or invalid range. Ask for a specific source.")
        spec = specs[0]
        source = self.catalog[spec["id"]]
        self.report({"stage": "checking", "files": [source["name"]]})
        excerpt = read_excerpt(self.directory, source, spec)
        self.ranges.append(excerpt.excerpt)
        label = self.label(source, excerpt.excerpt["start"], excerpt.excerpt["end"])
        if self.request.get("graphUpdates"):
            from .chat_updates import fingerprint
            self.originals[label.split(":")[0]] = fingerprint(excerpt.block)
        return [label, excerpt.block]

    def prepare_hits(self, hits):
        """Expose only turn-local handles. Keep the finding and source index in the worker."""
        offered = []
        for hit in hits:
            key = hit.pop("_finding", None)
            direct = hit.get("kind") in ("entity", "relationship", "observation")
            if (key and self.request.get("graphUpdates") and direct
                    and not hit.get("inferred") and not hit.get("uncertainty")):
                ref = f"F{len(self.saved_support) + 1}"
                self.saved_support[ref] = key
                hit["findingRef"] = ref
            targets = hit.pop("targets", [])
            labels = Counter((t["kind"], t["label"].casefold()) for t in targets)
            citations = hit.pop("citations")
            hit["sources"] = [self.label(self.catalog[c["id"]], c["start"], c["end"]) for c in citations]
            for item in targets:
                if labels[item["kind"], item["label"].casefold()] != 1:
                    self.link_audit.append({"reason": "ambiguous-finding", "id": item["id"]})
                    continue
                key = (item["revision"], item["kind"], item["id"])
                if key not in self.graph_keys:
                    ref = f"G{len(self.graph_refs) + 1}"
                    citation = citations[0]
                    source = self.catalog[citation["id"]]
                    context = source["name"]
                    if item["kind"] == "relationship":
                        locator = location(source["format"], citation["start"], citation["end"])
                        if locator:
                            context += " ÃƒÆ’Ã†â€™ÃƒÂ¢Ã¢â€šÂ¬Ã…Â¡ÃƒÆ’Ã¢â‚¬Å¡Ãƒâ€šÃ‚Â· " + locator
                    self.graph_keys[key] = ref
                    self.graph_refs[ref] = {**item, "caseId": self.request["caseId"], "support": [],
                                            "context": context}
                ref = self.graph_keys[key]
                target = self.graph_refs[ref]
                for citation in citations:
                    support = {k: citation[k] for k in ("id", "start", "end")}
                    support.update({"findingId": item["findingId"],
                                    "name": self.catalog[citation["id"]]["name"]})
                    if support not in target["support"]:
                        target["support"].append(support)
                offered.append(ref)
                descriptor = {"ref": ref, "kind": item["kind"], "label": item["label"],
                              "evidenceRefs": [source.split(":", 1)[0] for source in hit["sources"]]}
                if item["kind"] == "relationship":
                    descriptor.update({k: item[k] for k in ("from", "to") if k in item})
                hit.setdefault("graphLinks", []).append(descriptor)
        self.link_audit.append({"offered": list(dict.fromkeys(offered))})

    def search(self, query):
        if not isinstance(query, str) or not 0 < len(query.strip()) <= 2000:
            raise ChatError("Supply a short, specific search question.")
        self.report({"stage": "findings"})
        activity = {"graph": "unavailable", "saved": False, "partial": False}
        self.searches.append(activity)
        hits, coverage = search_case(self.directory.parent.parent, self.request["caseId"], self.catalog,
                                     query, self.request.get("retrieval") or {}, self.env_file, self.review, activity, self.report)
        activity["sources"] = [c for hit in hits for c in hit["citations"]]
        self.prepare_hits(hits)
        return [json.dumps({"coverage": coverage, "findings": hits}, ensure_ascii=False)]

    def calculate(self, call):
        if self.csv_calls >= 3:
            raise ChatError("The calculation limit was reached.")
        self.csv_calls += 1
        self.report({"stage": "calculating"})
        computation = self.by_name[call["name"]].invoke(call["args"])
        labels = [self.label(self.catalog[r["id"]], r["start"], r["end"]) for r in computation["references"]]
        self.computations.append(computation)
        return [json.dumps({"sources": labels, **{k: computation[k] for k in ("id", "value", "references")}},
                           ensure_ascii=False)]

    def execute(self, call):
        name, args = call["name"], call["args"]
        if name not in self.by_name or not isinstance(args, dict):
            raise ChatError("Unavailable tool.")
        if name == "read_evidence":
            return self.read(args)
        if name == "search_case_graph":
            return self.search(args.get("query"))
        if name == "propose_graph_update":
            from .chat_updates import ProposalError, propose
            before = len(self.proposals)
            try:
                result = propose(self, args)
            except ProposalError as error:
                self.proposal_results.append(error.code)
                raise
            except (ChatError, ValueError, OSError, TypeError, KeyError, sqlite3.Error):
                self.proposal_results.append("validation_error")
                raise
            self.proposal_results.append("accepted" if len(self.proposals) > before else "already_present")
            return [result]
        return self.calculate(call)

    def batch(self, calls):
        """Execute calls within the saved chat scope and retain each tool call ID."""
        pending, media = [], []
        recipient = self.request["provider"] + " / " + self.request["model"]
        if self.request.get("custom"):
            recipient += " (" + self.request["custom"]["url"] + ")"
        hosted = self.request["provider"] != "ollama"
        if hosted and not self.review("chat", recipient, []):
            raise ChatError("Review sharing for this chat before sending evidence.")
        for call in calls:
            self.count += 1
            args = call["args"]
            if call["name"] == "search_case_graph" and isinstance(args.get("query"), str):
                args = " ".join(args["query"].casefold().split())
            key = json.dumps([call["name"], args], sort_keys=True)
            if key in self.cache:
                pending.append((call, self.cache[key]))
                continue
            try:
                result = self.execute(call)
                parts = []
                for block in result:
                    if isinstance(block, str):
                        parts.append(block)
                    elif block["type"] == "text":
                        parts.append(block["text"])
                    else:
                        media.extend([{"type": "text", "text": parts[0]}, block])
                        parts.append("Visual evidence attached in the following message.")
                value = "\n".join(parts)
                self.cache[key] = value
            except (ChatError, ValueError, OSError, TypeError, KeyError, sqlite3.Error) as error:
                if isinstance(error, ChatError) and call["name"] == "read_evidence" and str(error).startswith("Could not read"):
                    raise
                # A failed CSV query can include a cell value in its error. Do not
                # forward local exception details as an unreviewed tool result.
                value = "Invalid arguments or unavailable evidence. Check the catalog, range or query."
                if isinstance(error, ChatError) and call["name"] in ("read_evidence", "propose_graph_update"):
                    value = str(error)
            pending.append((call, value))
        messages = [ToolMessage(content=value, tool_call_id=call["id"], name=call["name"])
                    for call, value in pending]
        if media:
            messages.append(HumanMessage(content=media))
        return messages
