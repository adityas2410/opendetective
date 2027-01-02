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
  uncertainty?: string;
  inferred?: boolean;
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
  schemaVersion: 2;
  caseId: string;
  revision: number;
  nodes: GraphNode[];
  relationships: GraphRelationship[];
}

export interface GraphReference {
  caseId: string;
  revision: number;
  id: string;
  label: string;
  kind: GraphNode['kind'] | 'relationship';
  findingId: string;
  context: string;
  from?: string;
  to?: string;
  source?: string;
  target?: string;
}

export interface GraphSnapshot {
  graph: CaseGraph;
  schema: object;
  cleanupError?: string;
  cleanupPending?: boolean;
}

export interface GraphUpdate {
  caseId: string;
  revision: number;
  nodes: number;
  relationships: number;
  title?: string;
}

export interface GraphConnection {
  uri: string;
  database: string;
  username: string;
  password: string;
}

export type GraphDatabaseChoice = { mode: 'managed' } | ({ mode: 'existing' } & GraphConnection);
export interface GraphDatabaseStatus {
  state: 'unconfigured' | 'starting' | 'ready' | 'failed';
  mode?: 'managed' | 'existing';
  uri?: string;
  database?: string;
  username?: string;
  message?: string;
  version?: string;
  pendingCleanup?: number;
}

export interface GraphDatabaseApi {
  status(): Promise<GraphDatabaseStatus>;
  configure(choice: GraphDatabaseChoice): Promise<GraphDatabaseStatus>;
  testConnection(): Promise<GraphDatabaseStatus>;
  retry(): Promise<GraphDatabaseStatus>;
  openInstallationGuide(): Promise<void>;
  onChange(listener: (status: GraphDatabaseStatus) => void): () => void;
}

export interface GraphCheckpoint {
  id: string;
  name: string;
  created: string;
  baseRevision: number;
  restoring: number | null;
}

export interface CheckpointRequest {
  action: 'list' | 'save' | 'rename' | 'preview' | 'delete' | 'restore';
  name?: string;
  checkpointId?: string;
  revision?: number;
  choice?: 'save' | 'discard' | 'clean';
}

export interface CheckpointResult {
  entries: GraphCheckpoint[];
  preview?: CaseGraph;
  graphUpdated?: GraphUpdate;
}

export interface GraphApi {
  checkpoints(caseId: string, request: CheckpointRequest): Promise<CheckpointResult>;
  load(caseId: string): Promise<GraphSnapshot>;
  retryCleanup(caseId: string): Promise<void>;
  onUpdate(listener: (update: GraphUpdate) => void): () => void;
  onOpen(listener: (caseId: string) => void): () => void;
}
