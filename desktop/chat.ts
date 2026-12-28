import type { EvidenceCitation } from './evidence.js';

export const MAX_CHAT_TITLE_LENGTH = 120;

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
}

export interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string; evidenceRead?: string[];
    citations?: EvidenceCitation[]; readSources?: EvidenceCitation[] }[];
}

export interface ChatModel {
  id: string;
  name: string;
}

export type ChatReview = {
  stage: 'review';
  token: string;
  kind: 'embedding' | 'evidence';
  recipient: string;
  items: Array<string | { type: 'text'; text: string } | { type: 'file' | 'image'; base64: string; mime_type: string }>;
};

export type ChatProgress =
  | ChatReview
  | { stage: 'planning' | 'searching' | 'calculating' }
  | { stage: 'checking'; files: string[] };

export interface ChatProgressEvent {
  caseId: string;
  chatId: string;
  turnId: string;
  progress: ChatProgress;
}

export interface ChatApi {
  list(caseId: string): Promise<ChatSession[]>;
  create(caseId: string): Promise<ChatSession>;
  rename(caseId: string, chatId: string, title: string): Promise<ChatSession>;
  delete(caseId: string, chatId: string): Promise<void>;
  load(caseId: string, chatId: string): Promise<Conversation>;
  models(provider: string): Promise<ChatModel[]>;
  send(caseId: string, chatId: string, provider: string, model: string, message: string,
    mentions: string[], turnId: string, approvedEvidence?: string[]): Promise<Conversation>;
  review(caseId: string, chatId: string, turnId: string, token: string, approved: boolean): Promise<void>;
  cancel(caseId: string, chatId: string, turnId: string): Promise<void>;
  onProgress(listener: (event: ChatProgressEvent) => void): () => void;
}
