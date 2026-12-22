"""Publish saved evidence findings as a case-scoped Neo4j graph."""

import hashlib
import json
import os
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

from dotenv import dotenv_values
from jsonschema import Draft202012Validator
from neo4j import GraphDatabase
from neo4j.exceptions import Neo4jError, DriverError


class GraphError(Exception):
    pass


ITEM_FIELDS = {
    "id": {"type": "string", "minLength": 1},
    "label": {"type": "string", "minLength": 1},
    "findings": {"type": "array", "items": {"$ref": "#/$defs/finding"}},
}
GRAPH_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object", "required": ["schemaVersion", "caseId", "nodes", "relationships"],
    "additionalProperties": False,
    "properties": {
        "schemaVersion": {"const": 1}, "caseId": {"type": "string"},
        "nodes": {"type": "array", "items": {"$ref": "#/$defs/node"}},
        "relationships": {"type": "array", "items": {"$ref": "#/$defs/relationship"}},
    },
    "$defs": {
        "citation": {
            "type": "object", "additionalProperties": False,
            "required": ["id", "name", "start", "end", "location"],
            "properties": {
                "id": {"type": "string"}, "name": {"type": "string"},
                "start": {"type": "integer", "minimum": 1}, "end": {"type": "integer", "minimum": 1},
                "location": {"type": ["string", "null"]},
            },
        },
        "finding": {
            "type": "object", "additionalProperties": False,
            "required": ["id", "kind", "text", "citations", "provider", "model"],
            "properties": {
                "id": {"type": "string"}, "kind": {"enum": ["entity", "relationship", "observation", "inference", "question"]},
                "text": {"type": "string", "minLength": 1},
                "citations": {"type": "array", "minItems": 1, "items": {"$ref": "#/$defs/citation"}},
                "subject": {"type": "string"}, "predicate": {"type": "string"}, "object": {"type": "string"},
                "uncertainty": {"type": "string"}, "provider": {"type": "string"}, "model": {"type": "string"},
                "computationIds": {"type": "array", "items": {"type": "string"}},
            },
            "allOf": [
                {"if": {"properties": {"kind": {"const": "entity"}}}, "then": {"required": ["subject"]}},
                {"if": {"properties": {"kind": {"const": "relationship"}}}, "then": {"required": ["subject", "predicate", "object"]}},
            ],
        },
        "node": {
            "type": "object", "additionalProperties": False, "required": [*ITEM_FIELDS, "kind"],
            "properties": {**ITEM_FIELDS, "kind": {"enum": ["evidence", "entity", "observation", "inference", "question"]}},
        },
        "relationship": {
            "type": "object", "additionalProperties": False, "required": [*ITEM_FIELDS, "kind", "source", "target"],
            "properties": {**ITEM_FIELDS, "kind": {"enum": ["relationship", "citation"]},
                           "source": {"type": "string"}, "target": {"type": "string"}},
        },
    },
}
VALIDATOR = Draft202012Validator(GRAPH_SCHEMA)
FINDING_VALIDATOR = Draft202012Validator({"$defs": GRAPH_SCHEMA["$defs"], "$ref": "#/$defs/finding"})


def stable_id(kind: str, *parts: str) -> str:
    return f"{kind}:{hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()}"


def validate_graph(graph: dict, sources: set[str]) -> None:
    if not VALIDATOR.is_valid(graph):
        raise GraphError("The graph does not match its JSON Schema.")
    node_ids = {node["id"] for node in graph["nodes"]}
    edge_ids = {edge["id"] for edge in graph["relationships"]}
    if len(node_ids) != len(graph["nodes"]) or len(edge_ids) != len(graph["relationships"]) or node_ids & edge_ids:
        raise GraphError("The graph contains duplicate identifiers.")
    for edge in graph["relationships"]:
        if edge["source"] not in node_ids or edge["target"] not in node_ids:
            raise GraphError("A graph relationship has a missing endpoint.")
    for item in (*graph["nodes"], *graph["relationships"]):
        for finding in item["findings"]:
            for citation in finding["citations"]:
                if citation["id"] not in sources or citation["start"] > citation["end"]:
                    raise GraphError("A graph finding references unavailable evidence.")


