"""Read-only case retrieval. Always resolve graph hits against live SQLite citations."""

import logging
import re
import sqlite3
from contextlib import closing

from .graph import graph_connection, index_names, read_findings, workspace_id

# The library supplies node and score. Graph labels are navigation hints, never sources.
TRAVERSAL = """
WITH node, score
WHERE node.workspace=$workspace AND node.caseId=$caseId AND node.evidenceId IN $allowed
  AND node.provider=$provider AND node.embeddingModel=$model
MATCH (revision:ODGraphRevision {workspace:$workspace,caseId:$caseId})
OPTIONAL MATCH (node)<-[:OD_SUPPORTED_BY]-(a:ODGraphNode {workspace:$workspace,caseId:$caseId})
WHERE a.kind <> 'evidence'
OPTIONAL MATCH (a)-[r:OD_RELATIONSHIP]-(b:ODGraphNode {workspace:$workspace,caseId:$caseId})
RETURN revision.revision AS revision, a.id AS nodeId, a.kind AS nodeKind, a.label AS nodeLabel,
       b.id AS otherId, b.kind AS otherKind, b.label AS otherLabel,
       r.id AS edgeId, startNode(r).id AS origin, endNode(r).id AS destination,
       node.id AS hit, node.findingIds AS direct, node.evidenceId AS source,
       a.findingIds AS shared, r.findingIds AS related, b.findingIds AS adjacent,
       r.label AS relation, r.inferred AS inferred, r.uncertainty AS uncertainty, score
ORDER BY score DESC LIMIT 80
"""


def graph_rows(data, case_id, sources, query, settings, env_file, review):
    from neo4j_graphrag.retrievers import VectorCypherRetriever
    from .vector_index import embedding_model

    if settings.get("providerUnavailable"):
        return [], "Case embedding provider unavailable."
    workspace = workspace_id(data)
    index, _ = index_names(workspace, case_id)
    driver, database = graph_connection(settings.get("graphDatabase"))
    provider, model = settings["provider"], settings["embeddingModel"]
    with driver:
        with driver.session(database=database) as session:
            active = session.run("SHOW VECTOR INDEXES YIELD name, state WHERE name=$index "
                                 "AND state='ONLINE' RETURN name", index=index).single()
            if not active:
                return [], "Index is not online."
        retriever = VectorCypherRetriever(driver, index, retrieval_query=TRAVERSAL, neo4j_database=database)
        if provider != "ollama" and not review("embedding", f"{provider} / {model}", [query]):
            return [], "Embedding declined."
        encoder = embedding_model(provider, model, settings.get("apiKey"), env_file)
        vector = encoder.embed_query(query, **({"task_type": "RETRIEVAL_QUERY"} if provider == "gemini" else {}))
        results = retriever.get_search_results(query_vector=vector, top_k=12, query_params={
            "workspace": workspace, "caseId": case_id, "allowed": list(sources), "provider": provider, "model": model,
        })
        return results.records, ""


