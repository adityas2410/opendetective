import type { Provider } from './providers.js';

export const caseProviders = ['gemini', 'openai', 'openrouter', 'ollama'] as const satisfies readonly Provider[];
export type CaseProvider = (typeof caseProviders)[number];

export interface CaseModelConfiguration {
  provider: CaseProvider;
  investigationModel: string;
  embeddingModel: string;
}

export interface CaseModel {
  id: string;
  name: string;
  imageInput?: boolean;
  toolCalling?: boolean;
  structuredOutput?: boolean;
}

export interface CaseModelCatalog {
  investigation: CaseModel[];
  embedding: CaseModel[];
}

export interface CaseDetails {
  title: string;
  description: string;
}

export interface CaseRecord extends CaseDetails {
  id: string;
  createdAt: string;
  updatedAt: string;
  provider: CaseProvider | null;
  investigationModel: string | null;
  embeddingModel: string | null;
}

export type CaseCreationDetails = CaseDetails & CaseModelConfiguration;

export function caseModelConfiguration(record: CaseRecord): CaseModelConfiguration | undefined {
  const { provider, investigationModel, embeddingModel } = record;
  if (provider && caseProviders.includes(provider) && investigationModel?.trim() && embeddingModel?.trim()) {
    return { provider, investigationModel, embeddingModel };
  }
}

export interface CasesApi {
  list(): Promise<CaseRecord[]>;
  create(details: CaseDetails & Partial<CaseModelConfiguration>): Promise<CaseRecord>;
  update(caseId: string, details: CaseDetails): Promise<CaseRecord>;
  updateModels(caseId: string, configuration: CaseModelConfiguration): Promise<CaseRecord>;
  models(provider: CaseProvider): Promise<CaseModelCatalog>;
  delete(caseId: string): Promise<void>;
  onActivity(listener: (record: CaseRecord) => void): () => void;
}

export const MAX_TITLE_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 5000;
