import { useEffect, useRef, useState, type FormEvent } from 'react';

interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string }[];
}

interface ChatModel {
  id: string;
  name: string;
}

const providers = [
  { id: 'gemini', name: 'Google Gemini' },
  { id: 'openai', name: 'OpenAI' },
];
const modelCatalog = new Map<string, ChatModel[]>();

declare global {
  interface Window {
    investigationChat: {
      load(caseId: string): Promise<Conversation>;
      models(provider: string): Promise<ChatModel[]>;
      send(caseId: string, provider: string, model: string, message: string): Promise<Conversation>;
    };
  }
}

function chatError(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    : 'Could not complete the chat request.';
}

export function InvestigationChat({ caseId, open, onClose }: { caseId: string; open: boolean; onClose: () => void }) {
  const [conversation, setConversation] = useState<Conversation>();
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [modelSettingsOpen, setModelSettingsOpen] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [models, setModels] = useState<ChatModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelError, setModelError] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const transcript = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (open) title.current?.focus();
  }, [open]);

  useEffect(() => {
    if (open && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [conversation?.messages.length, open]);

  useEffect(() => {
    let active = true;
    void window.investigationChat.load(caseId).then((saved) => {
      if (!active) return;
      setConversation(saved);
      setProvider(saved.provider ?? '');
      setModel(saved.model);
      setModelSettingsOpen(!saved.model);
    }, (failure) => {
      if (active) setError(chatError(failure));
    });
    return () => { active = false; };
  }, [caseId]);

  useEffect(() => {
    if (!provider) return;
    let active = true;
    setModels(modelCatalog.get(provider) ?? []);
    setModelError('');
    setLoadingModels(true);
    void window.investigationChat.models(provider).then((available) => {
      if (!active) return;
      modelCatalog.set(provider, available);
      setModels(available);
      if (!available.length) setModelError('This provider returned no chat models.');
    }, (failure) => {
      if (active) setModelError(chatError(failure));
    }).finally(() => {
      if (active) setLoadingModels(false);
    });
    return () => { active = false; };
  }, [provider, refresh]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!conversation || sending || !provider || !model || !message.trim()) return;
    setSending(true);
    setError('');
    try {
      setConversation(await window.investigationChat.send(caseId, provider, model, message));
      setMessage('');
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setSending(false);
    }
  }

  const modelName = models.find((entry) => entry.id === model)?.name ?? model;

  return (
    <aside id="case-chat" className="investigation-chat" aria-labelledby="chat-title" inert={!open}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          onClose();
        }
      }}>
      <div className="chat-header">
        <h2 id="chat-title" ref={title} tabIndex={-1}>Case Chat</h2>
      </div>
      <div className="chat-transcript" ref={transcript} aria-live="polite">
        {!conversation && !error && <p role="status">Loading chat…</p>}
        {conversation?.messages.length === 0 && <p className="muted">No messages yet.</p>}
        {Boolean(conversation?.messages.length) && (
          <ol className="chat-messages" aria-label="Chat history">
            {conversation?.messages.map((entry, index) => (
              <li className={entry.role === 'human' ? 'chat-message human' : 'chat-message assistant'} key={index}>
                <strong>{entry.role === 'human' ? 'You' : 'AI'}</strong>
                <p>{entry.text}</p>
              </li>
            ))}
          </ol>
        )}
        {!conversation && error && <p role="alert">{error}</p>}
      </div>
      {conversation && (
        <form className="chat-composer" onSubmit={send}>
          <button className="secondary chat-model-toggle" type="button"
            aria-expanded={modelSettingsOpen} aria-controls="chat-model-settings"
            onClick={() => setModelSettingsOpen((expanded) => !expanded)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none"
              stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d={modelSettingsOpen ? 'm4 6 4 4 4-4' : 'm6 4 4 4-4 4'} />
            </svg>
            <span>Model Settings</span>
            {modelName && <span className="chat-selected-model" title={modelName}>{modelName}</span>}
          </button>
          <div id="chat-model-settings" className="chat-model-settings" hidden={!modelSettingsOpen}>
            <label htmlFor="chat-provider">Provider</label>
            <select id="chat-provider" value={provider} required disabled={sending || Boolean(conversation.provider)}
              onChange={(event) => {
                setModels([]);
                setModelError('');
                setModel('');
                setError('');
                setProvider(event.target.value);
              }}>
              <option value="" disabled>Choose a provider</option>
              {providers.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
            <label htmlFor="chat-model">Model</label>
            <div className="chat-model-picker">
              <select id="chat-model" value={model} required disabled={sending || !provider || (!models.length && !model)}
                onChange={(event) => { setModel(event.target.value); setError(''); }}>
                <option value="" disabled>{loadingModels ? 'Loading models…' : 'Choose a model'}</option>
                {model && !models.some((entry) => entry.id === model) && <option value={model}>{model}</option>}
                {models.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name === entry.id ? entry.name : `${entry.name} (${entry.id})`}
                  </option>
                ))}
              </select>
              {provider && <button className="secondary chat-refresh-models" type="button"
                title="Refresh Models" aria-label="Refresh Models" disabled={loadingModels || sending}
                onClick={() => setRefresh((version) => version + 1)}>
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none"
                  stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6" />
                </svg>
              </button>}
            </div>
            {modelError && <p role="alert">{modelError}</p>}
          </div>
          <label htmlFor="chat-message">Message</label>
          <textarea id="chat-message" rows={3} value={message} maxLength={12000} required disabled={sending}
            onChange={(event) => setMessage(event.target.value)} />
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={sending || !provider || !model || !message.trim()}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </form>
      )}
    </aside>
  );
}
