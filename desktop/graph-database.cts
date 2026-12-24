import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { safeStorage } from 'electron';
import type { DatabaseSync } from 'node:sqlite';
import type { GraphConnection, GraphDatabaseChoice, GraphDatabaseStatus } from './graph.js';

const execute = promisify(execFile);
const image = 'neo4j:5-community';

function readExisting(choice: unknown): GraphDatabaseChoice {
  if (!choice || typeof choice !== 'object') throw new Error('Choose a graph database.');
  const value = choice as Partial<GraphDatabaseChoice>;
  if (value.mode === 'managed') return { mode: 'managed' };
  if (value.mode !== 'existing' || typeof value.uri !== 'string' || !URL.canParse(value.uri)) throw new Error('Enter a local Neo4j URI.');
  const endpoint = new URL(value.uri);
  if (!['bolt:', 'neo4j:', 'bolt+s:', 'neo4j+s:', 'bolt+ssc:', 'neo4j+ssc:'].includes(endpoint.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      (endpoint.pathname && endpoint.pathname !== '/')) throw new Error('Enter a local Neo4j Bolt URI.');
  if (typeof value.database !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,62}$/.test(value.database) ||
      typeof value.username !== 'string' || !value.username.trim() || value.username.length > 128 ||
      typeof value.password !== 'string' || !value.password || value.password.length > 4096) throw new Error('Enter the Neo4j database name, username and password.');
  return { mode: 'existing', uri: endpoint.href.replace(/\/$/, ''), database: value.database, username: value.username.trim(), password: value.password };
}

interface StoredConnection { mode: 'managed' | 'existing'; uri: string; databaseName: string; username: string; encrypted: Uint8Array }

