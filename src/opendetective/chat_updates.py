"""Evidence-bound additions proposed by Case Chat. Only a local decision can publish."""
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone

from .chat_sources import ChatError, location, read_excerpt
from .graph import (GraphError, load_saved_graph, read_findings, stable_id,
                    validate_graph)
from .graph_generation import normalized_name, semantic_items, with_sources
from .processing_workflow import connect, finish_publication, publication, store_pending, transaction


class ProposalError(ChatError):
    """Only the fixed code is safe to include in application diagnostics."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def original(directory, source, start, end):
    return read_excerpt(directory, source, {"id": source["id"], "start": start, "end": end}).block


def source_chunk(db, case, citation):
    row = db.execute("""
        SELECT c.id FROM evidence_chunks c JOIN evidence e ON e.id=c.evidenceId
        JOIN evidence_processing_jobs j ON j.id=e.id AND j.caseId=e.caseId
        WHERE e.caseId=? AND e.id=? AND c.start<=? AND c.end>=?
        AND c.analyzed=1 AND j.approved=1 AND j.status='complete'
        AND NOT EXISTS (SELECT 1 FROM pending_evidence_removals WHERE id=e.id)
        AND NOT EXISTS (SELECT 1 FROM pending_case_deletions WHERE caseId=e.caseId)
        ORDER BY c.chunkIndex LIMIT 1
    """, (case, citation["id"], citation["start"], citation["end"])).fetchone()
    if not row:
        raise ProposalError("source_unavailable", "The cited evidence must be available and fully processed.")
    return row["id"]


def supported_finding(tools, db, args):
    ref = args["source"]
    case = tools.request["caseId"]
    if ref in tools.saved_support:
        findings, _ = read_findings(db, case)
        saved = findings.get(tools.saved_support[ref])
        if not saved or saved.get("uncertainty") or saved.get("inferred") or saved.get("computationIds"):
            raise ProposalError("original_required", "Read the original source for direct support.")
        if saved["kind"] not in {"entity", "observation", "relationship"}:
            raise ProposalError("indirect_support", "Only directly supported facts qualify.")
        # A financial finding can mention a recorder while its structured edge
        # describes payment. Never substitute that payment for a proposed role.
        for field in ("subject", "predicate", "object"):
            if args[field] and normalized_name(args[field]) != normalized_name(saved.get(field, "")):
                raise ProposalError("saved_role_mismatch", "This finding describes a different role. Use the original E source and exact location.")
        for citation in saved["citations"]:
            source_chunk(db, case, citation)
            if citation["id"] not in tools.catalog:
                raise ProposalError("outside_scope", "The saved record is outside this evidence selection.")
        return saved, None

    if ref not in tools.originals:
        raise ProposalError("unknown_source", "Use a saved findingRef or read the original evidence first.")
    checked = tools.checked[int(ref[1:]) - 1]
    start, end = args.get("start") or checked["start"], args.get("end") or args.get("start") or checked["end"]
    if type(start) is not int or type(end) is not int or not checked["start"] <= start <= end <= checked["end"]:
        raise ProposalError("outside_read_range", "Cite only the original range you read.")
    source = tools.catalog[checked["id"]]
    block = original(tools.directory, source, checked["start"], checked["end"])
    if fingerprint(block) != tools.originals[ref]:
        raise ProposalError("evidence_changed", "The evidence changed. Read it again.")
    if (start, end) != (checked["start"], checked["end"]):
        block = original(tools.directory, source, start, end)
    citation = {"id": source["id"], "name": source["name"], "location": location(source["format"], start, end),
                "start": start, "end": end}
    chunk = source_chunk(db, case, citation)
    triple = {k: args[k] for k in ("subject", "predicate", "object") if args.get(k)}
    if set(triple) not in (set(), {"subject"}, {"subject", "predicate", "object"}):
        raise ProposalError("incomplete_relationship", "Supply both endpoints and the relationship, or a single entity or observation.")
    kind = {0: "observation", 1: "entity", 3: "relationship"}[len(triple)]
    preview = ""
    if block["type"] == "text":
        # Location prefixes are UI metadata, not evidence of an entity.
        text = re.sub(r"(?m)^\w+ \d+: ", "", block["text"])
        if not text.strip():
            raise ProposalError("empty_passage", "Cite a nonempty passage.")

        preview = text.strip()[:400]
        passage = normalized_name(text)
        # Reject invented identifiers and quantities, even if the names are present.
        numbers = set(re.findall(r"\d+", passage))
        if not numbers.issuperset(re.findall(r"\d+", normalized_name(args["fact"]))):
            raise ProposalError("unsupported_number", "Use numbers present in the cited passage.")
        if not triple:
            # An observation can otherwise be arbitrary model prose. Require an
            # extract from the original, allowing punctuation and CSV cell separators.
            def words(value):
                return " ".join(re.findall(r"\w+", value))
            fact = words(normalized_name(args["fact"]))
            if not fact or f" {fact} " not in f" {words(passage)} ":
                raise ProposalError("unquoted_observation", "Use the exact cited wording for a standalone fact.")
        for name in ("subject", "object"):
            if name in triple and normalized_name(triple[name]) not in passage:
                raise ProposalError("unsupported_endpoint", "Use exact names from the cited range.")
    finding = {"kind": kind, "text": args["fact"], "citations": [citation], **triple,
               "provider": tools.request["provider"], "model": tools.request["model"]}
    finding["id"] = stable_id("chat", case, chunk, str(start), str(end),
                              normalized_name(args["fact"]), *map(normalized_name, triple.values()))
    return finding, {"preview": preview, "chunk": chunk, "digest": fingerprint(block)}


def resolve(graph, finding):
    """Build the exact additions for one checkbox, including required endpoints."""
    required = {"relationship": ("subject", "predicate", "object"), "entity": ("subject",)}
    if any(not finding.get(field, "").strip() for field in required.get(finding["kind"], ())):
        raise ProposalError("incomplete_finding", "Read the original record for exact names and roles.")
    nodes, edges = semantic_items(graph)
    names = {}
    for node in nodes:
        names.setdefault(normalized_name(node["label"]), []).append(node)
    additions = []

    def endpoint(label, kind="entity"):
        key = normalized_name(label)
        matches = names.get(key, [])
        if len(matches) > 1 or any(n["kind"] != kind or n.get("inferred") or n.get("uncertainty") for n in matches):
            raise ProposalError("ambiguous_identity", "Ask which record is intended. The graph match is ambiguous.")
        if matches:
            return matches[0]["id"]
        item = {"id": stable_id("chat-node", graph["caseId"], key), "kind": kind, "label": label,
                "findings": [finding]}
        additions.append(item)
        names[key] = [item]
        return item["id"]

    if finding["kind"] == "relationship":
        a, b = endpoint(finding["subject"]), endpoint(finding["object"])
        label = finding["predicate"]
        if a == b:
            raise ProposalError("same_endpoint", "Clarify the two endpoints before linking them.")
        if any(e["source"] == a and e["target"] == b and normalized_name(e["label"]) == normalized_name(label)
               for e in edges):
            return None
        additions.append({"kind": "relationship", "id": stable_id("chat-edge", a, normalized_name(label), b),
                          "label": label, "source": a, "target": b, "findings": [finding]})
    elif finding["kind"] == "entity":
        endpoint(finding["subject"])
    else:
        endpoint(finding["text"], "observation")
    if not additions:
        return None
    if finding["kind"] == "observation":
        for item in (*nodes, *edges):
            if any(f["id"] == finding["id"] or normalized_name(f["text"]) == normalized_name(finding["text"])
                   for f in item["findings"]):
                return None
    return additions


def propose(tools, args):
    if len(tools.proposals) >= 12:
        raise ProposalError("proposal_limit", "The proposal limit was reached.")
    if not isinstance(args.get("source"), str):
        raise ProposalError("missing_source", "Supply a source handle.")
    if any(type(args.get(field, 0)) is not int for field in ("start", "end")):
        raise ProposalError("invalid_range", "Use integer evidence locations.")
    args = args.copy()
    for key in ("fact", "subject", "predicate", "object"):
        value = args.get(key, "")
        if not isinstance(value, str) or len(value) > 500:
            raise ProposalError("invalid_text", "Use a concise finding.")
        args[key] = value.strip()
    if not args["fact"]:
        raise ProposalError("missing_fact", "Supply a supported fact.")
    case = tools.request["caseId"]
    data = tools.directory.parent.parent
    try:
        with closing(connect(data)) as db:
            finding, raw = supported_finding(tools, db, args)
            items = resolve(load_saved_graph(data, case), finding)
    except GraphError as error:
        raise ProposalError("graph_unavailable", "Graph validation unavailable. Skip the proposal.") from error
    if not items or any(p["items"][-1]["id"] == items[-1]["id"] for p in tools.proposals):
        return "Already represented. Skip this proposal."
    tools.proposals.append({"finding": finding, "raw": raw, "items": items, "selected": True})
    return "Proposed for local review only. Answer with the supporting citations."


def save_card(data, chat, turn, proposals):
    with closing(connect(data)) as db:
        db.execute("INSERT OR REPLACE INTO chat_graph_cards(chatId,turnId,state,payload) VALUES (?,?,?,?)",
                   (chat, turn, "pending", json.dumps(proposals)))


def decision_event(db, case, key, decision, selected, result, revision=None):
    """Record only locally determined outcomes. Diagnostics must never block an edit."""
    details = {"chatId": key[0], "turnId": key[1], "decision": decision, "selected": selected, "result": result}
    if revision is not None:
        details["revision"] = revision
    try:
        db.execute("""INSERT INTO app_diagnostics(createdAt,component,event,caseId,details)
                      VALUES (?, 'Chat', 'graph.card.decision', ?, ?)""",
                   (datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                    case, json.dumps(details)))
    except sqlite3.Error:
        # A diagnostics write should never cause a publication retry.
        pass


def dismiss(data, chat):
    with closing(connect(data)) as db, transaction(db):
        rows = db.execute("""SELECT turnId,caseId FROM chat_graph_cards g JOIN case_chats c ON c.id=g.chatId
                             WHERE chatId=? AND state='pending'""", (chat,)).fetchall()
        db.execute("DELETE FROM chat_graph_cards WHERE chatId=? AND state='pending'", (chat,))
        for row in rows:
            decision_event(db, row["caseId"], (chat, row["turnId"]), "follow_up", 0, "dismissed")


def cards(data, chat):
    with closing(connect(data)) as db:
        rows = db.execute("SELECT * FROM chat_graph_cards WHERE chatId=?", (chat,))
        result = {}
        for row in rows:
            items = json.loads(row["payload"])
            if row["state"] == "pending":
                items = [{"fact": p["finding"]["text"], "citations": p["finding"]["citations"],
                          "preview": (p["raw"] or {}).get("preview"),
                          "selected": p["selected"], "changes": describe(p)} for p in items]
            result[row["turnId"]] = {"turn": row["turnId"], "state": row["state"], "items": items,
                                     "token": fingerprint(row["payload"])}
        return result


def describe(proposal):
    f = proposal["finding"]
    changes = []
    for item in proposal["items"]:
        if item["kind"] == "relationship":
            changes.append(f'{f["subject"]} \u2192 {item["label"]} \u2192 {f["object"]}')
        else:
            changes.append(f'Add {item["kind"]} \u00b7 {item["label"]}')
    return changes


def update_card(db, key, state, items):
    db.execute("UPDATE chat_graph_cards SET state=?,payload=? WHERE chatId=? AND turnId=?",
               (state, json.dumps(items), *key))


def recheck(db, directory, graph, findings, proposal, catalog):
    f = proposal["finding"]
    raw = proposal["raw"]
    if raw:
        citation = f["citations"][0]
        source = catalog.get(citation["id"])
        if not source or source_chunk(db, graph["caseId"], citation) != raw["chunk"]:
            raise ChatError("Source unavailable.")
        block = original(directory, source, citation["start"], citation["end"])
        if fingerprint(block) != raw["digest"]:
            raise ChatError("The source changed.")
    elif findings.get(f["id"]) != f:
        raise ChatError("The saved finding changed.")
    else:
        for citation in f["citations"]:
            source_chunk(db, graph["caseId"], citation)
            if citation["id"] not in catalog or not (directory / citation["id"]).is_file():
                raise ChatError("The cited source is no longer available.")
    return resolve(graph, f)


def add_finding(db, proposal):
    f = proposal["finding"]
    payload = {k: v for k, v in f.items() if k not in ("id", "provider", "model")}
    chunk = proposal["raw"]["chunk"]
    db.execute("""INSERT INTO evidence_findings(id,chunkId,ordinal,payload,provider,model)
        SELECT ?,?,COALESCE(MAX(ordinal),-1)+1,?,?,? FROM evidence_findings WHERE chunkId=?""",
               (f["id"], chunk, json.dumps(payload), f["provider"], f["model"], chunk))


def stage(db, directory, request, key, proposals):
    case = request["caseId"]
    graph = load_saved_graph(directory.parent.parent, case)
    record = publication(db, case)
    if db.execute("SELECT 1 FROM graph_cleanup WHERE caseId=?", (case,)).fetchone():
        raise ChatError("Finish evidence removal before applying a graph change.")
    if record["pendingJson"] or record["revision"] != graph["revision"]:
        raise ChatError("Finish the pending graph publication before applying this proposal.")
    findings, _ = read_findings(db, case)
    catalog = {item["id"]: item for item in request["catalog"]}
    revised, changed = [], False
    for proposal in proposals:
        if not proposal["selected"]:
            continue
        try:
            items = recheck(db, directory, graph, findings, proposal, catalog)
        except ChatError as error:
            return "evidence_changed", str(error) + " Ask Chat to check the evidence again."
        if items:
            changed |= items != proposal["items"]
            revised.append({**proposal, "items": items})
    if not revised:
        update_card(db, key, "applied", [])
        return "already_present", "The graph already contains these findings."
    if changed:
        update_card(db, key, "pending", revised)
        return "review_again", "The graph changed. Review the revised additions."

    nodes, edges = semantic_items(graph)
    by_id = {item["id"]: item for item in (*nodes, *edges)}
    links = []
    for proposal in revised:
        f = proposal["finding"]
        if proposal["raw"] and f["id"] not in findings:
            add_finding(db, proposal)
            findings[f["id"]] = f
        for item in proposal["items"]:
            if item["id"] not in by_id:
                by_id[item["id"]] = item
                (edges if item["kind"] == "relationship" else nodes).append(item)
            elif by_id[item["id"]]["kind"] != item["kind"] or by_id[item["id"]]["label"] != item["label"]:
                raise ChatError("The selected additions disagree on a graph label. Approve one at a time.")
            elif f not in by_id[item["id"]]["findings"]:
                by_id[item["id"]]["findings"].append(f)
            if any(link["id"] == item["id"] for link in links):
                continue
            links.append({"caseId": case, "revision": graph["revision"] + 1, "id": item["id"],
                          "label": item["label"], "kind": item["kind"], "findingId": f["id"],
                          "context": f["text"], **{k: item[k] for k in ("source", "target") if k in item}})
    candidate = with_sources(graph, nodes, edges)
    candidate["revision"] += 1
    validate_graph(candidate, findings)
    store_pending(db, case, None, candidate)
    update_card(db, key, "applying", links)
    return None, None


def decide(data, chat, request):
    case = request["caseId"]
    key = (chat, request["turn"])
    decision = request["decision"]
    with closing(connect(data)) as db:
        with transaction(db):
            row = db.execute("""SELECT state,payload FROM chat_graph_cards g JOIN case_chats c ON c.id=g.chatId
                              WHERE chatId=? AND turnId=? AND c.caseId=? AND c.deleting=0""", (*key, case)).fetchone()
            if not row or row["state"] == "applied":
                return {}
            items = json.loads(row["payload"])
            if row["state"] == "pending":
                if decision == "no":
                    db.execute("DELETE FROM chat_graph_cards WHERE chatId=? AND turnId=?", key)
                    decision_event(db, case, key, "no", 0, "dismissed")
                    return {}
                if request.get("token") != fingerprint(row["payload"]):
                    if decision == "yes":
                        decision_event(db, case, key, "yes", 0, "stale_selection")
                    return {"notice": "This proposal changed. Review the current selection."}
                selected = request.get("selected")
                if not isinstance(selected, list) or any(type(i) is not int or not 0 <= i < len(items) for i in selected):
                    raise ChatError("Invalid graph selection.")
                for i, item in enumerate(items):
                    item["selected"] = i in selected
                if decision == "select":
                    update_card(db, key, "pending", items)
                    return {}
                if decision != "yes" or not selected:
                    raise ChatError("Choose a finding to apply.")
                count = len(set(selected))
                outcome, notice = stage(db, data / "evidence" / case, request, key, items)
                if notice:
                    decision_event(db, case, key, "yes", count, outcome)
                    return {"notice": notice}
            elif decision != "yes":
                raise ChatError("An approved change is awaiting publication. Retry the update.")
            else:
                count = len({link["findingId"] for link in items})
                decision = "retry"
        # A retry completes the durable candidate, never a second edit. An import
        # may already have finished this publication after a lost worker response.
        progress = {}
        record = publication(db, case)
        if row["state"] == "applying" and record["revision"] >= items[0]["revision"]:
            current = load_saved_graph(data, case)
            present = {i["id"] for i in (*current["nodes"], *current["relationships"])}
            if not all(link["id"] in present for link in items):
                db.execute("DELETE FROM chat_graph_cards WHERE chatId=? AND turnId=?", key)
                decision_event(db, case, key, decision, count, "removed")
                return {"notice": "A later evidence change removed the approved items."}
            progress["graphUpdated"] = {"caseId": case, "revision": current["revision"],
                                        "nodes": len(current["nodes"]), "relationships": len(current["relationships"])}
        else:
            try:
                finish_publication(db, data, case, request.get("graphDatabase"), progress.update)
            except Exception:
                decision_event(db, case, key, decision, count, "publication_failed")
                raise
        with transaction(db):
            db.execute("UPDATE chat_graph_cards SET state='applied' WHERE chatId=? AND turnId=?", key)
            decision_event(db, case, key, decision, count, "applied", progress["graphUpdated"]["revision"])
        return progress
