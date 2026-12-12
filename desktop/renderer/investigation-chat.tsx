import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { ChatTurn, Conversation } from '../chat';
import type { EvidenceRecord } from '../evidence';
import { ConfirmationDialog } from './confirmation-dialog';

interface Mention {
  id: string;
  start: number;
  end: number;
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
      load(caseId: string): Promise<ChatTurn>;
      models(provider: string): Promise<ChatModel[]>;
      send(caseId: string, provider: string, model: string, message: string, mentions: string[]): Promise<ChatTurn>;
      inspect(caseId: string, token: string): Promise<ChatTurn>;
      cancel(caseId: string, token: string): Promise<ChatTurn>;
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
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [mentionQuery, setMentionQuery] = useState<{ start: number; end: number; text: string }>();
  const [files, setFiles] = useState<EvidenceRecord[]>();
  const [activeOption, setActiveOption] = useState(0);
  const [proposal, setProposal] = useState<Extract<ChatTurn, { kind: 'evidence' }>>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const transcript = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const mentionStart = mentionQuery?.start;
  const matches = mentionQuery && files?.filter((file) =>
    file.name.toLowerCase().includes(mentionQuery.text.toLowerCase())).slice(0, 10);

  useEffect(() => {
    if (mentionStart === undefined) return;
    let active = true;
    void window.evidence.list(caseId).then((available) => {
      if (active) setFiles(available);
    }, (failure) => {
      if (active) {
        setMentionQuery(undefined);
        setError(chatError(failure));
      }
    });
    return () => { active = false; };
  }, [caseId, mentionStart]);

  useEffect(() => {
    if (open) title.current?.focus();
  }, [open]);

