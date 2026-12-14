import { useEffect, useRef, useState, type FormEvent } from 'react';
import { MAX_CHAT_TITLE_LENGTH, type ChatSession } from '../chat';
import type { EvidenceCitation } from '../evidence';
import type { Provider } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';
import { chatError, InvestigationChat } from './investigation-chat';

export function CaseChatSidebar({ caseId, open, onClose, onOpenCitation, onOpenProviders, providerRevision }: {
  caseId: string;
  open: boolean;
  onClose: () => void;
  onOpenCitation: (citation: EvidenceCitation) => void;
  onOpenProviders: (provider: Provider) => void;
  providerRevision: number;
}) {
  const [sessions, setSessions] = useState<ChatSession[]>();
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string>();
  const [visited, setVisited] = useState<string[]>([]);
  const [sending, setSending] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ id: string; title: string }>();
  const [deleting, setDeleting] = useState<ChatSession>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const activeChat = sessions?.find((session) => session.id === activeId);
  const searchTerm = query.trim().toLowerCase();
  const visibleSessions = sessions?.filter(({ title }) => title.toLowerCase().includes(searchTerm));

  useEffect(() => {
    if (!open) {
      setActiveId(undefined);
      setEditing(undefined);
      return;
    }
    let current = true;
    setError('');
    void window.investigationChat.list(caseId).then((saved) => {
      if (current) setSessions(saved);
    }, (failure) => {
      if (current) setError(chatError(failure));
    });
    return () => { current = false; };
  }, [caseId, open, reload]);

  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open, activeId]);

  function openChat(id: string) {
    setEditing(undefined);
    setVisited((ids) => ids.includes(id) ? ids : [...ids, id]);
    setActiveId(id);
  }

  function reportSending(id: string, pending: boolean) {
    setSending((ids) => pending ? [...ids, id] : ids.filter((item) => item !== id));
  }

  async function createChat() {
    setSaving(true);
    setError('');
    try {
      const session = await window.investigationChat.create(caseId);
      setSessions((items) => [...(items ?? []), session]);
      openChat(session.id);
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setSaving(false);
    }
  }

  async function renameChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || saving) return;
    setSaving(true);
    setError('');
    try {
      const saved = await window.investigationChat.rename(caseId, editing.id, editing.title);
      setSessions((items) => items?.map((item) => item.id === saved.id ? saved : item));
      setEditing(undefined);
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setSaving(false);
    }
  }

  async function deleteChat() {
    if (!deleting || saving) return;
    setSaving(true);
    setError('');
    try {
      await window.investigationChat.delete(caseId, deleting.id);
      setSessions((items) => items?.filter(({ id }) => id !== deleting.id));
      setVisited((ids) => ids.filter((id) => id !== deleting.id));
    } catch (failure) {
      setError(chatError(failure));
    } finally {
      setDeleting(undefined);
      setSaving(false);
    }
  }

  return (
    <aside id="case-chat" className="investigation-chat" aria-labelledby="chat-title" inert={!open}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || deleting) return;
        event.stopPropagation();
        if (editing) setEditing(undefined);
        else onClose();
      }}>
      <div className="chat-header">
        {activeChat && (
          <button type="button" className="secondary" aria-label="Back to chats" onClick={() => setActiveId(undefined)}>←</button>
        )}
        <h2 id="chat-title" ref={heading} tabIndex={-1} title={activeChat?.title}>{activeChat?.title ?? 'Case Chat'}</h2>
        {!activeChat && (
          <button type="button" className="primary" disabled={!sessions || saving} onClick={() => void createChat()}>
            New Chat
          </button>
        )}
      </div>

      <div className="chat-session-browser" hidden={Boolean(activeChat)}>
        {!sessions && !error && <p role="status">Loading chats…</p>}
        {error && <p role="alert">{error}{!sessions &&
          <> <button type="button" className="secondary" onClick={() => setReload((count) => count + 1)}>Retry</button></>}</p>}
        {sessions?.length === 0 && <p className="muted">No chats yet.</p>}
        {Boolean(sessions?.length) && (
          <input type="search" className="chat-session-search" aria-label="Search chats" placeholder="Search chats"
            value={query} onChange={(event) => setQuery(event.target.value)} />
        )}
        {Boolean(sessions?.length) && visibleSessions?.length === 0 && <p className="muted" role="status">No matching chats.</p>}
        {Boolean(visibleSessions?.length) && (
          <ul className="chat-sessions" aria-label="Chats in this case">
            {visibleSessions?.map((session) => (
              <li key={session.id}>
                {editing?.id === session.id ? (
                  <form className="chat-session-rename" onSubmit={renameChat}>
                    <label htmlFor="chat-session-title">Chat name</label>
                    <input id="chat-session-title" value={editing.title} maxLength={MAX_CHAT_TITLE_LENGTH}
                      autoFocus required disabled={saving}
                      onChange={(event) => setEditing({ id: session.id, title: event.target.value })} />
                    <div className="actions">
                      <button type="button" className="secondary" disabled={saving} onClick={() => setEditing(undefined)}>Cancel</button>
                      <button className="primary" disabled={saving || !editing.title.trim()}>Save</button>
                    </div>
                  </form>
                ) : (
                  <div className="chat-session-row">
                    <button type="button" className="chat-session-open" onClick={() => openChat(session.id)} title={session.title}>
                      <span>{session.title}</span>
                      {sending.includes(session.id) && <small role="status">Sending…</small>}
                    </button>
                    <button type="button" className="secondary" aria-label={`Rename ${session.title}`} disabled={saving}
                      onClick={() => setEditing({ id: session.id, title: session.title })}>Rename</button>
                    <button type="button" className="secondary" aria-label={`Delete ${session.title}`}
                      disabled={saving || sending.includes(session.id)} onClick={() => setDeleting(session)}>Delete</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Mounted threads keep their own draft and in-flight response while you switch chats. */}
      {sessions?.filter(({ id }) => visited.includes(id)).map(({ id }) => (
        <InvestigationChat key={id} caseId={caseId} chatId={id} active={open && id === activeId}
          onSendingChange={reportSending} onOpenCitation={onOpenCitation} onOpenProviders={onOpenProviders}
          providerRevision={providerRevision} />
      ))}
      {deleting && <ConfirmationDialog title={`Delete “${deleting.title}”?`}
        description="This permanently deletes this chat and its history. The case evidence and other chats stay available."
        action="Delete Chat" onCancel={() => { if (!saving) setDeleting(undefined); }}
        onConfirm={() => void deleteChat()} />}
    </aside>
  );
}
