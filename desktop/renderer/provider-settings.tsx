import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { providers, type KeySource, type Provider, type ProvidersApi, type ProviderSettings } from '../providers';

declare global {
  interface Window { modelProviders: ProvidersApi }
}

const sourceLabels: Record<KeySource, string> = {
  saved: 'Key saved', session: 'Key for this session', environment: 'Key from development environment', none: 'No key configured',
};

export function ProviderSettingsDialog({ initialProvider, onClose, onChange }: {
  initialProvider: Provider;
  onClose: () => void;
  onChange: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<ProviderSettings>();
  const [provider, setProvider] = useState(initialProvider);
  const [key, setKey] = useState('');
  const [sessionOnly, setSessionOnly] = useState(false);
  const [pending, setPending] = useState<'test' | 'save' | 'remove'>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const source = settings?.sources[provider];
  const canRemove = source === 'saved' || source === 'session';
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

  async function run(action: 'test' | 'save' | 'remove') {
    if (pending || !settings) return;
    setError('');
    setNotice('');
    setPending(action);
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
        setNotice('App-managed key removed.');
      }
      setKey('');
      onChange();
      setSettings(await window.modelProviders.status());
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'The operation failed. Try again.';
      setError(message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''));
    } finally {
      setPending(undefined);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (key.trim()) void run('save');
  }

  return (
    <dialog ref={dialog} className="remove-dialog provider-dialog" aria-labelledby="provider-title"
      onCancel={(event) => { event.preventDefault(); if (!modifyingKey) onClose(); }}>
      <div className="heading">
        <h2 id="provider-title">Model providers</h2>
        <button className="secondary" type="button" onClick={onClose} disabled={modifyingKey} autoFocus>Done</button>
      </div>
      <div className="provider-options" role="group" aria-label="Choose a provider">
        {providers.map(({ id, name }) => (
          <button key={id} type="button" className="secondary" aria-pressed={id === provider} disabled={!!pending}
            onClick={() => { setProvider(id); setKey(''); setError(''); setNotice(''); }}>
            <strong>{name}</strong>
            <small>{settings ? sourceLabels[settings.sources[id]] : 'Checking key…'}</small>
          </button>
        ))}
      </div>
      <form onSubmit={save}>
        <label htmlFor="provider-key">{canRemove ? 'New API key' : 'API key'}</label>
        <input id="provider-key" type="password" value={key} autoComplete="new-password" spellCheck={false}
          maxLength={4096} placeholder="Paste API key" disabled={!settings || !!pending}
          onChange={(event) => { setKey(event.target.value); setNotice(''); setError(''); }} />
        <label className="provider-session">
          <input type="checkbox" checked={sessionOnly || settings?.secureStorage === false}
            disabled={!settings?.secureStorage || !!pending || !key.trim()} onChange={(event) => setSessionOnly(event.target.checked)} />
          Use this key for this session only
        </label>
        {key.trim() && sessionOnly && source === 'saved' &&
          <p className="muted">The saved key will be used again after restarting the app.</p>}
        {settings?.secureStorage === false && <p className="muted">Protected storage is unavailable on this device.</p>}
        {source === 'environment' && <p className="muted">This key is managed outside the app. Pasting a key here takes priority.</p>}
        {settings?.workerAvailable && <p className="muted">The connection test sends a short message without case data.</p>}
        {settings?.workerAvailable === false && <p className="muted">Connection testing is available in the development build.</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="provider-error">{error}</p>}
        <div className="actions provider-actions">
          {canRemove && <button className="secondary" type="button" disabled={!!pending}
            onClick={() => void run('remove')}>{pending === 'remove' ? 'Removing…' : 'Remove key'}</button>}
          <button className="secondary" type="button"
            disabled={!settings?.workerAvailable || !!pending || (!key.trim() && (!source || source === 'none'))}
            onClick={() => void run('test')}>{pending === 'test' ? 'Testing…' : 'Test connection'}</button>
          <button className="primary" disabled={!settings || !!pending || !key.trim()}>
            {pending === 'save' ? 'Saving…' : 'Save key'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
