import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { providers, type CustomEndpoint, type KeySource, type Provider, type ProvidersApi, type ProviderSettings } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

declare global {
  interface Window { modelProviders: ProvidersApi }
}

const sourceLabels: Record<KeySource, string> = {
  saved: 'Key configured', environment: 'Key configured', none: 'No key configured',
};

const configuredMask = '••••••••';

export function ProviderSettingsDialog({ initialProvider, onClose, onChange }: {
  initialProvider: Provider;
  onClose: () => void;
  onChange: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<ProviderSettings>();
  const [pending, setPending] = useState(false);
  const [drafts, setDrafts] = useState<Partial<Record<Provider, string>>>({});
  const [draftEndpoint, setDraftEndpoint] = useState<CustomEndpoint>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const custom = draftEndpoint ?? settings?.custom ?? { url: '', model: '' };
  const endpointChanged = custom.url !== (settings?.custom?.url ?? '') || custom.model !== (settings?.custom?.model ?? '');
  const keys: Partial<Record<Provider, string | null>> = {};
  for (const { id } of providers) {
    if (drafts[id]?.trim()) keys[id] = drafts[id].trim();
    else if (drafts[id] !== undefined && settings?.sources[id] !== 'none') keys[id] = null;
  }
  const unsaved = endpointChanged || Object.keys(keys).length > 0;
  const endpointReady = !(endpointChanged || 'custom' in keys) || Boolean(custom.url.trim() && custom.model.trim());
  const canSave = settings && unsaved && endpointReady &&
    (settings.secureStorage || Object.values(keys).every((key) => key === null));

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let current = true;
    void window.modelProviders.status().then((result) => {
      if (current) setSettings(result);
    }, () => {
      if (current) setError('Could not load model provider settings. Reopen Settings to try again.');
    });
    return () => { current = false; };
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !canSave) return;
    setPending(true);
    setError('');
    setNotice('');
    try {
      await window.modelProviders.save(keys, endpointChanged ? { url: custom.url.trim(), model: custom.model.trim() } : undefined);
      setDrafts({});
      setDraftEndpoint(undefined);
      onChange();
      setSettings(await window.modelProviders.status());
      setNotice('Changes saved.');
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Could not save changes. Try again.';
      setError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setPending(false);
    }
  }

  function requestClose() {
    if (pending) return;
    if (unsaved) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }

  return (
    <>
      <dialog ref={dialog} className="remove-dialog provider-dialog" aria-labelledby="provider-title"
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          requestClose();
        }}>
        <div className="heading">
          <h2 id="provider-title">Model providers</h2>
          <button className="secondary provider-close" type="button" aria-label="Close settings" title="Close settings"
            onClick={requestClose} disabled={pending}>×</button>
        </div>
        <p className="muted">To remove a configured key, clear its field and save your changes.</p>
        {settings?.secureStorage === false && <p className="muted">Saving keys requires protected storage, which is unavailable on this device.</p>}
        <form className="provider-settings-form" onSubmit={save}>
          {providers.map(({ id, name }) => (
            <ProviderKeyRow key={id} provider={id} name={name} settings={settings} autoFocus={id === initialProvider}
              busy={pending} maskKey={confirmingDiscard || pending} draft={drafts[id]}
              custom={id === 'custom' ? custom : undefined}
              onEndpointChange={(endpoint) => { setDraftEndpoint(endpoint); setNotice(''); }}
              onKeyChange={(key) => { setDrafts((current) => ({ ...current, [id]: key })); setNotice(''); }} />
          ))}
          <div className="provider-footer">
            {error && <p role="alert" className="provider-error">{error}</p>}
            {notice && <p role="status">{notice}</p>}
            <button className="primary" disabled={!canSave || pending}>{pending ? 'Saving…' : 'Save changes'}</button>
          </div>
        </form>
      </dialog>
      {confirmingDiscard && <ConfirmationDialog title="You have unsaved changes"
        description="Keep editing to save your changes, or close Settings without saving them."
        cancelLabel="Keep editing" action="Close without saving" onCancel={() => setConfirmingDiscard(false)} onConfirm={onClose} />}
    </>
  );
}

