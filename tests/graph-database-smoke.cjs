const { app } = require('electron');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createGraphDatabase } = require('../dist/main/graph-database.cjs');
const { startPythonWorker } = require('../dist/main/python-worker.cjs');

const profile = mkdtempSync(join(tmpdir(),'opendetective-graph-setup-'));
app.setPath('userData',profile);
app.on('window-all-closed',()=>{});
const docker = promisify(execFile);
const suffix = createHash('sha256').update(profile.toLowerCase()).digest('hex').slice(0,16);
const container = `opendetective-neo4j-${suffix}`;
const volume = `${container}-data`;

app.whenReady().then(async()=>{
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE evidence_search_chunks(indexed INTEGER); CREATE TABLE graph_publications(caseId TEXT,revision INTEGER,pendingJson TEXT);');
  const worker = startPythonWorker(resolve(__dirname,'..'),profile);
  const events = [];
  const service = createGraphDatabase(db,profile,async()=>true,
    config=>worker('graph:test',{graphDatabase:config}), status=>events.push(status));
  try {
    assert.equal(service.status().state,'unconfigured');
    const ready = await service.configure({mode:'managed'});
    assert.equal(ready.state,'ready',JSON.stringify(ready));
    assert.match(ready.uri,/^bolt:\/\/127\.0\.0\.1:\d+$/);
    assert(events.some(event=>event.state==='starting'));
    const first = await service.connection();
    assert.equal(first.uri,ready.uri);
    assert.notEqual(first.password,'change-me');
    const saved = db.prepare('SELECT encrypted FROM graph_database_settings').get().encrypted;
    assert(!Buffer.from(saved).includes(Buffer.from(first.password)));
    const tested = await service.testConnection();
    assert.equal(tested.state,'ready');
    assert.equal(tested.uri,ready.uri);
    assert.equal(tested.message,'Connection test successful.');
    assert.deepEqual(await service.connection(),first);
    assert.deepEqual(db.prepare('SELECT encrypted FROM graph_database_settings').get().encrypted,saved);
    const containerId = (await docker('docker',['container','inspect','--format','{{.Id}}',container],{windowsHide:true})).stdout.trim();
    await service.stop();
    assert.equal((await docker('docker',['container','inspect','--format','{{.State.Running}}',container],{windowsHide:true})).stdout.trim(),'false');
    assert.equal((await docker('docker',['volume','inspect','--format','{{.Name}}',volume],{windowsHide:true})).stdout.trim(),volume);
    const reopened = createGraphDatabase(db,profile,async()=>true,
      config=>worker('graph:test',{graphDatabase:config}), status=>events.push(status));
    const restarted = await reopened.retry();
    assert.equal(restarted.state,'ready');
    assert.equal((await docker('docker',['container','inspect','--format','{{.Id}}',container],{windowsHide:true})).stdout.trim(),containerId);
    assert.equal((await reopened.connection()).password,first.password);
    await reopened.stop();
    assert.equal((await docker('docker',['container','inspect','--format','{{.State.Running}}',container],{windowsHide:true})).stdout.trim(),'false');
    console.log('PASS: automatic local Neo4j setup, private local port, protected credentials, shutdown and restart');
  } finally {
    worker.stop(); await worker.closed;
    db.close();
    // Clean up only the disposable test profile's labelled container and volume.
    for (const [kind,name] of [['container',container],['volume',volume]]) {
      try {
        const result = await docker('docker',[kind,'inspect','--format',kind==='container'?'{{index .Config.Labels "open.detective.workspace"}}':'{{index .Labels "open.detective.workspace"}}',name],{windowsHide:true});
        if (result.stdout.trim()===suffix) await docker('docker',[kind,'rm','-f',name],{windowsHide:true});
      } catch { /* A resource that was never created requires no cleanup. */ }
    }
  }
  app.exit(0);
}).catch(error=>{console.error(error); app.exit(1);});
