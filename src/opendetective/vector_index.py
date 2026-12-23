"""Case-isolated searchable evidence and Neo4j vector indexing."""

import hashlib
import json
import math
from pathlib import Path

from langchain_google_genai import GoogleGenerativeAIEmbeddings
from langchain_ollama import OllamaEmbeddings
from langchain_openai import OpenAIEmbeddings
from neo4j_graphrag.indexes import create_vector_index
from neo4j_graphrag.retrievers import VectorRetriever

from .chat import COMPATIBLE_URLS, provider_key
from .diagnostics import traced_model_call
from .evidence_processing import EvidenceTextSplitter
from .graph import GraphError, graph_connection, index_names, stable_id, workspace_id
from .model_errors import provider_status, request_timed_out


def embedding_model(provider, model, key, env_file: Path):
    if provider == "ollama":
        return OllamaEmbeddings(model=model, base_url="http://127.0.0.1:11434",
                                client_kwargs={"timeout": 30, "trust_env": False, "follow_redirects": False})
    key = key or provider_key(provider, env_file)
    if provider == "gemini":
        return GoogleGenerativeAIEmbeddings(model=model, google_api_key=key, task_type="RETRIEVAL_DOCUMENT", vertexai=False)
    options = {"base_url": COMPATIBLE_URLS["openrouter"]} if provider == "openrouter" else {}
    return OpenAIEmbeddings(model=model, api_key=key, check_embedding_ctx_length=False, max_retries=0, request_timeout=30, **options)


def search_representations(database, job):
    """Create stable retrieval documents without embedding individual raw CSV rows."""
    rows = database.execute("SELECT * FROM evidence_chunks WHERE evidenceId = ? AND analyzed = 1 ORDER BY chunkIndex", (job["id"],)).fetchall()
    splitter = EvidenceTextSplitter(job["embeddingModel"])
    result = []
    for chunk in rows:
        findings = [(row["id"], json.loads(row["payload"])) for row in database.execute(
            "SELECT id, payload FROM evidence_findings WHERE chunkId = ? ORDER BY ordinal", (chunk["id"],))]
        documents = [("content", chunk["searchText"], [fid for fid, _ in findings], chunk["start"], chunk["end"])]
        if chunk["kind"] in ("csv", "media"):
            for finding_id, finding in findings:
                start = min(ref["start"] for ref in finding["citations"])
                end = max(ref["end"] for ref in finding["citations"])
                documents.append((finding_id, finding["text"], [finding_id], start, end))
        for kind, content, ids, start, end in documents:
            for part, (text, _) in enumerate(splitter.split(content)):
                identifier = stable_id("search", chunk["id"], kind, str(part))
                fingerprint = hashlib.sha256(f"{job['provider']}\0{job['embeddingModel']}\0{text}".encode()).hexdigest()
                result.append((identifier, job["caseId"], job["id"], chunk["id"], text, start, end, json.dumps(ids), fingerprint))
    return result


def embed_documents(job, documents, key, env_file):
    try:
        model = embedding_model(job["provider"], job["embeddingModel"], key, env_file)
        vectors = traced_model_call(job.get("diagnostic"), "embed searchable evidence", job["provider"], job["embeddingModel"],
                                    lambda: model.embed_documents([row["text"] for row in documents]))
    except Exception as error:
        if provider_status(error) == 429:
            raise GraphError("The embedding provider reported a rate or quota limit. Retry later.") from error
        if request_timed_out(error):
            raise GraphError("The embedding model timed out while indexing evidence. Retry the file.") from error
        raise GraphError("The configured embedding model could not index these chunks. Check its connection and retry.") from error
    if len(vectors) != len(documents) or any(not vector or len(vector) > 4096 or
                                            not all(math.isfinite(value) for value in vector) or not any(vector) for vector in vectors):
        raise GraphError("The embedding model returned invalid or unsupported vectors.")
    if len({len(vector) for vector in vectors}) != 1:
        raise GraphError("The embedding model returned inconsistent vector dimensions.")
    return vectors


def index_batch(driver, database_name, workspace, job, rows):
    name, label = index_names(workspace, job["caseId"])
    items = [{**dict(row), "vector": json.loads(row["vector"]), "findingIds": json.loads(row["findingIds"])} for row in rows]
    dimensions = {len(item["vector"]) for item in items}
    if len(dimensions) != 1:
        raise GraphError("The case embedding model returned inconsistent vector dimensions.")
    dimension = dimensions.pop()
    create_vector_index(driver, name, label, "embedding", dimension, "cosine", neo4j_database=database_name)
    with driver.session(database=database_name) as session:
        existing = session.run("SHOW VECTOR INDEXES YIELD name, options WHERE name = $name RETURN options", name=name).single()
        if not existing or existing["options"]["indexConfig"].get("vector.dimensions") != dimension:
            raise GraphError("The vector dimensions do not match the case's existing index.")
        session.run(f"""
            UNWIND $items AS item
            MERGE (n:ODEvidenceChunk:`{label}` {{workspace: $workspace, caseId: $caseId, id: item.id}})
            SET n.evidenceId=item.evidenceId, n.chunkId=item.chunkId, n.text=item.text, n.start=item.start, n.end=item.end,
                n.findingIds=item.findingIds, n.fingerprint=item.fingerprint, n.embedding=item.vector,
                n.provider=$provider, n.embeddingModel=$model
        """, workspace=workspace, caseId=job["caseId"], provider=job["provider"],
                    model=job["embeddingModel"], items=items).consume()
        session.run("CALL db.awaitIndex($name, 30)", name=name).consume()


def vector_candidates(data, job, config, addition_ids):
    if not addition_ids:
        return []
    workspace = workspace_id(data)
    index, _ = index_names(workspace, job["caseId"])
    driver, database_name = graph_connection(config)
    related = []
    with driver, driver.session(database=database_name) as session:
        # Query the saved vectors for the new findings, making no additional embedding calls.
        vectors = session.run("""
            UNWIND $findings AS findingId
            MATCH (n:ODEvidenceChunk {workspace:$workspace, caseId:$caseId, evidenceId:$id})
            WHERE findingId IN n.findingIds
            WITH findingId,n ORDER BY size(n.findingIds), n.id
            WITH findingId,head(collect(n)) AS chunk
            RETURN DISTINCT chunk.embedding AS vector
        """, workspace=workspace, caseId=job["caseId"], id=job["id"], findings=list(addition_ids)).data()
        if not vectors:
            return []
        retriever = VectorRetriever(driver, index, return_properties=["workspace", "caseId", "evidenceId", "findingIds"], neo4j_database=database_name)
        for row in vectors:
            records = retriever.get_search_results(query_vector=row["vector"], top_k=16).records
            hits = [record["node"] for record in records if record["node"]["evidenceId"] != job["id"]]
            if not hits:
                # On Neo4j 5 the GraphRAG filter path searches the case-specific label exactly.
                hits = [record["node"] for record in retriever.get_search_results(query_vector=row["vector"], top_k=8,
                        filters={"evidenceId": {"$ne": job["id"]}}).records]
            for node in hits:
                if node["workspace"] != workspace or node["caseId"] != job["caseId"] or node["evidenceId"] == job["id"]:
                    raise GraphError("The vector search returned evidence outside its case scope.")
                related.extend(node["findingIds"])
    return list(dict.fromkeys(related))
