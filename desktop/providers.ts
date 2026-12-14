export const providers = [
  { id: 'gemini', name: 'Gemini' },
  { id: 'openai', name: 'OpenAI' },
] as const;

export type Provider = (typeof providers)[number]['id'];
export type KeySource = 'saved' | 'session' | 'environment' | 'none';

export interface ProviderSettings {
  sources: Record<Provider, KeySource>;
  secureStorage: boolean;
  workerAvailable: boolean;
}

export interface ProvidersApi {
  status(): Promise<ProviderSettings>;
  save(provider: Provider, key: string, sessionOnly: boolean): Promise<void>;
  remove(provider: Provider): Promise<void>;
  test(provider: Provider, key?: string): Promise<{ model: string }>;
}