function ProviderKeyRow({ provider, name, settings, autoFocus, busy, maskKey, draft, custom,
  onEndpointChange, onKeyChange }: {
  provider: Provider;
  name: string;
  settings?: ProviderSettings;
  autoFocus: boolean;
  busy: boolean;
  maskKey: boolean;
  draft?: string;
  custom?: CustomEndpoint;
  onEndpointChange: (endpoint: CustomEndpoint) => void;
  onKeyChange: (key: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const [revealedKey, setRevealedKey] = useState('');
  const [revealing, setRevealing] = useState(false);
  const [error, setError] = useState('');
  const source = settings?.sources[provider];
  const configured = source === 'saved' || source === 'environment';
  const cleared = configured && draft !== undefined && !draft.trim();
  const local = provider === 'ollama';

  useEffect(() => {
    if (maskKey) {
      setVisible(false);
      setRevealedKey('');
    }
  }, [maskKey]);

  async function toggleVisibility() {
    if (visible) {
      setVisible(false);
      setRevealedKey('');
      return;
    }
    if (draft !== undefined) {
      setVisible(true);
      return;
    }
    setRevealing(true);
    setError('');
    try {
      setRevealedKey(await window.modelProviders.reveal(provider));
      setVisible(true);
    } catch {
      setError('Could not reveal the configured key.');
    } finally {
      setRevealing(false);
    }
  }

  return (
    <div className="provider-key-row">
      <div className="heading provider-field-heading">
        {local || custom ? <strong>{name}</strong> : <label htmlFor={`provider-key-${provider}`}>{name} API key</label>}
        <small className="muted">{local ? 'Local server' : cleared ? 'Will remove on save' : custom ?
          settings?.custom ? 'Endpoint configured' : 'No endpoint configured' :
            source ? sourceLabels[source] : 'Checking key…'}</small>
      </div>
      {local && <p>Start Ollama on this device and install a chat model. Case Chat loads models from the local server.</p>}
      {custom && <div className="provider-endpoint-fields">
        <label htmlFor="custom-url">OpenAI-compatible base URL</label>
        <input id="custom-url" value={custom.url} disabled={busy || !settings} placeholder="https://your-endpoint.example/v1"
          onChange={(event) => onEndpointChange({ ...custom, url: event.target.value })} />
        <label htmlFor="custom-model">Model ID</label>
        <input id="custom-model" value={custom.model} disabled={busy || !settings}
          onChange={(event) => onEndpointChange({ ...custom, model: event.target.value })} />
        <label htmlFor="provider-key-custom">API key or token (optional)</label>
        {configured && settings?.custom && custom.url.trim().replace(/\/+$/, '') !== settings.custom.url &&
          <p className="muted">Enter a token for the new endpoint if it requires one.</p>}
      </div>}
      {!local && <div className="provider-key-input">
        <input id={`provider-key-${provider}`} name="apiKey" type={visible && !maskKey ? 'text' : 'password'}
          value={draft ?? (configured ? (visible && !maskKey && revealedKey) || configuredMask : '')}
          autoComplete="new-password" autoCapitalize="off" spellCheck={false}
          maxLength={4096} placeholder="Paste API key"
          disabled={busy || revealing} readOnly={!settings} autoFocus={autoFocus}
          onFocus={(event) => { if (configured && draft === undefined) event.currentTarget.select(); }}
          onKeyDown={(event) => {
            if (configured && draft === undefined && !revealedKey && (event.key === 'Backspace' || event.key === 'Delete')) {
              event.preventDefault();
              onKeyChange('');
            }
          }}
          onChange={(event) => {
            onKeyChange(event.target.value.replaceAll('•', ''));
            setRevealedKey('');
            setError('');
          }} />
        <button className="provider-eye" type="button" aria-label={`${visible ? 'Hide' : 'Show'} ${name} API key`}
          title={visible ? 'Hide key' : 'Show key'} onClick={() => void toggleVisibility()}
          disabled={!(draft ?? (configured ? configuredMask : '')) || busy || revealing}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none"
            stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" />
            <circle cx="12" cy="12" r="2.5" />
            {visible && <path d="m3 3 18 18" />}
          </svg>
        </button>
      </div>}
      {error && <p role="alert" className="provider-error">{error}</p>}
    </div>
  );
}
