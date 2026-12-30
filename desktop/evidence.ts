export const evidenceFormats = {
  pdf: 'application/pdf',
  csv: 'text/csv',
  txt: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
} as const;

export type EvidenceFormat = keyof typeof evidenceFormats;

export interface EvidenceRecord {
  id: string;
  name: string;
  format: EvidenceFormat;
  importedAt: string;
}

export interface EvidenceCitation {
  id: string;
  name: string;
  location: string | null;
  start: number;
  end: number;
}

const citationLabels = {
  pdf: /\b(?:pages?|pp?\.?)\s+(\d+)/i,
  csv: /\brows?\s+(\d+)/i,
  txt: /\blines?\s+(\d+)/i,
};

export function citationPosition(format: 'pdf' | 'csv' | 'txt', citation: EvidenceCitation): number | undefined {
  const { start, end, location } = citation;
  const position = Number(location?.match(citationLabels[format])?.[1]);
  if (Number.isSafeInteger(position) && position > 0 && position >= start && position <= end) return position;
  // Location wording can vary. Fall back to the first page, row, or line actually read.
  return Number.isSafeInteger(start) && start > 0 ? start : undefined;
}

export interface EvidenceApi {
  list(caseId: string): Promise<EvidenceRecord[]>;
  import(caseId: string): Promise<{ files: EvidenceRecord[]; errors: string[] }>;
  read(caseId: string, evidenceId: string): Promise<Uint8Array>;
  csvPage(caseId: string, evidenceId: string, page: number): Promise<CsvPage>;
  checkpointCount(caseId: string, evidenceId: string): Promise<number>;
  remove(caseId: string, evidenceId: string, count?: number): Promise<void>;
  onChange(listener: (event: EvidenceChange) => void): () => void;
}

export type CsvPage = { pending: true } | { page: number; total: number; header: string[]; rows: string[][] };

export type EvidenceChange =
  | { caseId: string; kind: 'importing'; name: string; position: number; total: number }
  | { caseId: string; kind: 'added'; file: EvidenceRecord }
  | { caseId: string; kind: 'removed'; id: string }
  | { caseId: string; kind: 'import finished' };
