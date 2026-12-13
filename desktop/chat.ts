export const MAX_CHAT_TITLE_LENGTH = 120;

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
}

export interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string; evidenceRead?: string[] }[];
}
