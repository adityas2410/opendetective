import { useEffect, useState, type FormEvent } from 'react';

interface Conversation {
  provider: string | null;
  model: string;
  messages: { role: 'human' | 'ai'; text: string }[];
}

interface ChatModel {
  id: string;
  name: string;
}

const providers = [{ id: 'gemini', name: 'Google Gemini' }];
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

export function InvestigationChat({ caseId }: { caseId: string }) {
  const [conversation, setConversation] = useState<Conversation>();
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [modelQuery, setModelQuery] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [models, setModels] = useState<ChatModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelError, setModelError] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void window.investigationChat.load(caseId).then((saved) => {
      if (!active) return;
      setConversation(saved);
      setProvider(saved.provider ?? '');
      setModel(saved.model);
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

  const providerName = providers.find((entry) => entry.id === provider)?.name;
  const visibleModels = models.filter((entry) =>
    entry.id === model || `${entry.name} ${entry.id}`.toLowerCase().includes(modelQuery.trim().toLowerCase()));

  return (
    <section className="investigation-chat" aria-labelledby="chat-title">
      <h2 id="chat-title">Investigation chat</h2>
      {!conversation && !error && <p role="status">Loading chat…</p>}
      {conversation && (
        <>
          {conversation.messages.length > 0 && (
            <ol className="chat-messages" aria-label="Chat history" aria-live="polite">
              {conversation.messages.map((entry, index) => (
                <li key={index}><strong>{entry.role === 'human' ? 'You' : providerName}</strong><p>{entry.text}</p></li>
              ))}
            </ol>
          )}
          <form onSubmit={send}>
            <label htmlFor="chat-provider">Provider</label>
            <select id="chat-provider" value={provider} required disabled={sending || Boolean(conversation.provider)}
              onChange={(event) => {
                setModels([]);
                setModelError('');
                setModel('');
                setModelQuery('');
                setError('');
                setProvider(event.target.value);
              }}>
              <option value="" disabled>Choose a provider</option>
              {providers.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </select>
            {models.length > 0 && (
              <>
                <label htmlFor="chat-model-search">Search models</label>
                <input id="chat-model-search" type="search" value={modelQuery} disabled={sending}
                  onChange={(event) => setModelQuery(event.target.value)} />
              </>
            )}
            <label htmlFor="chat-model">Model</label>
            <div className="chat-model-picker">
              <select id="chat-model" value={model} required disabled={sending || !provider || (!models.length && !model)}
                onChange={(event) => { setModel(event.target.value); setError(''); }}>
                <option value="" disabled>{loadingModels ? 'Loading models…' : 'Choose a model'}</option>
                {model && !models.some((entry) => entry.id === model) && <option value={model}>{model}</option>}
                {visibleModels.map((entry) => <option key={entry.id} value={entry.id}>{entry.name} ({entry.id})</option>)}
              </select>
              {provider && <button className="secondary" type="button" disabled={loadingModels || sending}
                onClick={() => setRefresh((version) => version + 1)}>Refresh models</button>}
            </div>
            {models.length > 0 && visibleModels.length === 0 && <p role="status">No matching models.</p>}
            {modelError && <p role="alert">{modelError}</p>}
            <label htmlFor="chat-message">Message</label>
            <textarea id="chat-message" rows={3} value={message} maxLength={12000} required disabled={sending}
              onChange={(event) => setMessage(event.target.value)} />
            {providerName && <p className="muted">Sending shares your message and this case’s chat history with {providerName}.</p>}
            <button className="primary" disabled={sending || !provider || !model || !message.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </form>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
