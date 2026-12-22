"""Validate and publish the case graph produced by the investigation model."""

import hashlib
import json
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

from jsonschema import Draft202012Validator
from neo4j import GraphDatabase
from neo4j.exceptions import DriverError, Neo4jError


class GraphError(Exception):
    pass


ITEM_FIELDS = {
    "id": {"type": "string", "minLength": 1}, "label": {"type": "string", "minLength": 1},
    "findings": {"type": "array", "items": {"$ref": "#/$defs/finding"}},
    "uncertainty": {"type": "string"}, "inferred": {"type": "boolean"},
}
GRAPH_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "additionalProperties": False,
    "required": ["schemaVersion", "caseId", "revision", "nodes", "relationships"],
    "properties": {
        "schemaVersion": {"const": 2}, "caseId": {"type": "string"}, "revision": {"type": "integer", "minimum": 0},
        "nodes": {"type": "array", "items": {"$ref": "#/$defs/node"}},
        "relationships": {"type": "array", "items": {"$ref": "#/$defs/relationship"}},
    },
    "$defs": {
        "citation": {
            "type": "object", "additionalProperties": False,
            "required": ["id", "name", "start", "end", "location"],
            "properties": {"id": {"type": "string"}, "name": {"type": "string"},
                           "start": {"type": "integer", "minimum": 1}, "end": {"type": "integer", "minimum": 1},
                           "location": {"type": ["string", "null"]}},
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
            "type": "object", "additionalProperties": False, "required": ["id", "label", "findings", "kind"],
            "properties": {**ITEM_FIELDS, "kind": {"enum": ["evidence", "entity", "observation", "inference", "question"]}},
        },
        "relationship": {
            "type": "object", "additionalProperties": False,
            "required": ["id", "label", "findings", "kind", "source", "target"],
            "properties": {**ITEM_FIELDS, "kind": {"enum": ["relationship", "citation"]},
                           "source": {"type": "string"}, "target": {"type": "string"}},
        },
    },
}
VALIDATOR = Draft202012Validator(GRAPH_SCHEMA)
FINDING_VALIDATOR = Draft202012Validator({"$defs": GRAPH_SCHEMA["$defs"], "$ref": "#/$defs/finding"})


def stable_id(kind: str, *parts: str) -> str:
    return f"{kind}:{hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode()).hexdigest()}"


def workspace_id(data: Path) -> str:
    return hashlib.sha256(str(data.resolve()).encode()).hexdigest()


def index_names(workspace: str, case_id: str) -> tuple[str, str]:
    suffix = hashlib.sha256(f"{workspace}:{UUID(case_id)}".encode()).hexdigest()[:32]
    return f"od_vector_{suffix}", f"ODChunk_{suffix}"


def empty_graph(case_id: str) -> dict:
    return {"schemaVersion": 2, "caseId": case_id, "revision": 0, "nodes": [], "relationships": []}


def validate_graph(graph: dict, findings: dict | None = None) -> None:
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
        if item["kind"] != "evidence" and not item["findings"]:
            raise GraphError("A graph item has no supporting findings.")
        for finding in item["findings"]:
            if findings is not None and findings.get(finding["id"]) != finding:
                raise GraphError("A graph item references an unavailable or modified finding.")
            if any(ref["start"] > ref["end"] for ref in finding["citations"]):
                raise GraphError("A graph finding has an invalid citation.")


