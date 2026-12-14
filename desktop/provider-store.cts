import { safeStorage } from 'electron';
import type { DatabaseSync } from 'node:sqlite';
import type { CustomEndpoint, KeySource, Provider } from './providers.js';

export function createProviderStore(database: DatabaseSync) {
  database.exec(`CREATE TABLE IF NOT EXISTS provider_keys (
    provider TEXT PRIMARY KEY NOT NULL,
    encrypted BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS disabled_provider_keys (provider TEXT PRIMARY KEY NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS custom_endpoint (
    id INTEGER PRIMARY KEY CHECK (id = 1), url TEXT NOT NULL, model TEXT NOT NULL
  ) STRICT`);
  const readEndpoint = database.prepare('SELECT url, model FROM custom_endpoint WHERE id = 1');
  const writeEndpoint = database.prepare(`INSERT INTO custom_endpoint VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET url = excluded.url, model = excluded.model`);
  const find = database.prepare('SELECT encrypted FROM provider_keys WHERE provider = ?');
  const save = database.prepare(`INSERT INTO provider_keys (provider, encrypted) VALUES (?, ?)
    ON CONFLICT(provider) DO UPDATE SET encrypted = excluded.encrypted`);
  const remove = database.prepare('DELETE FROM provider_keys WHERE provider = ?');
  const disabled = database.prepare('SELECT provider FROM disabled_provider_keys WHERE provider = ?');
  const disable = database.prepare('INSERT OR IGNORE INTO disabled_provider_keys VALUES (?)');
  const enable = database.prepare('DELETE FROM disabled_provider_keys WHERE provider = ?');

  async function secureStorage() {
    // Linux can report a usable encryptor even with a plaintext fallback.
    if (process.platform === 'linux' &&
        (safeStorage.getSelectedStorageBackend() === 'basic_text' || !safeStorage.isEncryptionAvailable())) return false;
    return safeStorage.isAsyncEncryptionAvailable().catch(() => false);
  }

  return {
    secureStorage,
    disabled(provider: Provider) { return Boolean(disabled.get(provider)); },
    custom() { return readEndpoint.get() as CustomEndpoint | undefined; },
    source(provider: Provider): KeySource {
      return find.get(provider) ? 'saved' : 'none';
    },
    async key(provider: Provider) {
      const row = find.get(provider);
      if (!row) return undefined;
      try {
        const { result } = await safeStorage.decryptStringAsync(Buffer.from(row.encrypted as Uint8Array));
        if (!result) throw new Error();
        return result;
      } catch {
        throw new Error('Could not unlock the saved key. Replace it in Settings → Model providers.');
      }
    },
    async save(provider: Provider, key: string, custom?: CustomEndpoint) {
      let encrypted: Buffer | undefined;
      if (key) {
        if (!await secureStorage()) throw new Error('Protected storage is unavailable.');
        try {
          encrypted = await safeStorage.encryptStringAsync(key);
        } catch {
          throw new Error('Could not protect this key. Try again.');
        }
      }
      const changedEndpoint = custom && readEndpoint.get()?.url !== custom.url;
      database.exec('BEGIN IMMEDIATE');
      try {
        // Never carry a key over to a different endpoint URL.
        if (changedEndpoint) remove.run(provider);
        if (custom) writeEndpoint.run(custom.url, custom.model);
        if (encrypted) {
          save.run(provider, encrypted);
          enable.run(provider);
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    remove(provider: Provider, custom?: CustomEndpoint) {
      database.exec('BEGIN IMMEDIATE');
      try {
        // An explicit removal must also stop the development fallback for this profile.
        if (provider !== 'custom') disable.run(provider);
        remove.run(provider);
        if (custom) writeEndpoint.run(custom.url, custom.model);
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
