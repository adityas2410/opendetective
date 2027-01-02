import { Fragment, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import { remarkChatCitations } from './chat-markdown';
import type { GraphCard, ChatActivity, ChatApi, ChatModel, ChatProgress, Conversation, SharingScope } from '../chat';
import type { GraphReference } from '../graph';
import type { EvidenceCitation, EvidenceRecord } from '../evidence';
import { providers } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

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
    case 'calculating': return 'Calculating CSV results…';
    case 'findings': return 'Searching saved findings…';
    case 'searching': return 'Searching the knowledge graph…';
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

const graphOutcome = {
  matched: 'Graph search',
  empty: 'No graph matches',
  unavailable: 'Knowledge graph unavailable',
  declined: 'Graph search declined',
};

function fileCountLabel(label: string, sources: EvidenceCitation[]) {
  const count = new Set(sources.map(source => source.id)).size;
  return count ? label + ' (' + count + (count === 1 ? ' file)' : ' files)') : label;
}

function SourceFiles({ sources, onOpen }: {
  sources: EvidenceCitation[];
  onOpen: (citation: EvidenceCitation) => void;
}) {
  const files = new Map<string, EvidenceCitation[]>();
  for (const source of sources) {
    const group = files.get(source.id) ?? [];
    if (!group.some(item => item.start === source.start && item.end === source.end && item.location === source.location)) {
      group.push(source);
    }
    files.set(source.id, group);
  }

  return <ul className="chat-source-list">
    {Array.from(files, ([id, group]) => (
      <li key={id}>
        {group.length === 1 && !group[0].location ? (
          <CitationButton source={group[0]} onOpen={onOpen}>{group[0].name}</CitationButton>
        ) : (
          <>
            <span>{group[0].name}</span>
            <div className="chat-source-locations">
              {group.map((source, index) => (
                <CitationButton key={index} source={source} onOpen={onOpen}>
                  {source.location ?? 'Open file'}
                </CitationButton>
              ))}
            </div>
          </>
        )}
      </li>
    ))}
  </ul>;
}

function GraphLink({ item, onOpen, children }: {
  item: GraphReference;
  onOpen: (item: GraphReference) => void;
  children: ReactNode;
}) {
  const hint = 'Show ' + (typeof children === 'string' ? children : item.label) +
    ' in the knowledge graph · ' + item.context;
  return <button type="button" className="chat-graph-link" title={hint} aria-label={hint}
    onClick={() => onOpen({ ...item })}>{children}</button>;
}

function graphReferenceLabel(references: Map<string, GraphReference>) {
  let relationships = 0;
  for (const item of references.values()) {
    if (item.kind === 'relationship') relationships++;
  }
  const nodes = references.size - relationships;
  const counts = [];
  if (nodes) counts.push(nodes === 1 ? '1 node' : nodes + ' nodes');
  if (relationships) counts.push(relationships === 1 ? '1 relationship' : relationships + ' relationships');
  return 'Graph references (' + counts.join(', ') + ')';
}

function AnswerSources({ activity, onOpen, graphLinks, graphCard, caseId, onOpenGraph }: {
  graphCard?: GraphCard;
  graphLinks?: Record<string, GraphReference>;
  caseId: string;
  onOpenGraph: (item: GraphReference) => void;
  activity: ChatActivity;
  onOpen: (citation: EvidenceCitation) => void;
}) {
  const { searches, files, calculations, attempted } = activity;
  const references = new Map<string, GraphReference>();
  const applied = graphCard?.state === 'applied' ? graphCard.items : [];
  for (const item of [...Object.values(graphLinks ?? {}), ...applied]) {
    if (item.caseId === caseId && !references.has(item.id)) references.set(item.id, item);
  }
  if (!attempted && !references.size) return <p className="muted">No case search</p>;

  const matches = searches.flatMap(search => search.sources);
  const graphMatched = searches.some(search => search.graph === 'matched');
  const savedOnly = !graphMatched && searches.some(search => search.saved);
  const searchLabel = fileCountLabel(savedOnly ? 'Saved findings' : 'Graph search', matches);
  const evidenceLabel = fileCountLabel('Evidence opened', files);
  const referenceLabel = references.size ? graphReferenceLabel(references) : '';
  const methods = [];
  if (referenceLabel) methods.push(referenceLabel);
  if (matches.length || graphMatched || savedOnly) methods.push(searchLabel);
  if (files.length) methods.push(evidenceLabel);
  if (calculations.length) methods.push('CSV calculation');
  const labels = methods.length ? ['Sources used', ...methods] : [];
  for (const search of searches) {
    const outcome = graphOutcome[search.graph];
    if (search.graph !== 'matched' && !labels.includes(outcome)) labels.push(outcome);
    if (search.partial && !labels.includes('Partial coverage')) labels.push('Partial coverage');
  }
  if (!labels.length) return <p className="muted">No evidence returned</p>;

  return (
    <details className="chat-sources muted">
      <summary>{labels.map((label, index) => (
        <Fragment key={label}>
          {index > 0 && ' · '}<span>{label}</span>
        </Fragment>
      ))}</summary>
      {referenceLabel && <section>
        <h4>{referenceLabel}</h4>
        <ul className="chat-source-list">
          {Array.from(references.values(), item => (
            <li key={item.id}>
              <GraphLink item={item} onOpen={onOpenGraph}>
                {item.from && item.to ? item.from + ' → ' + item.label + ' → ' + item.to : item.label}
              </GraphLink>
              <span className="chat-source-context">{item.context}</span>
            </li>
          ))}
        </ul>
      </section>}
      {searches.length > 0 && <section>
        <h4>{searchLabel}</h4>
        {searches.map((search, index) => (
          (searches.length > 1 || search.graph !== 'matched' || search.partial) &&
          <div key={index}>
            {searches.length > 1 && 'Search ' + (index + 1) + ' · '}
            {graphOutcome[search.graph]}
            {search.saved && !savedOnly && ' · Saved findings'}
            {search.partial && ' · Partial coverage'}
          </div>
        ))}
        {matches.length > 0 && <SourceFiles sources={matches} onOpen={onOpen} />}
      </section>}
      {files.length > 0 && <section>
        <h4>{evidenceLabel}</h4>
        <SourceFiles sources={files} onOpen={onOpen} />
      </section>}
      {calculations.map((sources, index) => (
        <section key={index}>
          <h4>CSV calculation{calculations.length > 1 && ' ' + (index + 1)}</h4>
          <SourceFiles sources={sources} onOpen={onOpen} />
        </section>
      ))}
    </details>
  );
}

export function InvestigationChat({ caseId, chatId, active, onSendingChange, onOpenCitation, onOpenGraph,
  providerRevision }: {
  caseId: string;
  chatId: string;
  active: boolean;
  onSendingChange: (chatId: string, sending: boolean) => void;
  onOpenCitation: (citation: EvidenceCitation) => void;
  onOpenGraph: (item: GraphReference) => void;
  providerRevision: number;
}) {
  const [conversation, setConversation] = useState<Conversation>();
  const [savingCard, setSavingCard] = useState(false);
  const [cardNotice, setCardNotice] = useState('');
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
  const [sharing, setSharing] = useState<{ submitted: SubmittedMessage; scope: SharingScope; clearDraft: boolean; provider: string; model: string }>();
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

  async function decide(card: GraphCard, decision: 'yes' | 'no' | 'select', toggle?: number) {
    if (sendingRequest.current || outgoing) return;
    sendingRequest.current = true;
    setSavingCard(true);
    setError('');
    setCardNotice('');
    onSendingChange(chatId, true);
    const selected = card.state === 'pending'
      ? card.items.flatMap((item, i) => item.selected !== (toggle === i) ? [i] : []) : [];
    try {
      const updated = await window.investigationChat.decide(caseId, chatId, card.turn, card.token, decision, selected);
      setConversation(updated);
      setCardNotice(updated.notice ?? '');
    } catch (failure) {
      setError(chatError(failure) || 'Could not save the graph decision. Retry the update.');
      // An interrupted publication may already have staged the approved changes.
      setConversation(await window.investigationChat.load(caseId, chatId).catch(() => conversation));
    } finally {
      sendingRequest.current = false;
      setSavingCard(false);
      onSendingChange(chatId, false);
    }
  }

  const pendingTurn = conversation?.messages.find(entry => entry.graphCard?.state === 'pending')?.graphCard?.turn;
  const cardElement = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = cardElement.current;
    if (!active || outgoing || !element || !pendingTurn) return;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(row => row.isIntersecting)) return;
      observer.disconnect();
      void window.investigationChat.cardShown(caseId, chatId, pendingTurn).catch(() => {});
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [caseId, chatId, pendingTurn, active, outgoing]);

  function graphCard(card: GraphCard) {
    if (card.state === 'applied') return <p className="graph-result">
      {card.items.length ? 'Graph updated \u00b7 ' : 'Already in the graph'}
      {card.items.map(item => <GraphLink key={item.id} item={item} onOpen={onOpenGraph}>{item.label}</GraphLink>)}
    </p>;
    if (outgoing) return null;
    if (card.state === 'applying') return <div className="graph-proposal">
      <strong>Graph update awaiting publication</strong>
      <button type="button" disabled={savingCard} onClick={() => void decide(card, 'yes')}>Retry update</button>
    </div>;
    if (card.state !== 'pending') return null;
    return <section ref={cardElement} className="graph-proposal" aria-label="Proposed graph update">
      <strong>Update graph?</strong>
      {card.items.map((item, index) => <div key={index}>
        <label><input type="checkbox" checked={item.selected} disabled={savingCard || checkingScope}
          onChange={() => void decide(card, 'select', index)} />{item.fact}</label>
        <div className="muted">{item.changes.join(' \u00b7 ')}</div>
        {item.preview && <details><summary>Source excerpt</summary><p>{item.preview}</p></details>}
        {item.citations.map((c, i) => <CitationButton key={i} source={c} onOpen={onOpenCitation}>
          {[c.name, c.location].filter(Boolean).join(' \u00b7 ')}
        </CitationButton>)}
      </div>)}
      {cardNotice && <span role="status">{cardNotice}</span>}
      <div className="graph-actions">
        <button type="button" className="primary" disabled={savingCard || checkingScope || !card.items.some(i => i.selected)}
          onClick={() => void decide(card, 'yes')}>Yes</button>
        <button type="button" className="secondary" disabled={savingCard || checkingScope}
          onClick={() => void decide(card, 'no')}>No</button>
      </div>
    </section>;
  }

  async function sendMessage(submitted: SubmittedMessage, approvalToken?: string) {
    if (sendingRequest.current || !provider || !model) return;
    sendingRequest.current = true;
    stickToLatest.current = true;
    setCardNotice('');
    setOutgoing({ message: submitted });
    onSendingChange(chatId, true);
    setError('');
    try {
      const ids = [...submitted.mentions].sort((a, b) => a.start - b.start).map(({ id }) => id);
      setConversation(await window.investigationChat.send(caseId, chatId, provider, model, submitted.text, ids, submitted.id, approvalToken));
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
    setCheckingScope(true);
    try {
      const scope = await window.investigationChat.scope(caseId, chatId, provider, model);
      if (!scope.needsApproval) {
        if (clearDraft) clearComposer();
        void sendMessage(submitted);
        return;
      }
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
    void sendMessage(submitted, scope.token);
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

  function describeSharing(scope: SharingScope) {
    const lines = ['Approval covers this chat and all case files, including files you add later.'];
    if (scope.chat) {
      lines.push('Chat model: ' + scope.chat,
        'Messages, recent history, case title and description, file names, graph findings, excerpts, images, PDF pages and calculation results may be sent.');
    }
    if (scope.embedding) {
      lines.push('Embedding model: ' + scope.embedding,
        'Graph searches send search text to this provider, which may include case details.');
    }
    lines.push('Changing the provider, model or endpoint requires another review.');
    lines.push('Current evidence:\n' + (scope.files.join('\n') || 'No files'));
    return lines.join('\n\n');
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
                          const ref = attributes.href?.match(/^#(G[1-9][0-9]*)$/)?.[1];
                          if (ref) {
                            const item = entry.graphLinks?.[ref];
                            if (!item || item.caseId !== caseId || typeof children !== 'string') return <>{children}</>;
                            const directed = item.from && item.to && [item.from, item.label, item.to].join(' → ');
                            if (children.toLowerCase() !== item.label.toLowerCase() && children !== directed) {
                              return <>{children}</>;
                            }
                            return <GraphLink item={item} onOpen={onOpenGraph}>{children}</GraphLink>;
                          }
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
                {entry.graphCard && graphCard(entry.graphCard)}
                {entry.activity ? (
                  <AnswerSources activity={entry.activity} onOpen={onOpenCitation}
                    caseId={caseId} graphLinks={entry.graphLinks} graphCard={entry.graphCard} onOpenGraph={onOpenGraph} />
                ) : entry.readSources?.length ? (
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
                  <li className="chat-turn-status muted"><p role="status">{progressText(outgoing.progress)}</p></li>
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
          <button className="primary" disabled={savingCard || !!outgoing || checkingScope || Boolean(sharing) || !provider || !model || !message.trim()}>Send</button>
        </form>
      )}
      {active && sharing && <ConfirmationDialog title="Review sharing for this chat"
        description={describeSharing(sharing.scope)}
        action="Approve chat and send" actionClass="primary" onCancel={() => setSharing(undefined)} onConfirm={approveSharing} />}
    </div>
  );
}
