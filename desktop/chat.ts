import type { EvidenceCitation } from './evidence.js';

export const MAX_CHAT_TITLE_LENGTH = 120;

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
}

export interface ChatActivity {
  searches: {
    graph: 'matched' | 'empty' | 'unavailable' | 'declined';
    saved: boolean;
    partial: boolean;
    sources: EvidenceCitation[];
  }[];
  files: EvidenceCitation[];
  calculations: EvidenceCitation[][];
  attempted: boolean;
}

export type GraphCard = { turn: string; token: string } & (
  | { state: 'pending'; items: { fact: string; preview?: string; citations: EvidenceCitation[]; changes: string[]; selected: boolean }[] }
  | { state: 'applying' | 'applied'; items: import('./graph.js').GraphReference[] }
);

export interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string; graphCard?: GraphCard; evidenceRead?: string[];
    citations?: EvidenceCitation[]; readSources?: EvidenceCitation[]; activity?: ChatActivity; graphLinks?: Record<string, import('./graph.js').GraphReference> }[];
}

export interface ChatModel {
  id: string;
  name: string;
}

export interface SharingScope {
  token: string;
  chat: string;
  embedding: string;
  files: string[];
  needsApproval: boolean;
  saved: boolean;
}

export type ChatProgress =
  | { stage: 'planning' | 'findings' | 'searching' | 'calculating' }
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
  cardShown(caseId: string, chatId: string, turn: string): Promise<void>;
  decide(caseId: string, chatId: string, turn: string, token: string, decision: 'yes' | 'no' | 'select',
    selected: number[]): Promise<Conversation & { notice?: string }>;
  models(provider: string): Promise<ChatModel[]>;
  scope(caseId: string, chatId: string, provider: string, model: string): Promise<SharingScope>;
  revoke(caseId: string, chatId: string): Promise<void>;
  send(caseId: string, chatId: string, provider: string, model: string, message: string,
    mentions: string[], turnId: string, approvalToken?: string): Promise<Conversation>;
  onProgress(listener: (event: ChatProgressEvent) => void): () => void;
}
