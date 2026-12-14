import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { providers, type KeySource, type Provider, type ProvidersApi, type ProviderSettings } from '../providers';
import { ConfirmationDialog } from './confirmation-dialog';

declare global {
  interface Window { modelProviders: ProvidersApi }
}

const sourceLabels: Record<KeySource, string> = {
  saved: 'Key configured', session: 'Key for this session', environment: 'Key configured', none: 'No key configured',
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
    const fields = dialog.current?.querySelectorAll<HTMLInputElement>('input[name="apiKey"]');
    if (fields && Array.from(fields).some((field) => field.value.length > 0)) {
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
        {settings?.secureStorage === false && <p className="muted">Protected storage is unavailable. Keys are kept for this session only.</p>}
        {error && <p role="alert" className="provider-error">{error}</p>}
        {providers.map(({ id, name }) => (
          <ProviderKeyForm key={id} provider={id} name={name} settings={settings} autoFocus={id === initialProvider}
            busy={Boolean(pending)} onPending={setPending} onChange={refresh} />
        ))}
        <div className="provider-planned">
          <h3>Planned providers</h3>
          <p>Anthropic (Claude), xAI (Grok), OpenRouter, Ollama (local), and custom endpoints including compatible Hugging Face deployments.</p>
        </div>
      </dialog>
      {confirmingDiscard && <ConfirmationDialog title="Discard unsaved keys?"
        description="Closing Settings will discard the API keys you entered without saving."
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
  const [visible, setVisible] = useState(false);
  const [sessionOnly, setSessionOnly] = useState(false);
  const [pending, setPending] = useState<KeyAction>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const source = settings?.sources[provider];
  const canRemove = source === 'saved' || source === 'session';

  async function run(action: KeyAction) {
    if (busy || !settings) return;
    setError('');
    setNotice('');
    setPending(action);
    onPending(action);
    try {
      if (action === 'test') {
        const result = await window.modelProviders.test(provider, key.trim() || undefined);
        setNotice(`Connection verified with ${result.model}.`);
        return;
      }
      if (action === 'save') {
        await window.modelProviders.save(provider, key, sessionOnly || !settings.secureStorage);
        setNotice('API key saved.');
      } else {
        await window.modelProviders.remove(provider);
        setNotice('Key removed.');
      }
      setKey('');
      setVisible(false);
      await onChange();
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
    if (key.trim()) void run('save');
  }

  return (
    <form className="provider-key-form" onSubmit={save}>
      <div className="heading provider-field-heading">
        <label htmlFor={`provider-key-${provider}`}>{name} API key</label>
        <small className="muted">{source ? sourceLabels[source] : 'Checking key…'}</small>
      </div>
      <div className="provider-key-input">
        <input id={`provider-key-${provider}`} name="apiKey" type={visible ? 'text' : 'password'} value={key}
          autoComplete="new-password" autoCapitalize="off" spellCheck={false}
          maxLength={4096} placeholder={source && source !== 'none' ? 'Paste a replacement key' : 'Paste API key'}
          disabled={busy} readOnly={!settings} autoFocus={autoFocus}
          onChange={(event) => { setKey(event.target.value); setNotice(''); setError(''); }} />
        <button className="secondary" type="button" aria-label={`${visible ? 'Hide' : 'Show'} ${name} API key`}
          onClick={() => setVisible(!visible)} disabled={!key || busy}>{visible ? 'Hide' : 'Show'}</button>
      </div>
      <label className="provider-session">
        <input type="checkbox" checked={sessionOnly || settings?.secureStorage === false}
          disabled={!settings?.secureStorage || busy || !key.trim()} onChange={(event) => setSessionOnly(event.target.checked)} />
        Use for this session only
      </label>
      {key.trim() && sessionOnly && source === 'saved' &&
        <p className="muted">The saved key will be used again after restarting the app.</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="provider-error">{error}</p>}
      <div className="actions provider-actions">
        {canRemove && <button className="secondary" type="button" disabled={busy}
          onClick={() => void run('remove')}>{pending === 'remove' ? 'Removing…' : 'Remove key'}</button>}
        <button className="secondary" type="button"
          disabled={!settings?.workerAvailable || busy || (!key.trim() && (!source || source === 'none'))}
          onClick={() => void run('test')}>{pending === 'test' ? 'Testing…' : 'Test connection'}</button>
        <button className="primary" disabled={!settings || busy || !key.trim()}>
          {pending === 'save' ? 'Saving…' : 'Save key'}
        </button>
      </div>
    </form>
  );
}
