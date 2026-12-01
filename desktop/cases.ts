export interface CaseRecord {
  id: string;
  title: string;
  createdAt: string;
}

export interface CasesApi {
  list(): Promise<CaseRecord[]>;
  create(title: string): Promise<CaseRecord>;
  delete(caseId: string): Promise<void>;
}

export const MAX_TITLE_LENGTH = 120;
