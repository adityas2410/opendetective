export interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string }[];
}

export interface EvidenceProposal {
  files: { id: string; name: string; location: string | null }[];
  readsCompleted: number;
}

export type ChatTurn =
  | { kind: 'reply'; conversation: Conversation; keepDraft: boolean }
  | {
    kind: 'evidence';
    conversation: Conversation;
    proposal: EvidenceProposal;
    token: string;
    draft: string;
    provider: string;
    model: string;
    references: { id: string; name: string }[];
  };
