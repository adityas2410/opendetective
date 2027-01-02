import type { CaseProvider } from './cases.js';
import type { EvidenceCitation, EvidenceFormat } from './evidence.js';

export type ProcessingStatus = 'queued' | 'preparing' | 'awaiting approval' | 'analyzing' | 'complete' | 'failed';
export type ProcessingPhase = 'preparing' | 'analyzing' | 'embedding' | 'indexing' | 'cross-referencing' | 'generating graph' | 'publishing graph' | 'complete';

export function preparationVersion(format: EvidenceFormat) {
  return format === 'csv' || format === 'pdf' ? 2 : 1;
}

export interface ProcessingJob {
  id: string;
  caseId: string;
  batchId: string;
  name: string;
  format: EvidenceFormat;
  provider: CaseProvider;
  model: string;
  embeddingModel: string;
  description: string;
  status: ProcessingStatus;
  phase: ProcessingPhase;
  approved: boolean;
  prepared: boolean;
  completed: number;
  total: number;
  error: string | null;
  nextStep?: Pick<EvidenceChunk, 'kind' | 'start' | 'end'>;
}

export interface EvidenceChunk {
  id: string;
  evidenceId: string;
  index: number;
  kind: 'text' | 'media' | 'csv';
  text: string;
  start: number;
  end: number;
  offset?: number;
}

export interface EvidenceFinding {
  kind: 'observation' | 'entity' | 'relationship' | 'inference' | 'question';
  text: string;
  citations: EvidenceCitation[];
  subject?: string;
  predicate?: string;
  object?: string;
  uncertainty?: string;
  computationIds?: string[];
}

export interface CsvComputation {
  id: string;
  code: string;
  engine?: 'duckdb' | 'pandas';
  query?: string;
  value: unknown;
  references: { id: string; start: number; end: number }[];
}

export interface ChunkAnalysis {
  searchText: string;
  findings: EvidenceFinding[];
  computations?: CsvComputation[];
}

export interface ProcessedChunk extends EvidenceChunk {
  analyzed: boolean;
  searchText: string;
  findings: (EvidenceFinding & { provider: CaseProvider; model: string })[];
  computations: CsvComputation[];
}

export interface DiagnosticFilter {
  chatId?: string;
  issuesOnly: boolean;
  component: string;
  search: string;
  day: string;
}

export interface DiagnosticHistory {
  events: DiagnosticRow[];
  more: boolean;
  chats: { id: string; title: string; caseTitle: string }[];
}

export interface DiagnosticRow {
  chatTitle?: string;
  resolution: 'open' | 'resolved' | 'history' | null;
  component: string;
  caseTitle: string | null;
  fileName: string | null;
  id: number;
  createdAt: string;
  stage: string;
  event: string;
  details: Record<string, unknown>;
}

export interface ProcessingApi {
  list(caseId: string): Promise<ProcessingJob[]>;
  details(caseId: string, evidenceId: string): Promise<ProcessedChunk[]>;
  history(filter: DiagnosticFilter): Promise<DiagnosticHistory>;
  approve(caseId: string, batchId: string, jobIds: string[]): Promise<void>;
  retry(caseId: string, evidenceId: string): Promise<void>;
  cancel(caseId: string, evidenceId: string): Promise<void>;
  onChange(listener: (caseId: string) => void): () => void;
}
