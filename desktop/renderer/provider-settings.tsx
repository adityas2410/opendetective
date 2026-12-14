import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { providers, type CustomEndpoint, type KeySource, type Provider, type ProvidersApi, type ProviderSettings } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

declare global {
  interface Window { modelProviders: ProvidersApi }
}

const sourceLabels: Record<KeySource, string> = {
  saved: 'Key configured', environment: 'Key configured', none: 'No key configured',
};

type KeyAction = 'test' | 'save' | 'remove';

export function ProviderSettingsDialog({ initialProvider, onClose, onChange }: {
  initialProvider: Provider;
  onClose: () => void;
  onChange: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<ProviderSettings>();
  const [pending, setPending] = useState<KeyAction>();
  const [error, setError] = useState('');
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const modifyingKey = pending === 'save' || pending === 'remove';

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

  async function refresh() {
    onChange();
    setSettings(await window.modelProviders.status());
  }

  function requestClose() {
    if (modifyingKey) return;
    if (dialog.current?.querySelector('[data-unsaved="true"]')) {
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
            onClick={requestClose} disabled={modifyingKey}>×</button>
        </div>
        {settings?.workerAvailable && <p className="muted">Connection tests use a short message without case data.</p>}
        {settings?.workerAvailable === false && <p className="muted">Connection testing is available in the development build.</p>}
        {settings?.secureStorage === false && <p className="muted">Saving keys requires protected storage, which is unavailable on this device.</p>}
        {error && <p role="alert" className="provider-error">{error}</p>}
        {providers.map(({ id, name }) => (
          <ProviderKeyForm key={id} provider={id} name={name} settings={settings} autoFocus={id === initialProvider}
            busy={Boolean(pending)} onPending={setPending} onChange={refresh} />
        ))}
      </dialog>
      {confirmingDiscard && <ConfirmationDialog title="Discard unsaved changes?"
        description="Closing Settings will discard keys and endpoint changes you entered without saving."
        action="Discard and close" onCancel={() => setConfirmingDiscard(false)} onConfirm={onClose} />}
    </>
  );
}

function ProviderKeyForm({ provider, name, settings, autoFocus, busy, onPending, onChange }: {
  provider: Provider;
  name: string;
  settings?: ProviderSettings;
  autoFocus: boolean;
  busy: boolean;
  onPending: (action?: KeyAction) => void;
  onChange: () => Promise<void>;
}) {
  const [key, setKey] = useState('');
  const [cleared, setCleared] = useState(false);
  const [draftEndpoint, setDraftEndpoint] = useState<CustomEndpoint>();
  const [visible, setVisible] = useState(false);
  const [pending, setPending] = useState<KeyAction>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const source = settings?.sources[provider];
  const canRemove = source === 'saved' || source === 'environment';
  const local = provider === 'ollama';
  const custom = provider === 'custom' ? draftEndpoint ?? settings?.custom ?? { url: '', model: '' } : undefined;
  const endpointChanged = custom && (custom.url !== (settings?.custom?.url ?? '') ||
    custom.model !== (settings?.custom?.model ?? ''));
  const endpointReady = !custom || Boolean(custom.url.trim() && custom.model.trim());
  const canSave = endpointReady && (cleared ||
    (key.trim() ? Boolean(settings?.secureStorage) : Boolean(endpointChanged)));

  async function run(action: KeyAction) {
    if (busy || !settings) return;
    setError('');
    setNotice('');
    setPending(action);
    onPending(action);
    try {
      if (action === 'test') {
        const result = await window.modelProviders.test(provider, key.trim() || undefined, custom);
        setNotice(`Connection verified with ${result.model}.`);
        return;
      }
      if (action === 'save') {
        await window.modelProviders.save(provider, key.trim(),
          custom && { url: custom.url.trim(), model: custom.model.trim() });
        setNotice(custom ? 'Endpoint saved.' : 'API key saved.');
      } else {
        await window.modelProviders.remove(provider, custom && { url: custom.url.trim(), model: custom.model.trim() });
        setNotice('Key removed.');
      }
      setKey('');
      setCleared(false);
      setVisible(false);
      await onChange();
      setDraftEndpoint(undefined);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'The operation failed. Try again.';
      setError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setPending(undefined);
      onPending(undefined);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canSave) void run(cleared ? 'remove' : 'save');
  }

  function clearKey() {
    setKey('');
    setVisible(false);
    setCleared(true);
    setNotice('');
    setError('');
  }

  return (
    <form className="provider-key-form" data-unsaved={Boolean(key.length || endpointChanged || cleared)} onSubmit={save}>
      <div className="heading provider-field-heading">
        {local || custom ? <strong>{name}</strong> : <label htmlFor={`provider-key-${provider}`}>{name} API key</label>}
        <small className="muted">{local ? 'Local server' : custom ?
          settings?.custom ? 'Endpoint configured' : 'No endpoint configured' : cleared ? 'Will remove on save' :
            source ? sourceLabels[source] : 'Checking key…'}</small>
      </div>
      {local && <p>Start Ollama on this device and install a chat model. Case Chat loads models from the local server.</p>}
      {custom && <div className="provider-endpoint-fields">
        <label htmlFor="custom-url">OpenAI-compatible base URL</label>
        <input id="custom-url" value={custom.url} disabled={busy || !settings} placeholder="https://your-endpoint.example/v1"
          onChange={(event) => setDraftEndpoint({ ...custom, url: event.target.value })} />
        <label htmlFor="custom-model">Model ID</label>
        <input id="custom-model" value={custom.model} disabled={busy || !settings}
          onChange={(event) => setDraftEndpoint({ ...custom, model: event.target.value })} />
        <label htmlFor="provider-key-custom">API key or token (optional)</label>
        {canRemove && settings?.custom && custom.url.trim().replace(/\/+$/, '') !== settings.custom.url &&
          <p className="muted">Enter a token for the new endpoint if it requires one.</p>}
      </div>}
      {!local && <>
      <div className="provider-key-input">
        <input id={`provider-key-${provider}`} name="apiKey" type={visible ? 'text' : 'password'} value={key}
          autoComplete="new-password" autoCapitalize="off" spellCheck={false}
          maxLength={4096} placeholder={canRemove && !cleared ? '••••••••' : 'Paste API key'}
          disabled={busy} readOnly={!settings} autoFocus={autoFocus}
          onKeyDown={(event) => {
            if (canRemove && !key && (event.key === 'Backspace' || event.key === 'Delete')) clearKey();
          }}
          onChange={(event) => { setKey(event.target.value); setCleared(false); setNotice(''); setError(''); }} />
        <button className="secondary" type="button" aria-label={`${visible ? 'Hide' : 'Show'} ${name} API key`}
          onClick={() => setVisible(!visible)} disabled={!key || busy}>{visible ? 'Hide' : 'Show'}</button>
        {canRemove && <button className="secondary" type="button" disabled={busy}
          onClick={cleared ? () => setCleared(false) : clearKey}>{cleared ? 'Undo clear' : 'Clear'}</button>}
      </div>
      </>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="provider-error">{error}</p>}
      <div className="actions provider-actions">
        <button className="secondary" type="button"
          disabled={!settings?.workerAvailable || busy || cleared || !endpointReady ||
            (!local && !custom && !key.trim() && (!source || source === 'none'))}
          onClick={() => void run('test')}>{pending === 'test' ? 'Testing…' : 'Test connection'}</button>
        {!local && <button className="primary" disabled={!settings || busy || !canSave}>
          {pending === 'save' || pending === 'remove' ? 'Saving…' : custom && !cleared ? 'Save endpoint' : 'Save key'}
        </button>}
      </div>
    </form>
  );
}
