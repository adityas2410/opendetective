import { lazy, Suspense, Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import { remarkChatCitations } from './chat-markdown';
import type { ChatApi, ChatModel, ChatProgress, Conversation } from '../chat';
import type { EvidenceCitation, EvidenceRecord } from '../evidence';
import { providers, type Provider } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

const PdfPreview = lazy(() => import('./pdf-preview'));

function ReviewMedia({ type, base64, mime_type }: { type: string; base64: string; mime_type: string }) {
  const bytes = useRef<Uint8Array | undefined>(undefined);
  if (type === 'image') return <img src={`data:${mime_type};base64,${base64}`} alt="Selected evidence" />;
  bytes.current ??= Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  return <Suspense fallback="Loading selected pages…"><PdfPreview bytes={bytes.current} /></Suspense>;
}

interface Mention {
  id: string;
  start: number;
  end: number;
}

interface SubmittedMessage {
  id: string;
  text: string;
  mentions: Mention[];
}

const modelCatalog = new Map<string, ChatModel[]>();

declare global {
  interface Window {
    investigationChat: ChatApi;
  }
}

export function chatError(error: unknown) {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    : 'Could not complete the chat request.';
}

function progressText(progress?: ChatProgress) {
  switch (progress?.stage) {
    case 'checking': return 'Checking ' + progress.files.join(', ') + '…';
    case 'review': return 'Waiting for sharing review…';
    case 'calculating': return 'Calculating CSV results…';
    case 'searching': return 'Finding more files…';
    case 'planning': return 'Understanding your question…';
    default: return 'Preparing your request…';
  }
}

function CitationButton({ source, onOpen, children }: {
  source: EvidenceCitation;
  onOpen: (citation: EvidenceCitation) => void;
  children: ReactNode;
}) {
  const label = source.location ? source.name + ', ' + source.location : source.name;
  return <button type="button" className="chat-citation" aria-label={'Open evidence: ' + label}
    title={label} onClick={() => onOpen(source)}>{children}</button>;
}

export function InvestigationChat({ caseId, chatId, active, onSendingChange, onOpenCitation,
  onOpenProviders, providerRevision }: {
  caseId: string;
  chatId: string;
  active: boolean;
  onSendingChange: (chatId: string, sending: boolean) => void;
  onOpenCitation: (citation: EvidenceCitation) => void;
  onOpenProviders: (provider: Provider) => void;
  providerRevision: number;
}) {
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
  const [outgoing, setOutgoing] = useState<{ message: SubmittedMessage; error?: string; progress?: ChatProgress }>();
  const [sharing, setSharing] = useState<{ submitted: SubmittedMessage; scope: EvidenceRecord[]; clearDraft: boolean; provider: string; model: string }>();
  const [checkingScope, setCheckingScope] = useState(false);
  const [error, setError] = useState('');
  const transcript = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const sendingRequest = useRef(false);
  const stickToLatest = useRef(true);
  const sending = outgoing !== undefined && outgoing.error === undefined;
  const fieldId = `chat-${chatId}`;
  const mentionStart = mentionQuery?.start;
  const matches = mentionQuery && files?.filter((file) =>
    file.name.toLowerCase().includes(mentionQuery.text.toLowerCase())).slice(0, 10);

  useEffect(() => window.investigationChat.onProgress((event) => {
    if (event.caseId !== caseId || event.chatId !== chatId) return;
    setOutgoing((current) => {
      if (!current || current.message.id !== event.turnId || current.error !== undefined) return current;
      return { ...current, progress: event.progress };
    });
  }), [caseId, chatId]);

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
    if (active && stickToLatest.current && transcript.current) {
      transcript.current.scrollTop = transcript.current.scrollHeight;
    }
  }, [conversation?.messages.length, outgoing, active]);

  useEffect(() => {
    if (active && mentionStart !== undefined) {
      document.getElementById(`${fieldId}-option-${activeOption}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [active, activeOption, fieldId, files, mentionStart]);

  useEffect(() => {
    let active = true;
    void window.investigationChat.load(caseId, chatId).then((saved) => {
      if (!active) return;
      setConversation(saved);
      setProvider(saved.provider ?? '');
      setModel(saved.model);
      setModelSettingsOpen(!saved.model);
    }, (failure) => {
      if (active) setError(chatError(failure));
    });
    return () => { active = false; };
  }, [caseId, chatId]);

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
  }, [provider, refresh, providerRevision]);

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

  async function sendMessage(submitted: SubmittedMessage, approvedEvidence?: string[]) {
    if (sendingRequest.current || !provider || !model) return;
    sendingRequest.current = true;
    stickToLatest.current = true;
    setOutgoing({ message: submitted });
    onSendingChange(chatId, true);
    setError('');
    try {
      const ids = [...submitted.mentions].sort((a, b) => a.start - b.start).map(({ id }) => id);
      setConversation(await window.investigationChat.send(caseId, chatId, provider, model, submitted.text, ids, submitted.id, approvedEvidence));
      setOutgoing(undefined);
    } catch (failure) {
      setOutgoing({ message: submitted, error: chatError(failure) || 'Could not send the message.' });
    } finally {
      sendingRequest.current = false;
      onSendingChange(chatId, false);
    }
  }

  function clearComposer() {
    setMessage('');
    setMentions([]);
    setMentionQuery(undefined);
  }

  async function requestSend(submitted: SubmittedMessage, clearDraft: boolean) {
    if (checkingScope || sharing || sendingRequest.current || !provider || !model) return;
    if (provider === 'ollama') {
      if (clearDraft) clearComposer();
      void sendMessage(submitted);
      return;
    }
    setCheckingScope(true);
    try {
      const scope = await window.evidence.list(caseId);
      setSharing({ submitted, scope, clearDraft, provider, model });
    } catch (failure) { setError(chatError(failure)); }
    finally { setCheckingScope(false); }
  }

  function approveSharing() {
    if (!sharing) return;
    const { submitted, scope, clearDraft } = sharing;
    if (sharing.provider !== provider || sharing.model !== model) {
      setSharing(undefined);
      setError('The chat model changed. Review the sharing scope again.');
      return;
    }
    setSharing(undefined);
    if (clearDraft) clearComposer();
    void sendMessage(submitted, scope.map(({ id }) => id));
  }

  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!conversation || outgoing || sendingRequest.current || !provider || !model || !message.trim()) return;
    void requestSend({ id: crypto.randomUUID(), text: message, mentions }, true);
  }

  function editMessage(submitted: SubmittedMessage) {
    setMessage(submitted.text);
    setMentions(submitted.mentions);
    setOutgoing(undefined);
    requestAnimationFrame(() => composer.current?.focus());
  }

  const modelName = models.find((entry) => entry.id === model)?.name ?? model;

  const review = outgoing?.progress?.stage === 'review' && !outgoing.error ? outgoing.progress : undefined;
  function respond(approved: boolean) {
    if (!outgoing || !review) return;
    void window.investigationChat.review(caseId, chatId, outgoing.message.id, review.token, approved)
      .catch(failure => setError(chatError(failure)));
  }

  return (
    <div className="chat-thread" hidden={!active}>
      <div className="chat-transcript" ref={transcript} aria-live="polite" onScroll={({ currentTarget }) => {
        stickToLatest.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 32;
      }}>
        {!conversation && !error && <p role="status">Loading chat…</p>}
        {conversation?.messages.length === 0 && !outgoing && <p className="muted">No messages yet.</p>}
        {(Boolean(conversation?.messages.length) || outgoing) && (
          <ol className="chat-messages" aria-label="Chat history">
            {conversation?.messages.map((entry, index) => (
              <li className={entry.role === 'human' ? 'chat-message human' : 'chat-message assistant'} key={index}>
                <strong className="chat-message-role">{entry.role === 'human' ? 'You' : 'AI'}</strong>
                {entry.role === 'human' ? <p>{entry.text}</p> : (
                  <div className="chat-markdown">
                    <Markdown skipHtml disallowedElements={['img']}
                      remarkPlugins={[[remarkChatCitations, entry.citations]]}
                      components={{
                        a: ({ node, children, ...attributes }) => {
                          const index = node?.properties['data-chat-citation'];
                          const citation = typeof index === 'string' ? entry.citations?.[Number(index)] : undefined;
                          if (!citation) return <a {...attributes}>{children}</a>;
                          return <CitationButton source={citation} onOpen={onOpenCitation}>{children}</CitationButton>;
                        },
                      }}>
                      {entry.text}
                    </Markdown>
                  </div>
                )}
                {entry.readSources?.length ? (
                  <p className="muted">Files read: {entry.readSources.map((source, index) => (
                    <Fragment key={source.id}>
                      {index > 0 && ', '}
                      <CitationButton source={source} onOpen={onOpenCitation}>{source.name}</CitationButton>
                    </Fragment>
                  ))}</p>
                ) : entry.evidenceRead && (
                  <p className="muted">{entry.evidenceRead.length
                    ? `Files read: ${entry.evidenceRead.join(', ')}`
                    : 'No files read for this reply.'}</p>
                )}
              </li>
            ))}
            {outgoing && (
              <>
                <li className="chat-message human">
                  <strong className="chat-message-role">You</strong>
                  <p>{outgoing.message.text.trim()}</p>
                </li>
                {outgoing.error === undefined ? (
                  <li className="chat-turn-status muted"><p role="status">{progressText(outgoing.progress)}</p>
                    <button type="button" className="secondary" onClick={() => void window.investigationChat.cancel(caseId, chatId, outgoing.message.id).catch(failure => setError(chatError(failure)))}>Cancel</button></li>
                ) : (
                  <li className="chat-turn-status">
                    <p role="alert">{outgoing.error}</p>
                    <div className="chat-turn-actions">
                      <button type="button" className="secondary" disabled={!provider || !model || checkingScope || Boolean(sharing)}
                        onClick={() => void requestSend(outgoing.message, false)}>Retry</button>
                      <button type="button" className="secondary" onClick={() => editMessage(outgoing.message)}>Edit message</button>
                    </div>
                  </li>
                )}
              </>
            )}
          </ol>
        )}
        {!conversation && error && <p role="alert">{error}</p>}
      </div>
      {conversation && (
        <form className="chat-composer" onSubmit={send}>
          <button className="secondary chat-model-toggle" type="button"
            aria-expanded={modelSettingsOpen} aria-controls={`${fieldId}-settings`}
            onClick={() => setModelSettingsOpen((expanded) => !expanded)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" fill="none"
              stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d={modelSettingsOpen ? 'm4 6 4 4 4-4' : 'm6 4 4 4-4 4'} />
            </svg>
            <span>Model Settings</span>
            {modelName && <span className="chat-selected-model" title={modelName}>{modelName}</span>}
          </button>
          <div id={`${fieldId}-settings`} className="chat-model-settings" hidden={!modelSettingsOpen}>
            <label htmlFor={`${fieldId}-provider`}>Provider</label>
            <select id={`${fieldId}-provider`} value={provider} required disabled={sending || Boolean(conversation.provider)}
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
            <label htmlFor={`${fieldId}-model`}>Model</label>
            <div className="chat-model-picker">
              <select id={`${fieldId}-model`} value={model} required disabled={sending || !provider || (!models.length && !model)}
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
            <button className="secondary chat-provider-connect" type="button"
              onClick={() => onOpenProviders(providers.find(({ id }) => id === provider)?.id ?? 'gemini')}>Connect a model</button>
          </div>
          <label htmlFor={`${fieldId}-message`}>Message</label>
          <textarea id={`${fieldId}-message`} ref={composer} rows={3} value={message} maxLength={12000}
            placeholder="Ask a question or type @ to reference evidence"
            aria-controls={mentionQuery ? `${fieldId}-options` : undefined}
            aria-activedescendant={matches?.length ? `${fieldId}-option-${activeOption}` : undefined}
            required disabled={Boolean(outgoing) || checkingScope}
            onKeyDown={navigateMentions}
            onClick={({ currentTarget }) => updateMentionQuery(message, currentTarget.selectionStart, mentions)}
            onChange={({ currentTarget }) => changeDraft(currentTarget.value, currentTarget.selectionStart)} />
          {mentionQuery && (
            <div className="chat-evidence-options" id={`${fieldId}-options`} role="group" aria-label="Evidence matches">
              {!matches?.length && <p role="status">{files ? 'No matching evidence.' : 'Looking up evidence…'}</p>}
              {matches?.map((file, index) => (
                <button className="secondary" key={file.id} type="button" id={`${fieldId}-option-${index}`}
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
          {error && <p role="alert">{error}</p>}
          <button className="primary" disabled={!!outgoing || checkingScope || Boolean(sharing) || !provider || !model || !message.trim()}>Send</button>
        </form>
      )}
      {active && review && outgoing && <ConfirmationDialog key={review.token}
        title={review.kind === 'embedding' ? 'Review embedding search text' : 'Review selected evidence'}
        description={`Send to ${review.recipient}? Declining lets Chat continue with previously approved information.`}
        action="Approve and send" actionClass="primary" cancelLabel="Decline and continue"
        onCancel={() => respond(false)} onConfirm={() => respond(true)}>
        <div className="chat-review">{review.items.map((item, index) =>
          typeof item === 'string' || item.type === 'text'
            ? <pre key={index}>{typeof item === 'string' ? item : item.text}</pre>
            : <ReviewMedia key={index} {...item} />)}</div>
      </ConfirmationDialog>}
      {active && sharing && <ConfirmationDialog title="Review model sharing"
        description={`Provider: ${providers.find(({ id }) => id === sharing.provider)?.name ?? sharing.provider}\nModel: ${sharing.model}\n\nSend the message, recent conversation, case title, investigation description and the following file list. Review selected evidence and calculations before sharing them. Hosted embedding searches require separate approval.\n${sharing.scope.map(({ name }) => name).join('\n') || 'No files'}`}
        action="Send message" actionClass="primary" onCancel={() => setSharing(undefined)} onConfirm={approveSharing} />}
    </div>
  );
}
