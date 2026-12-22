import type { EvidenceFinding } from './processing.js';

export interface GraphFinding extends EvidenceFinding {
  id: string;
  provider: string;
  model: string;
}

interface GraphItem {
  id: string;
  label: string;
  findings: GraphFinding[];
}

export interface GraphNode extends GraphItem {
  kind: 'evidence' | 'entity' | 'observation' | 'inference' | 'question';
}

export interface GraphRelationship extends GraphItem {
  kind: 'relationship' | 'citation';
  source: string;
  target: string;
}

export interface CaseGraph {
  schemaVersion: 1;
  caseId: string;
  nodes: GraphNode[];
  relationships: GraphRelationship[];
}

export interface GraphSnapshot {
  graph: CaseGraph;
  schema: object;
}

export interface GraphApi {
  load(caseId: string): Promise<GraphSnapshot>;
}