def read_findings(database: sqlite3.Connection, case_id: str) -> tuple[dict, dict]:
    """Only saved, explicitly approved findings from active evidence in this case."""
    rows = database.execute("""
        SELECT e.id evidenceId, c.id chunkId, c.start, c.end, f.id, f.payload, f.provider, f.model
        FROM evidence_findings f JOIN evidence_chunks c ON c.id = f.chunkId
        JOIN evidence e ON e.id = c.evidenceId JOIN evidence_processing_jobs j ON j.id = e.id AND j.caseId = e.caseId
        WHERE e.caseId = ? AND c.analyzed = 1 AND j.approved = 1 AND j.phase IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pending_evidence_removals r WHERE r.id = e.id)
        AND NOT EXISTS (SELECT 1 FROM pending_case_deletions d WHERE d.caseId = e.caseId)
        ORDER BY j.createdAt, e.id, c.chunkIndex, f.ordinal
    """, (case_id,))
    findings, locations = {}, {}
    for row in rows:
        item = {**json.loads(row["payload"]), "id": row["id"], "provider": row["provider"], "model": row["model"]}
        if not FINDING_VALIDATOR.is_valid(item) or any(
            citation["id"] != row["evidenceId"] or not row["start"] <= citation["start"] <= citation["end"] <= row["end"]
            for citation in item["citations"]
        ):
            raise GraphError("A saved finding has an invalid source citation.")
        findings[row["id"]] = item
        locations[row["id"]] = {"evidenceId": row["evidenceId"], "chunkId": row["chunkId"]}
    return findings, locations


def graph_path(data: Path, case_id: str) -> Path:
    return data / "evidence" / str(UUID(case_id)) / "graph.json"


def load_saved_graph(data: Path, case_id: str) -> dict:
    path = graph_path(data, case_id)
    if not path.is_file():
        return empty_graph(case_id)
    graph = json.loads(path.read_text(encoding="utf-8"))
    validate_graph(graph)
    if graph["caseId"] != case_id:
        raise GraphError("The saved graph belongs to a different case.")
    return graph


def save_graph(data: Path, graph: dict) -> None:
    path = graph_path(data, graph["caseId"])
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)


def graph_connection(config: dict):
    if not config:
        raise GraphError("Set up a graph database in Settings → Graph database.")
    endpoint = urlsplit(config.get("uri", ""))
    if endpoint.scheme not in ("bolt", "neo4j", "bolt+s", "neo4j+s", "bolt+ssc", "neo4j+ssc") or endpoint.hostname not in ("127.0.0.1", "localhost", "::1") or endpoint.username or endpoint.password:
        raise GraphError("Choose a local Neo4j connection.")
    return GraphDatabase.driver(config["uri"], auth=(config["username"], config["password"]),
                                connection_timeout=5, max_transaction_retry_time=2), config["database"]


def test_connection(config: dict) -> dict:
    try:
        driver, name = graph_connection(config)
        with driver, driver.session(database=name) as session:
            version = session.run("CALL dbms.components() YIELD versions RETURN versions[0] AS version").single()["version"]
            session.run("SHOW VECTOR INDEXES YIELD name RETURN name LIMIT 1").consume()
            return {"version": version}
    except (Neo4jError, DriverError) as error:
        raise GraphError("Could not connect to a Neo4j database with vector index support. Check that the database is running and the connection details are correct.") from error


def serialize_items(items, locations):
    return [{**item, "findings": json.dumps(item["findings"], ensure_ascii=False),
             "findingIds": [finding["id"] for finding in item["findings"]],
             "chunkIds": sorted({locations[finding["id"]]["chunkId"] for finding in item["findings"] if finding["id"] in locations}),
             "uncertainty": item.get("uncertainty"), "inferred": item.get("inferred")}
            for item in items]