def build_case_graph(database: sqlite3.Connection, case_id: str) -> tuple[dict, set[str]]:
    """Use analyzed, active findings; entity names are scoped to their original file."""
    database.row_factory = sqlite3.Row
    sources = {row["id"]: row["name"] for row in database.execute("""
        SELECT e.id, e.name FROM evidence e WHERE e.caseId = ?
        AND NOT EXISTS (SELECT 1 FROM pending_evidence_removals r WHERE r.id = e.id)
        AND NOT EXISTS (SELECT 1 FROM pending_case_deletions d WHERE d.caseId = e.caseId)
    """, (case_id,))}
    rows = database.execute("""
        SELECT e.id evidenceId, c.start, c.end, f.id, f.payload, f.provider, f.model
        FROM evidence_findings f JOIN evidence_chunks c ON c.id = f.chunkId
        JOIN evidence e ON e.id = c.evidenceId JOIN evidence_processing_jobs j ON j.id = e.id AND j.caseId = e.caseId
        WHERE e.caseId = ? AND c.analyzed = 1
        AND NOT EXISTS (SELECT 1 FROM pending_evidence_removals r WHERE r.id = e.id)
        AND NOT EXISTS (SELECT 1 FROM pending_case_deletions d WHERE d.caseId = e.caseId)
        ORDER BY e.id, c.chunkIndex, f.ordinal
    """, (case_id,))
    nodes, relationships = {}, {}

    def node(identifier, kind, label):
        return nodes.setdefault(identifier, {"id": identifier, "kind": kind, "label": label, "findings": []})

    def edge(identifier, kind, source, target, label):
        return relationships.setdefault(identifier, {"id": identifier, "kind": kind, "source": source,
                                                      "target": target, "label": label, "findings": []})

    def support(item, evidence, finding):
        if finding not in item["findings"]:
            item["findings"].append(finding)
        reference = edge(stable_id("citation", item["id"], evidence["id"]), "citation",
                         item["id"], evidence["id"], "Cited in")
        if finding not in reference["findings"]:
            reference["findings"].append(finding)

    def entity(label, evidence_id):
        return node(stable_id("entity", evidence_id, " ".join(label.split()).casefold()), "entity", label)

    for row in rows:
        finding = {**json.loads(row["payload"]), "id": row["id"], "provider": row["provider"], "model": row["model"]}
        if not FINDING_VALIDATOR.is_valid(finding):
            raise GraphError("A saved evidence finding has invalid data.")
        evidence_id = row["evidenceId"]
        if any(citation["id"] != evidence_id or not row["start"] <= citation["start"] <= citation["end"] <= row["end"]
               for citation in finding["citations"]):
            raise GraphError("A saved evidence finding has an invalid source citation.")
        evidence = node(f"evidence:{evidence_id}", "evidence", sources[evidence_id])
        evidence["findings"].append(finding)
        kind = finding["kind"]
        if kind == "entity":
            support(entity(finding["subject"], evidence_id), evidence, finding)
        elif kind == "relationship":
            subject, target = entity(finding["subject"], evidence_id), entity(finding["object"], evidence_id)
            support(subject, evidence, finding)
            support(target, evidence, finding)
            edge(f"relationship:{finding['id']}", "relationship", subject["id"], target["id"], finding["predicate"])["findings"].append(finding)
        else:
            support(node(f"finding:{finding['id']}", kind, finding["text"]), evidence, finding)

    graph = {"schemaVersion": 1, "caseId": case_id, "nodes": sorted(nodes.values(), key=lambda item: item["id"]),
             "relationships": sorted(relationships.values(), key=lambda item: item["id"])}
    validate_graph(graph, set(sources))
    return graph, set(sources)


def graph_connection(env_file: Path):
    config = {**dotenv_values(env_file), **os.environ}
    uri = config.get("NEO4J_URI") or "bolt://127.0.0.1:7687"
    endpoint = urlsplit(uri)
    if endpoint.scheme not in ("bolt", "neo4j", "bolt+s", "neo4j+s", "bolt+ssc", "neo4j+ssc") or endpoint.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise GraphError("Configure a local Neo4j URI in .env (for example bolt://127.0.0.1:7687).")
    auth = (config.get("NEO4J_USERNAME") or "neo4j", config.get("NEO4J_PASSWORD") or "change-me")
    return GraphDatabase.driver(uri, auth=auth, connection_timeout=5, max_transaction_retry_time=2), config.get("NEO4J_DATABASE") or "neo4j"


def serialize_items(items):
    return [{**item, "findings": json.dumps(item["findings"], ensure_ascii=False)} for item in items]


def read_graph(transaction, scope, graph):
    nodes = transaction.run("""
        MATCH (n:ODGraphNode {workspace: $workspace, caseId: $caseId})
        RETURN n.id AS id, n.kind AS kind, n.label AS label, n.findings AS findings ORDER BY id
    """, **scope).data()
    edges = transaction.run("""
        MATCH (a:ODGraphNode {workspace: $workspace, caseId: $caseId})-[r:OD_RELATIONSHIP|OD_CITES]->
              (b:ODGraphNode {workspace: $workspace, caseId: $caseId})
        RETURN r.id AS id, r.kind AS kind, r.label AS label, r.findings AS findings,
            a.id AS source, b.id AS target ORDER BY id
    """, **scope).data()
    for item in (*nodes, *edges):
        item["findings"] = json.loads(item["findings"])
    return {**graph, "nodes": nodes, "relationships": edges}