export function createGraphDatabase(database: DatabaseSync, dataDirectory: string, secureStorage: () => Promise<boolean>,
  test: (connection: GraphConnection) => Promise<{ version: string }>, changed: (status: GraphDatabaseStatus) => void,
  engineChecked?: (success: boolean) => void) {
  database.exec(`CREATE TABLE IF NOT EXISTS graph_database_settings (
    id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, uri TEXT NOT NULL, databaseName TEXT NOT NULL,
    username TEXT NOT NULL, encrypted BLOB NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS managed_graph_credentials (id INTEGER PRIMARY KEY CHECK(id=1), encrypted BLOB NOT NULL) STRICT;`);
  const query = database.prepare('SELECT mode,uri,databaseName,username,encrypted FROM graph_database_settings WHERE id=1');
  const save = database.prepare(`INSERT INTO graph_database_settings VALUES (1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    mode=excluded.mode,uri=excluded.uri,databaseName=excluded.databaseName,username=excluded.username,encrypted=excluded.encrypted`);
  const getManaged = database.prepare('SELECT encrypted FROM managed_graph_credentials WHERE id=1');
  const saveManaged = database.prepare('INSERT OR IGNORE INTO managed_graph_credentials VALUES (1,?)');
  const hasIndexes = database.prepare('SELECT 1 FROM evidence_search_chunks WHERE indexed=1 UNION SELECT 1 FROM graph_publications WHERE revision>0 OR pendingJson IS NOT NULL LIMIT 1');
  const suffix = createHash('sha256').update(dataDirectory.toLowerCase()).digest('hex').slice(0, 16);
  const name = `opendetective-neo4j-${suffix}`;
  const ownerLabel = 'open.detective.workspace';
  const stored = () => query.get() as unknown as StoredConnection | undefined;
  let status: GraphDatabaseStatus = { state: 'unconfigured' };
  let running: Promise<GraphDatabaseStatus> | undefined;
  let current: GraphConnection | undefined;
  let stopping = false;

  function update(next: GraphDatabaseStatus) { status = next; changed(status); }
  function publicDetails(record?: StoredConnection) {
    return record ? { mode: record.mode, uri: record.uri, database: record.databaseName, username: record.username } : {};
  }
  async function encrypt(password: string) {
    if (!await secureStorage()) throw new Error('Protected credential storage is unavailable.');
    return safeStorage.encryptStringAsync(password);
  }
  async function decrypt(encrypted: Uint8Array) {
    try { return (await safeStorage.decryptStringAsync(Buffer.from(encrypted))).result; }
    catch { throw new Error('Could not unlock the database password. Reconfigure the graph connection.'); }
  }
  async function docker(args: string[], timeout = 20_000, environment: NodeJS.ProcessEnv = process.env) {
    const result = await execute('docker', args, { timeout, windowsHide: true, env: environment, maxBuffer: 2 * 1024 * 1024 });
    return result.stdout.trim();
  }
  async function ensureEngine() {
    try { await docker(['--version']); } catch { throw new Error('Install Docker Desktop or Docker Engine, then retry setup.'); }
    try { await docker(['info', '--format', '{{.ServerVersion}}']); return; } catch { /* Try the Desktop startup API. */ }
    update({ ...status, state: 'starting', message: 'Starting Docker…' });
    try { await docker(['desktop', 'start'], 120_000); await docker(['info', '--format', '{{.ServerVersion}}']); }
    catch { throw new Error('Docker is installed but its engine is unavailable. Start Docker and retry.'); }
  }
  async function managedConnection(password: string) {
    try {
      await ensureEngine();
      engineChecked?.(true);
    } catch (error) {
      engineChecked?.(false);
      throw error;
    }
    if (stopping) throw new Error('OpenDetective is closing.');
    const found = await docker(['container', 'ls', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}']);
    if (found === name) {
      const owner = await docker(['container', 'inspect', '--format', `{{index .Config.Labels "${ownerLabel}"}}`, name]);
      if (owner !== suffix) throw new Error('A different Docker container uses the application database name.');
      if (!stopping && await docker(['container', 'inspect', '--format', '{{.State.Running}}', name]) !== 'true') await docker(['container', 'start', name], 60_000);
    } else {
      const volume = `${name}-data`;
      const volumes = await docker(['volume', 'ls', '--filter', `name=^${volume}$`, '--format', '{{.Name}}']);
      if (volumes === volume) {
        const owner = await docker(['volume', 'inspect', '--format', `{{index .Labels "${ownerLabel}"}}`, volume]);
        if (owner !== suffix) throw new Error('A different Docker volume uses the application database name.');
      } else await docker(['volume', 'create', '--label', `${ownerLabel}=${suffix}`, volume]);
      if (stopping) throw new Error('OpenDetective is closing.');
      update({ ...status, state: 'starting', message: 'Downloading and starting Neo4j…' });
      await docker(['run', '-d', '--name', name, '--label', `${ownerLabel}=${suffix}`, '--volume', `${volume}:/data`,
        '--publish', '127.0.0.1::7687', '--env', 'NEO4J_AUTH', '--env', 'NEO4J_dbms_usage__report_enabled=false', image],
      600_000, { ...process.env, NEO4J_AUTH: `neo4j/${password}` });
    }
    const mapping = await docker(['container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', name]);
    const ports = JSON.parse(mapping)['7687/tcp'] as { HostIp: string; HostPort: string }[] | undefined;
    const port = ports?.find(item => item.HostIp === '127.0.0.1')?.HostPort;
    if (!port || !/^\d+$/.test(port)) throw new Error('The managed database could not obtain a local port.');
    return { uri: `bolt://127.0.0.1:${port}`, database: 'neo4j', username: 'neo4j', password };
  }
  async function ready(connection: GraphConnection, mode: 'managed' | 'existing', manualTest = false) {
    update({ state: 'starting', mode, uri: connection.uri, database: connection.database, username: connection.username, message: 'Checking Neo4j…' });
    const attempts = mode === 'managed' && !manualTest ? 15 : 1;
    for (let attempt = 0; attempt < attempts && !stopping; attempt++) {
      try {
        const result = await test(connection);
        current = connection;
        update({ ...status, state: 'ready', message: manualTest ? 'Connection test successful.' : undefined, version: result.version });
        return;
      } catch (error) {
        if (stopping || attempt + 1 === attempts) throw new Error('Neo4j is unavailable or does not support vector indexes. Check the connection and retry.');
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
  }
  async function setup(choice?: GraphDatabaseChoice) {
    const previous = stored();
    const mode = choice?.mode ?? previous?.mode;
    if (!mode) { update({ state: 'unconfigured' }); return status; }
    if (choice && previous && hasIndexes.get() && (mode !== previous.mode ||
        (choice.mode === 'existing' && (choice.uri !== previous.uri || choice.database !== previous.databaseName)))) {
      throw new Error('Existing cases have indexes on this database. Changing the database would disconnect those indexes.');
    }
    current = undefined;
    update({ ...publicDetails(previous), mode, state: 'starting', message: 'Setting up graph database…' });
    try {
      if (mode === 'managed') {
        let credential = getManaged.get()?.encrypted as Uint8Array | undefined;
        if (!credential) {
          credential = await encrypt(randomBytes(24).toString('hex'));
          saveManaged.run(credential);
        }
        // Save the connection choice before starting Docker so a failed first setup can be retried.
        save.run(mode, previous?.mode === mode ? previous.uri : '', 'neo4j', 'neo4j', credential);
        const connection = await managedConnection(await decrypt(credential));
        save.run(mode, connection.uri, connection.database, connection.username, credential);
        await ready(connection, mode);
      } else {
        const connection = choice?.mode === 'existing' ? choice : previous && { uri: previous.uri, database: previous.databaseName,
          username: previous.username, password: await decrypt(previous.encrypted) };
        if (!connection) throw new Error('Enter the existing database connection details.');
        const credential = choice ? await encrypt(connection.password) : previous!.encrypted;
        save.run(mode, connection.uri, connection.database, connection.username, credential);
        await ready(connection, mode);
      }
    } catch (error) {
      current = undefined;
      update({ ...status, state: 'failed', message: error instanceof Error && !('code' in error) ? error.message : 'Could not start the graph database. Check Docker or the database connection and retry.' });
    }
    return status;
  }
  function start(choice?: GraphDatabaseChoice) {
    if (stopping) throw new Error('OpenDetective is closing.');
    if (running) return running;
    running = setup(choice).finally(() => { running = undefined; });
    return running;
  }
  async function check() {
    const saved = stored();
    if (!saved?.uri) throw new Error('Set up a graph database first.');
    try {
      const connection = current ?? { uri: saved.uri, database: saved.databaseName, username: saved.username, password: await decrypt(saved.encrypted) };
      await ready(connection, saved.mode, true);
    } catch (error) {
      current = undefined;
      update({ ...publicDetails(saved), state: 'failed', message: error instanceof Error ? error.message : 'Could not test the database connection.' });
    }
    return status;
  }
  return {
    status: () => status,
    configure: (value: unknown) => { if (running) throw new Error('Wait for the current database setup to finish.'); return start(readExisting(value)); },
    testConnection() {
      if (stopping) throw new Error('OpenDetective is closing.');
      if (running) return running;
      running = check().finally(() => { running = undefined; });
      return running;
    },
    retry: () => start(),
    async stop() {
      stopping = true;
      await running?.catch(() => undefined);
      current = undefined;
      // Only inspect an application-owned container if managed setup was attempted.
      if (!getManaged.get()) return;
      const found = await docker(['container', 'ls', '-a', '--filter', `name=^/${name}$`, '--format', '{{.Names}}']);
      if (found !== name) return;
      const [id, owner, active] = (await docker(['container', 'inspect', '--format', `{{.Id}}|{{index .Config.Labels "${ownerLabel}"}}|{{.State.Running}}`, name])).split('|');
      if (owner === suffix && active === 'true') await docker(['container', 'stop', id], 60_000);
    },
    unavailable(message: string) {
      if (!running) { current = undefined; update({ ...status, state: 'failed', message }); }
    },
    async connection() {
      if (stopping) return undefined;
      if (running) await running;
      if (stopping) return undefined;
      if (current) return current;
      const saved = stored();
      if (!saved || !saved.uri) return undefined;
      return { uri: saved.uri, database: saved.databaseName, username: saved.username, password: await decrypt(saved.encrypted) };
    },
  };
}
