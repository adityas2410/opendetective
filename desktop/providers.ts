export const providers = [
  { id: 'gemini', name: 'Gemini' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'anthropic', name: 'Anthropic' },
  { id: 'xai', name: 'xAI (Grok)' },
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'ollama', name: 'Ollama' },
  { id: 'custom', name: 'Custom endpoint' },
] as const;

export type Provider = (typeof providers)[number]['id'];
export type KeySource = 'saved' | 'session' | 'environment' | 'none';
export interface CustomEndpoint { url: string; model: string }

export interface ProviderSettings {
  sources: Record<Provider, KeySource>;
  secureStorage: boolean;
  workerAvailable: boolean;
  custom?: CustomEndpoint;
}

export interface ProvidersApi {
  status(): Promise<ProviderSettings>;
  save(provider: Provider, key: string, sessionOnly: boolean, custom?: CustomEndpoint): Promise<void>;
  remove(provider: Provider): Promise<void>;
  test(provider: Provider, key?: string, custom?: CustomEndpoint): Promise<{ model: string }>;
}