  useEffect(() => {
    if (open && transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [conversation?.messages.length, open]);

  useEffect(() => {
    if (mentionStart !== undefined) {
      document.getElementById(`chat-evidence-option-${activeOption}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeOption, files, mentionStart]);

  useEffect(() => {
    let active = true;
    void window.investigationChat.load(caseId).then((saved) => {
      if (!active) return;
      setConversation(saved.conversation);
      if (saved.kind === 'evidence') {
        // The pending selection and draft can be restored after closing the app.
        setProposal(saved);
        setMessage(saved.draft);
        let cursor = 0;
        setMentions(saved.references.flatMap(({ id, name }) => {
          const label = `@${name}`;
          const start = saved.draft.indexOf(label, cursor);
          if (start < 0) return [];
          cursor = start + label.length;
          return [{ id, start, end: cursor }];
        }));
        setProvider(saved.provider);
        setModel(saved.model);
        setModelSettingsOpen(false);
      } else {
        setProvider(saved.conversation.provider ?? '');
        setModel(saved.conversation.model);
        setModelSettingsOpen(!saved.conversation.model);
      }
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

  function updateMentionQuery(text: string, caret: number, selected: Mention[]) {
    const match = /(?:^|\s)@([^@\r\n]*)$/.exec(text.slice(0, caret));
    const start = match ? caret - match[1].length - 1 : -1;
    if (!match || selected.some((mention) => mention.start === start)) {
      setMentionQuery(undefined);
      return;
    }
    if (mentionStart !== start) setFiles(undefined);
    setMentionQuery({ start, end: caret, text: match[1] });
    setActiveOption(0);
  }

  function changeDraft(value: string, caret: number) {
    // Preserve IDs when editing around a mention. Editing its text turns it back into plain text.
    let start = 0;
    while (start < message.length && start < value.length && message[start] === value[start]) start++;
    let end = message.length;
    let newEnd = value.length;
    while (end > start && newEnd > start && message[end - 1] === value[newEnd - 1]) {
      end--;
      newEnd--;
    }
    const delta = value.length - message.length;
    const remaining = mentions.filter((mention) => mention.end <= start || mention.start >= end)
      .map((mention) => mention.start >= end
        ? { ...mention, start: mention.start + delta, end: mention.end + delta } : mention);
    setMessage(value);
    setMentions(remaining);
    updateMentionQuery(value, caret, remaining);
  }

  function chooseMention(file: EvidenceRecord) {
    if (!mentionQuery) return;
    const { start, end } = mentionQuery;
    const label = `@${file.name}`;
    const value = `${message.slice(0, start)}${label} ${message.slice(end)}`;
    if (value.length > 12000) {
      setError('The evidence reference would exceed the message limit.');
      return;
    }
    const delta = value.length - message.length;
    const nextMentions = mentions.filter((mention) => mention.end <= start || mention.start >= end)
      .map((mention) => mention.start >= end
        ? { ...mention, start: mention.start + delta, end: mention.end + delta } : mention);
    setMentions([...nextMentions, { id: file.id, start, end: start + label.length }]);
    setMessage(value);
    setMentionQuery(undefined);
    setError('');
    requestAnimationFrame(() => {
      composer.current?.focus();
      composer.current?.setSelectionRange(start + label.length + 1, start + label.length + 1);
    });
  }

  function navigateMentions(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!mentionQuery) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setMentionQuery(undefined);
    } else if (matches?.length) {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        chooseMention(matches[activeOption]);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveOption((index) => (index + step + matches.length) % matches.length);
      }
    }
  }

  function showTurn(turn: ChatTurn) {
    setConversation(turn.conversation);
    setProposal(turn.kind === 'evidence' ? turn : undefined);
    if (turn.kind === 'evidence' || turn.keepDraft) return;
    setMessage('');
    setMentions([]);
    setMentionQuery(undefined);
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!conversation || sending || proposal || !provider || !model || !message.trim()) return;
    setSending(true);
    setError('');
    try {
      const ids = [...mentions].sort((a, b) => a.start - b.start).map(({ id }) => id);
      showTurn(await window.investigationChat.send(caseId, provider, model, message, ids));
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setSending(false);
    }
  }

  async function review(approved: boolean) {
    if (!proposal || sending) return;
    setProposal(undefined);
    setSending(true);
    setError('');
    try {
      const resume = approved ? window.investigationChat.inspect : window.investigationChat.cancel;
      showTurn(await resume(caseId, proposal.token));
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setSending(false);
    }
  }

  const modelName = models.find((entry) => entry.id === model)?.name ?? model;
  const providerName = providers.find((entry) => entry.id === provider)?.name;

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
            <select id="chat-provider" value={provider} required disabled={sending || Boolean(proposal || conversation.provider)}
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
              <select id="chat-model" value={model} required disabled={sending || Boolean(proposal) || !provider || (!models.length && !model)}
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
          <textarea id="chat-message" ref={composer} rows={3} value={message} maxLength={12000}
            placeholder="Ask a question or type @ to reference evidence"
            aria-describedby="chat-provider-disclosure" aria-controls={mentionQuery ? 'chat-evidence-options' : undefined}
            aria-activedescendant={matches?.length ? `chat-evidence-option-${activeOption}` : undefined}
            required disabled={sending || Boolean(proposal)}
            onKeyDown={navigateMentions}
            onClick={({ currentTarget }) => updateMentionQuery(message, currentTarget.selectionStart, mentions)}
            onChange={({ currentTarget }) => changeDraft(currentTarget.value, currentTarget.selectionStart)} />
          {mentionQuery && (
            <div className="chat-evidence-options" id="chat-evidence-options" role="group" aria-label="Evidence matches">
              {!matches?.length && <p role="status">{files ? 'No matching evidence.' : 'Looking up evidence…'}</p>}
              {matches?.map((file, index) => (
                <button className="secondary" key={file.id} type="button" id={`chat-evidence-option-${index}`}
                  data-active={index === activeOption} title={file.name}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => chooseMention(file)}>
                  {file.name}
                  {files?.some((other) => other.id !== file.id && other.name === file.name) && (
                    <span className="muted"> · {new Date(file.importedAt).toLocaleString()}</span>
                  )}
                </button>
              ))}
            </div>
          )}
          <p id="chat-provider-disclosure" className="muted">
            {providerName
              ? `${providerName} receives your message, chat context, and may receive case filenames to find evidence.`
              : 'Choose a provider to send a message.'}
          </p>
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={sending || Boolean(proposal) || !provider || !model || !message.trim()}>
            {sending ? 'Sending…' : 'Send'}
          </button>
        </form>
      )}
      {open && proposal && (
        <ConfirmationDialog title={proposal.proposal.readsCompleted ? 'Send additional evidence?' : 'Send evidence to model?'}
          description={`${providerName} will receive ${proposal.proposal.files.map(({ name, location }) =>
            location ? `${name} (${location})` : name).join(', ')}.`}
          action="Send Evidence" actionClass="primary"
          onConfirm={() => void review(true)}
          onCancel={() => void review(false)} />
      )}
    </aside>
  );
}
