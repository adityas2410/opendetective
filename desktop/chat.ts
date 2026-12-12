export interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string; evidenceRead?: string[] }[];
}
