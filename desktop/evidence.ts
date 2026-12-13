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

export interface EvidenceApi {
  list(caseId: string): Promise<EvidenceRecord[]>;
  import(caseId: string): Promise<{ files: EvidenceRecord[]; errors: string[] }>;
  read(caseId: string, evidenceId: string): Promise<Uint8Array>;
  remove(caseId: string, evidenceId: string): Promise<void>;
}