def publish_graph(transaction, workspace, graph):
    """Replace only this application's case projection in one transaction and read it back."""
    scope = {"workspace": workspace, "caseId": graph["caseId"]}
    if read_graph(transaction, scope, graph) == graph:
        return graph
    transaction.run("MATCH (n:ODGraphNode {workspace: $workspace, caseId: $caseId}) DETACH DELETE n", **scope).consume()
    transaction.run("""
        UNWIND $nodes AS item
        CREATE (n:ODGraphNode {workspace: $workspace, caseId: $caseId, id: item.id,
            kind: item.kind, label: item.label, findings: item.findings})
        FOREACH (_ IN CASE WHEN item.kind = 'entity' THEN [1] ELSE [] END | SET n:ODEntity)
        FOREACH (_ IN CASE WHEN item.kind = 'evidence' THEN [1] ELSE [] END | SET n:ODEvidence)
        FOREACH (_ IN CASE WHEN item.kind IN ['observation','inference','question'] THEN [1] ELSE [] END | SET n:ODFinding)
    """, **scope, nodes=serialize_items(graph["nodes"])).consume()
    for kind, relationship_type in (("relationship", "OD_RELATIONSHIP"), ("citation", "OD_CITES")):
        transaction.run(f"""
            UNWIND $edges AS item
            MATCH (a:ODGraphNode {{workspace: $workspace, caseId: $caseId, id: item.source}}),
                  (b:ODGraphNode {{workspace: $workspace, caseId: $caseId, id: item.target}})
            CREATE (a)-[:{relationship_type} {{id: item.id, kind: item.kind, label: item.label, findings: item.findings}}]->(b)
        """, **scope, edges=serialize_items([edge for edge in graph["relationships"] if edge["kind"] == kind])).consume()
    published = read_graph(transaction, scope, graph)
    if published != graph:
        raise GraphError("Neo4j did not persist the complete case graph.")
    return published


def remove_case_graph(data: Path, case_id: str, env_file: Path) -> None:
    workspace = hashlib.sha256(str(data.resolve()).encode()).hexdigest()
    driver, database_name = graph_connection(env_file)
    try:
        with driver, driver.session(database=database_name) as session:
            session.run("MATCH (n:ODGraphNode {workspace: $workspace, caseId: $caseId}) DETACH DELETE n",
                        workspace=workspace, caseId=str(UUID(case_id))).consume()
    except (Neo4jError, DriverError):
        raise GraphError("The local Neo4j graph is unavailable for removal.") from None


def sync_case_graph(data: Path, case_id: str, env_file: Path) -> dict:
    case_id = str(UUID(case_id))
    database_path = data / "opendetective.sqlite"
    workspace = hashlib.sha256(str(data.resolve()).encode()).hexdigest()
    directory = data / "evidence" / case_id
    graph_path = directory / "graph.json"
    try:
        with closing(sqlite3.connect(f"{database_path.resolve().as_uri()}?mode=ro", uri=True)) as database:
            database.execute("BEGIN")
            graph, sources = build_case_graph(database, case_id)
            active_cases = [row[0] for row in database.execute("SELECT id FROM cases WHERE id NOT IN (SELECT caseId FROM pending_case_deletions)")]
        if case_id not in active_cases:
            raise GraphError("Case not found.")
        if not graph["nodes"] and not graph_path.exists():
            return {"graph": graph, "schema": GRAPH_SCHEMA}
        driver, database_name = graph_connection(env_file)
        with driver, driver.session(database=database_name) as session:
            session.run("""
                MATCH (n:ODGraphNode {workspace: $workspace}) WHERE NOT n.caseId IN $active DETACH DELETE n
            """, workspace=workspace, active=active_cases).consume()
            published = session.execute_write(publish_graph, workspace, graph)
        validate_graph(published, sources)
        serialized = json.dumps(published, ensure_ascii=False, indent=2)
        if not graph_path.exists() or graph_path.read_text(encoding="utf-8") != serialized:
            directory.mkdir(parents=True, exist_ok=True)
            temporary = graph_path.with_suffix(".tmp")
            temporary.write_text(serialized, encoding="utf-8")
            temporary.replace(graph_path)
        return {"graph": published, "schema": GRAPH_SCHEMA}
    except (Neo4jError, DriverError):
        raise GraphError("Could not connect to or update the local Neo4j database. Check that Neo4j is running and its credentials in .env are correct, then retry.") from None
    except (sqlite3.Error, OSError, ValueError):
        raise GraphError("Could not read or save the case graph.") from None
