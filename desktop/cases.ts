export interface CaseDetails {
  title: string;
  description: string;
}

export interface CaseRecord extends CaseDetails {
  id: string;
  createdAt: string;
  updatedAt: string;
}

export interface CasesApi {
  list(): Promise<CaseRecord[]>;
  create(details: CaseDetails): Promise<CaseRecord>;
  update(caseId: string, details: CaseDetails): Promise<CaseRecord>;
  delete(caseId: string): Promise<void>;
  onActivity(listener: (record: CaseRecord) => void): () => void;
}

export const MAX_TITLE_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 5000;