def publish_graph(transaction, workspace: str, graph: dict, locations: dict) -> None:
    """Publish one revision in a single transaction, leaving vector nodes intact."""
    scope = {"workspace": workspace, "caseId": graph["caseId"]}
    transaction.run("MATCH (n:ODGraphNode {workspace: $workspace, caseId: $caseId}) DETACH DELETE n", **scope).consume()
    transaction.run("""
        UNWIND $nodes AS item
        CREATE (n:ODGraphNode {workspace: $workspace, caseId: $caseId, id: item.id, kind: item.kind,
            label: item.label, findings: item.findings, findingIds: item.findingIds, chunkIds: item.chunkIds})
        SET n.uncertainty = item.uncertainty, n.inferred = item.inferred
        FOREACH (_ IN CASE WHEN item.kind = 'entity' THEN [1] ELSE [] END | SET n:ODEntity)
        FOREACH (_ IN CASE WHEN item.kind = 'evidence' THEN [1] ELSE [] END | SET n:ODEvidence)
        FOREACH (_ IN CASE WHEN item.kind IN ['observation','inference','question'] THEN [1] ELSE [] END | SET n:ODFinding)
    """, **scope, nodes=serialize_items(graph["nodes"], locations)).consume()
    for kind, relationship_type in (("relationship", "OD_RELATIONSHIP"), ("citation", "OD_CITES")):
        transaction.run(f"""
            UNWIND $edges AS item
            MATCH (a:ODGraphNode {{workspace: $workspace, caseId: $caseId, id: item.source}}),
                  (b:ODGraphNode {{workspace: $workspace, caseId: $caseId, id: item.target}})
            CREATE (a)-[r:{relationship_type} {{id: item.id, kind: item.kind, label: item.label, findings: item.findings,
                findingIds: item.findingIds, chunkIds: item.chunkIds}}]->(b)
            SET r.uncertainty = item.uncertainty, r.inferred = item.inferred
        """, **scope, edges=serialize_items([r for r in graph["relationships"] if r["kind"] == kind], locations)).consume()
    transaction.run("""
        MATCH (n:ODGraphNode {workspace: $workspace, caseId: $caseId})
        UNWIND n.chunkIds AS chunkId
        MATCH (c:ODEvidenceChunk {workspace: $workspace, caseId: $caseId, chunkId: chunkId})
        MERGE (n)-[:OD_SUPPORTED_BY]->(c)
    """, **scope).consume()
    transaction.run("""
        MATCH (a:ODGraphNode {workspace: $workspace, caseId: $caseId})-[r:OD_RELATIONSHIP]->(b:ODGraphNode)
        UNWIND r.chunkIds AS chunkId
        MATCH (c:ODEvidenceChunk {workspace: $workspace, caseId: $caseId, chunkId: chunkId})
        MERGE (a)-[:OD_SUPPORTED_BY]->(c)
        MERGE (b)-[:OD_SUPPORTED_BY]->(c)
    """, **scope).consume()
    node_records = transaction.run("""
        MATCH (n:ODGraphNode {workspace: $workspace,caseId: $caseId})
        RETURN properties(n) AS item ORDER BY n.id
    """, **scope).data()
    edge_records = transaction.run("""
        MATCH (a:ODGraphNode {workspace: $workspace,caseId: $caseId})-[r:OD_RELATIONSHIP|OD_CITES]->(b:ODGraphNode {workspace: $workspace,caseId: $caseId})
        RETURN properties(r) AS item,a.id AS source,b.id AS target ORDER BY r.id
    """, **scope).data()
    def read_item(record):
        item = {key: record["item"][key] for key in ("id", "kind", "label", "findings", "uncertainty", "inferred") if key in record["item"]}
        item["findings"] = json.loads(item["findings"])
        return item
    nodes = [read_item(record) for record in node_records]
    edges = [{**read_item(record), "source": record["source"], "target": record["target"]} for record in edge_records]
    if nodes != graph["nodes"] or edges != graph["relationships"]:
        raise GraphError("Neo4j did not persist the complete case graph.")
    revision = transaction.run("""
        MERGE (r:ODGraphRevision {workspace: $workspace, caseId: $caseId}) SET r.revision = $revision RETURN r.revision AS revision
    """, **scope, revision=graph["revision"]).single()["revision"]
    if revision != graph["revision"]:
        raise GraphError("Neo4j did not persist the graph revision.")


def remove_case_graph(data: Path, case_id: str, config: dict) -> None:
    workspace = workspace_id(data)
    index, _ = index_names(workspace, case_id)
    driver, database = graph_connection(config)
    with driver, driver.session(database=database) as session:
        session.run("""
            MATCH (n {workspace: $workspace, caseId: $caseId})
            WHERE n:ODGraphNode OR n:ODEvidenceChunk OR n:ODGraphRevision DETACH DELETE n
        """, workspace=workspace, caseId=case_id).consume()
        session.run(f"DROP INDEX `{index}` IF EXISTS").consume()
