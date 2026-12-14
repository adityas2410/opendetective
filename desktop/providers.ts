export const providers = [
  { id: 'gemini', name: 'Gemini' },
  { id: 'openai', name: 'OpenAI' },
  { id: 'anthropic', name: 'Claude' },
  { id: 'xai', name: 'Grok' },
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'ollama', name: 'Ollama' },
  { id: 'custom', name: 'Custom endpoint' },
] as const;

export type Provider = (typeof providers)[number]['id'];
export type KeySource = 'saved' | 'environment' | 'none';
export interface CustomEndpoint { url: string; model: string }

export interface ProviderSettings {
  sources: Record<Provider, KeySource>;
  secureStorage: boolean;
  workerAvailable: boolean;
  custom?: CustomEndpoint;
}

export interface ProvidersApi {
  status(): Promise<ProviderSettings>;
  reveal(provider: Provider): Promise<string>;
  save(provider: Provider, key: string, custom?: CustomEndpoint): Promise<void>;
  remove(provider: Provider, custom?: CustomEndpoint): Promise<void>;
  test(provider: Provider, key?: string, custom?: CustomEndpoint): Promise<{ model: string }>;
}
