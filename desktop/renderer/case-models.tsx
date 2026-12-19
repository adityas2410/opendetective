import { useEffect, useState } from 'react';
import { caseProviders, type CaseModel, type CaseModelCatalog, type CaseModelConfiguration, type CaseProvider } from '../cases';
import { providers, type Provider, type ProviderSettings } from '../providers';

const catalogs = new Map<CaseProvider, CaseModelCatalog>();

function messageFor(failure: unknown, fallback: string) {
  return failure instanceof Error
    ? failure.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : fallback;
}

function knownCapabilities(model?: CaseModel) {
  if (!model) return '';
  const features = [
    { label: 'Images', value: model.imageInput },
    { label: 'Tool calling', value: model.toolCalling },
    { label: 'Structured output', value: model.structuredOutput },
  ];
  return features.filter(({ value }) => typeof value === 'boolean')
    .map(({ label, value }) => `${label}: ${value ? 'Supported' : 'Unavailable'}`).join(' · ');
}

export function CaseModelFields({ initial, disabled, providerRevision, onOpenProviders, onSelection }: {
  initial?: CaseModelConfiguration;
  disabled: boolean;
  providerRevision: number;
  onOpenProviders: (provider: Provider) => void;
  onSelection: (configuration: CaseModelConfiguration | undefined) => void;
}) {
  const [provider, setProvider] = useState<CaseProvider | ''>(initial?.provider ?? '');
  const [investigationModel, setInvestigationModel] = useState(initial?.investigationModel ?? '');
  const [embeddingModel, setEmbeddingModel] = useState(initial?.embeddingModel ?? '');
  const [catalog, setCatalog] = useState<CaseModelCatalog>();
  const [settings, setSettings] = useState<ProviderSettings>();
  const [loading, setLoading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [connectionError, setConnectionError] = useState('');
  const [catalogError, setCatalogError] = useState('');

  useEffect(() => {
    let active = true;
    setConnectionError('');
    void window.modelProviders.status().then((result) => {
      if (active) setSettings(result);
    }, (failure) => {
      if (active) setConnectionError(messageFor(failure, 'Could not check model providers.'));
    });
    return () => { active = false; };
  }, [providerRevision, refresh]);

  useEffect(() => {
    if (!provider) return;
    let active = true;
    setCatalog(catalogs.get(provider));
    setCatalogError('');
    setLoading(true);
    void window.cases.models(provider).then((result) => {
      if (!active) return;
      catalogs.set(provider, result);
      setCatalog(result);
    }, (failure) => {
      if (active) setCatalogError(messageFor(failure, 'Could not load case models.'));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [provider, providerRevision, refresh]);

  const investigation = catalog?.investigation.find(({ id }) => id === investigationModel);
  const capabilities = knownCapabilities(investigation);
  const embeddingAvailable = catalog?.embedding.some(({ id }) => id === embeddingModel);
  const connected = provider === 'ollama' || Boolean(provider && settings && settings.sources[provider] !== 'none');
  useEffect(() => {
    onSelection(provider && connected && investigation && (initial || embeddingAvailable) && !loading
      ? { provider, investigationModel, embeddingModel } : undefined);
  }, [provider, connected, investigation, investigationModel, embeddingModel, embeddingAvailable, loading, initial, onSelection]);

  function selectProvider(value: CaseProvider | '') {
    setProvider(value);
    setInvestigationModel('');
    setEmbeddingModel('');
    setCatalog(undefined);
    setCatalogError('');
    onSelection(undefined);
  }

  function selectInvestigation(value: string) {
    setInvestigationModel(value);
    onSelection(undefined);
  }

  function selectEmbedding(value: string) {
    setEmbeddingModel(value);
    onSelection(undefined);
  }

  const name = providers.find(({ id }) => id === provider)?.name;
  return (
    <fieldset className="case-model-fields" disabled={disabled}>
      <legend>Model configuration</legend>
      <p className="muted">Choose a provider offering both model types. The provider and embedding model are fixed for the lifetime of the case.</p>
      <label htmlFor="case-provider">Provider</label>
      {initial ? <input id="case-provider" value={name ?? initial.provider} readOnly /> : (
        <select id="case-provider" value={provider} required onChange={(event) => selectProvider(event.target.value as CaseProvider | '')}>
          <option value="">Choose a provider</option>
          {providers.filter(({ id }) => caseProviders.some((candidate) => candidate === id)).map(({ id, name: providerName }) => {
            const available = id === 'ollama' || Boolean(settings && settings.sources[id] !== 'none');
            return <option key={id} value={id} disabled={!available}>
              {providerName}{!available ? ' (connect in Settings)' : ''}
            </option>;
          })}
        </select>
      )}
      <div className="case-model-actions">
        <button type="button" className="secondary" onClick={() => onOpenProviders(provider || 'openai')}>Model providers</button>
        <button type="button" className="secondary" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>Refresh models</button>
      </div>
      {connectionError && <p role="alert">{connectionError}</p>}
      <label htmlFor="case-investigation-model">Investigation model</label>
      <select id="case-investigation-model" value={investigationModel} required disabled={!provider || !catalog?.investigation.length}
        onChange={(event) => selectInvestigation(event.target.value)}>
        <option value="">Choose an investigation model</option>
        {investigationModel && !investigation && <option value={investigationModel}>{investigationModel} (saved)</option>}
        {catalog?.investigation.map((model) => <ModelOption key={model.id} model={model} />)}
      </select>
      {capabilities && <p className="muted case-model-capabilities">{capabilities}</p>}
      <label htmlFor="case-embedding-model">Embedding model</label>
      {initial ? <input id="case-embedding-model" value={initial.embeddingModel} readOnly /> : (
        <select id="case-embedding-model" value={embeddingModel} required disabled={!provider || !catalog?.embedding.length}
          onChange={(event) => selectEmbedding(event.target.value)}>
          <option value="">Choose an embedding model</option>
          {embeddingModel && !embeddingAvailable && <option value={embeddingModel}>{embeddingModel} (unavailable)</option>}
          {catalog?.embedding.map((model) => <ModelOption key={model.id} model={model} />)}
        </select>
      )}
      {loading && <p role="status" className="muted">Loading models…</p>}
      {catalogError && <p role="alert">{catalogError}</p>}
      {provider && !loading && catalog && (!catalog.investigation.length || !catalog.embedding.length) &&
        <p role="status" className="muted">This provider has no available {catalog.investigation.length ? 'embedding' : 'investigation'} models.</p>}
      {initial && catalog && !embeddingAvailable && <p role="alert">The fixed embedding model is currently unavailable.</p>}
    </fieldset>
  );
}

function ModelOption({ model }: { model: CaseModel }) {
  return <option value={model.id}>{model.name === model.id ? model.id : `${model.name} (${model.id})`}</option>;
}