def rank_results(query, findings, locations, rows, catalog, activity=None):
    """Keep support IDs grouped by graph item. Never use a shared label to infer identity."""
    weights = {}
    nodes = {}
    links = {}
    terms = set(re.findall(r"[\w-]{3,}", query.casefold()))
    terms.difference_update("the what which this that have from with were about and for who was how are can does case".split())
    for key, item in findings.items():
        if locations[key]["evidenceId"] not in catalog:
            continue
        words = set(re.findall(r"[\w-]{3,}", " ".join(str(item.get(k, "")) for k in
                                                      ("text", "subject", "object", "predicate")).casefold()))
        weights[key] = len(terms & words)
    keyword_matches = {key for key, weight in weights.items() if weight}
    graph_matches = set()
    for row in rows:
        if row["source"] not in catalog:
            continue
        for field, bonus in (("direct", 12), ("shared", 8), ("related", 7), ("adjacent", 4)):
            ids = row[field] or []
            for key in ids:
                if key in weights:
                    graph_matches.add(key)
                    weights[key] = max(weights[key], bonus + row["score"])
        # Only offer targets with live, in-scope support. Keep identical labels distinct by ID.
        for prefix, field in (("node", "shared"), ("other", "adjacent")):
            item_id = row.get(prefix + "Id")
            label = row.get(prefix + "Label")
            kind = row.get(prefix + "Kind")
            if not item_id or not label or kind == "evidence":
                continue
            for key in row[field] or []:
                if key in weights:
                    nodes.setdefault(key, {})[item_id] = {
                        "id": item_id, "label": label, "kind": kind, "revision": row["revision"],
                        "findingId": key,
                    }
        support = row["related"]
        if row.get("edgeId") and support and row["relation"] and all(key in weights for key in support):
            links[row["edgeId"]] = row
    selected = [k for k in sorted(weights, key=weights.get, reverse=True) if weights[k] > 0][:18]
    if activity is not None:
        activity["saved"] = bool(keyword_matches.intersection(selected))
        if activity["graph"] == "searched":
            activity["graph"] = "matched" if graph_matches.intersection(selected) else "empty"
    results = []
    for key in selected:
        finding = findings[key]
        results.append({k: finding[k] for k in ("text", "subject", "predicate", "object", "inferred",
                                                 "uncertainty", "kind", "citations") if k in finding})
        if key in nodes:
            results[-1]["targets"] = list(nodes[key].values())
    for edge_id, row in links.items():
        ids = row["related"]
        if set(ids).issubset(selected):
            target = {"id": edge_id, "kind": "relationship", "label": row["relation"],
                      "source": row["origin"], "target": row["destination"],
                      "revision": row["revision"], "findingId": ids[0]}
            start, end = row["nodeLabel"], row["otherLabel"]
            if row["origin"] != row["nodeId"]:
                start, end = end, start
            target.update({"from": start, "to": end})
            results.append({"relationship": row["relation"], "from": start, "to": end, "targets": [target],
                            "inferred": row["inferred"], "uncertainty": row["uncertainty"],
                            "citations": [c for key in ids for c in findings[key]["citations"]]})
    return results


def search_case(data, case_id, catalog, query, settings, env_file, review, activity=None, report=None):
    if activity is None:
        activity = {}
    activity.update(graph="unavailable", saved=False, partial=False)
    database = data / "opendetective.sqlite"
    if not database.is_file():
        return [], "Saved analysis unavailable. Inspect relevant files directly."
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        findings, locations = read_findings(db, case_id)
        indexed = {r[0] for r in db.execute(
            "SELECT DISTINCT evidenceId FROM evidence_search_chunks WHERE caseId=? AND indexed=1", (case_id,))}
        partial = {r[0] for r in db.execute(
            "SELECT evidenceId FROM evidence_search_chunks WHERE caseId=? AND indexed=0", (case_id,))}
        partial.update(r[0] for r in db.execute(
            "SELECT id FROM evidence_processing_jobs WHERE caseId=? AND status!='complete'", (case_id,)))
    rows, status = [], "Indexing incomplete."
    if indexed.intersection(catalog) and settings.get("graphDatabase"):
        try:
            allowed = {key: catalog[key] for key in catalog if key in indexed}
            if report:
                report({"stage": "searching"})
            def authorize(*args):
                approved = review(*args)
                if not approved:
                    activity["graph"] = "declined"
                return approved

            rows, status = graph_rows(data, case_id, allowed, query, settings, env_file, authorize)
            if not status:
                activity["graph"] = "searched"
        except Exception as error:
            logging.getLogger(__name__).warning("Chat graph retrieval unavailable (%s)", type(error).__name__)
            status = "Graph search unavailable."
    elif indexed.intersection(catalog):
        status = "Graph offline."
    missing = [f["name"] for k, f in catalog.items() if k not in indexed or k in partial]
    activity["partial"] = bool(missing)
    if missing:
        status += " Incomplete index coverage: " + ", ".join(missing[:15])
    if not rows:
        status += " Searching saved local findings only. Use direct reads for missing details."
    return rank_results(query, findings, locations, rows, catalog, activity), status.strip()
