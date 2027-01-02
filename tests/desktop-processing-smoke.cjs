const assert = require('node:assert/strict');
const { app, BrowserWindow, dialog } = require('electron');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const root = resolve(__dirname, '..');
const profile = mkdtempSync(join(tmpdir(), 'opendetective-processing-'));
app.setPath('userData', profile);
app.setAppPath(root);
app.commandLine.appendSwitch('disable-gpu');
const files = ['sample.txt', 'totals.csv', 'sample.png', 'sample.pdf'].map(name => join(profile, name));
writeFileSync(files[0], 'Synthetic inventory count: 17.\n');
writeFileSync(files[1], 'Item,Count\nA,5\nB,12\n');
writeFileSync(files[2], Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=', 'base64'));
// A two-page, blank letter-size PDF generated with pypdf.
writeFileSync(files[3], Buffer.from('JVBERi0xLjMKJeLjz9MKMSAwIG9iago8PAovUHJvZHVjZXIgKHB5cGRmKQo+PgplbmRvYmoKMiAwIG9iago8PAovVHlwZSAvUGFnZXMKL0NvdW50IDIKL0tpZHMgWyA0IDAgUiA1IDAgUiBdCj4+CmVuZG9iagozIDAgb2JqCjw8Ci9UeXBlIC9DYXRhbG9nCi9QYWdlcyAyIDAgUgo+PgplbmRvYmoKNCAwIG9iago8PAovVHlwZSAvUGFnZQovUmVzb3VyY2VzIDw8Cj4+Ci9NZWRpYUJveCBbIDAuMCAwLjAgNjEyIDc5MiBdCi9QYXJlbnQgMiAwIFIKPj4KZW5kb2JqCjUgMCBvYmoKPDwKL1R5cGUgL1BhZ2UKL1Jlc291cmNlcyA8PAo+PgovTWVkaWFCb3ggWyAwLjAgMC4wIDYxMiA3OTIgXQovUGFyZW50IDIgMCBSCj4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDA1NCAwMDAwMCBuIAowMDAwMDAwMTE5IDAwMDAwIG4gCjAwMDAwMDAxNjggMDAwMDAgbiAKMDAwMDAwMDI2MiAwMDAwMCBuIAp0cmFpbGVyCjw8Ci9TaXplIDYKL1Jvb3QgMyAwIFIKL0luZm8gMSAwIFIKPj4Kc3RhcnR4cmVmCjM1NgolJUVPRgo=', 'base64'));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: files });
let workerIndex = 0;
let failed = false;
let failedOnce = false;
const calls = [];
const snapshots = new Map();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const mock = require('../dist/main/python-worker.cjs');
mock.startPythonWorker = () => {
  const worker = ++workerIndex;
  let close;
  const closed = new Promise(resolve => { close = resolve; });
  const request = async (method, params = {}, _timeout, onProgress = () => {}) => {
    calls.push({ worker, method, params });
    if (method === 'providers:environment') return ['gemini', 'openai'];
    if (method === 'cases:models') {
      if (params.provider === 'openai') return { investigation: [
        { id: 'gpt-5.6-luna', name: 'gpt-5.6-luna' },
        { id: 'unknown-model', name: 'unknown-model' },
      ], embedding: [{ id: 'text-embedding-3-small', name: 'text-embedding-3-small' }] };
      return { investigation: [{id: 'test-flash-lite', name: 'Small test model'}], embedding: [{id: 'test-embedding', name: 'Test embedding'}] };
    }
    if (method === 'chat:load') return { provider: 'gemini', model: 'test-flash-lite', messages: [] };
    if (method === 'chat:models') return [{ id: 'test-flash-lite', name: 'Small test model' }];
    if (method === 'chat:send') {
      if (params.message === 'Check the total') {
        assert(params.caseContext.title);
        assert(params.caseContext.description);
        assert.equal(params.retrieval.provider, 'gemini');
        assert.deepEqual(params.sharingGrant, { chat: true, embedding: true });
      }
      if (params.message === 'Check a calculation' && !failedOnce) {
        failedOnce = true;
        await wait(450);
        throw new Error('Synthetic calculation failed');
      }
      const savedGraph = JSON.parse(readFileSync(join(profile, 'evidence', params.caseId, 'graph.json')));
      const common = { caseId: params.caseId, revision: savedGraph.revision, context: 'sample.txt',
        findingId: savedGraph.nodes[0].findings[0].id };
      const entity = { ...common, kind: 'entity', id: 'inventory-node', label: 'Inventory' };
      const stockroom = { ...entity, id: 'stockroom', label: 'Stockroom' };
      const relationship = { ...common, kind: 'relationship', source: entity.id, target: stockroom.id,
        id: 'stored-in', label: 'Stored in', from: 'Inventory', to: 'Stockroom' };
      const graphCard = { state: 'applied', turn: params.turnId, items: [entity, stockroom,
        { ...common, kind: 'relationship', source: entity.id, target: stockroom.id, id: 'stored-in', label: 'Stored in' }] };
      if (params.message === 'Check a calculation') {
        return { messages: [{ role: 'human', text: params.message }, { role: 'ai', text: 'Synthetic reply', graphCard,
          activity: { attempted: true, searches: [], files: [], calculations: [] } }] };
      }
      return { provider: 'gemini', model: 'test-flash-lite', messages: [{role: 'human', text: params.message}, {role: 'ai',
        text: 'Synthetic reply\n\n[Inventory](#G1) [stored in](#G2) [Inventory](#G1) [Inventory](#G3) [Foreign](#G4) [Wrong](#G1)',
        graphCard, graphLinks: { G1: entity, G2: relationship,
          G3: { ...entity, id: 'deleted-item', context: 'lease.pdf' }, G4: { ...entity, label: 'Foreign', caseId: 'other-case' } },
        activity: { attempted: true, files: [{ id: params.catalog[1].id, name: 'Report.pdf', start: 2, end: 2, location: 'page 2' }],
          searches: [{ graph: 'matched', saved: true, partial: false, sources: [2, 3, 2].map(row => ({
            id: params.catalog[0].id, name: 'Very_long_shipment_export_with_many_rows_for_wrapping.csv',
            start: row, end: row, location: 'row ' + row,
          })) },
            { graph: 'matched', saved: false, partial: false, sources: [
              { id: params.catalog[0].id, name: 'Very_long_shipment_export_with_many_rows_for_wrapping.csv', start: 2, end: 2, location: 'row 2' },
              { id: params.catalog[1].id, name: 'Report.pdf', start: 2, end: 2, location: 'page 2' },
            ] },
            { graph: 'empty', saved: false, partial: false, sources: [] }], calculations: [] }}] };
    }
    if (method === 'csv:page') return { page: params.page, total: 201, header: ['Item', 'Count'], rows: Array.from({ length: params.page === 2 ? 1 : 100 }, (_, i) => [`Row ${params.page * 100 + i + 2}`, '1']) };
    if (method === 'graph:test') return { version: '5.26' };
    if (method === 'processing:run' || method === 'graph:cleanup') {
      const db = new DatabaseSync(join(profile, 'opendetective.sqlite'));
      try {
        if (method === 'processing:run') {
          const job = db.prepare('SELECT j.*,e.name,e.format FROM evidence_processing_jobs j JOIN evidence e USING(id) WHERE j.id=?').get(params.evidenceId);
          if (!job.prepared) {
            await wait(250);
            const kind = job.format === 'csv' ? 'csv' : ['png', 'pdf'].includes(job.format) ? 'media' : 'text';
            const text = kind === 'csv' ? JSON.stringify({ dataRecords: 2, columns: [{ name: 'Item', missing: 0 }, { name: 'Count', missing: 0 }], irregularRecords: 0, extraColumns: [] }) : kind === 'media' ? '' : 'Synthetic evidence excerpt';
            db.prepare('INSERT INTO evidence_chunks(id,evidenceId,chunkIndex,kind,text,start,end) VALUES (?,?,0,?,?,1,1)').run(`${job.id}:0`, job.id, kind, text);
            db.prepare('UPDATE evidence_processing_jobs SET prepared=1,total=1 WHERE id=?').run(job.id);
          }
          if (!job.approved) {
            db.prepare("UPDATE evidence_processing_jobs SET status='awaiting approval' WHERE id=?").run(job.id);
            onProgress({ stage: 'awaiting approval' });
            return { status: 'awaiting approval' };
          }
          if (!job.completed) {
            calls.push({ worker, method: 'analysis', params });
            db.prepare("UPDATE evidence_processing_jobs SET phase='analyzing' WHERE id=?").run(job.id);
            onProgress({ stage: 'analyzing' }); await wait(350);
            const finding = { kind: 'entity', subject: 'Inventory', text: 'Inventory count verified', citations: [{ id: job.id, name: job.name, location: job.format === 'csv' ? 'row 1' : 'line 1', start: 1, end: 1 }] };
            db.prepare('INSERT INTO evidence_findings VALUES (?, ?, 0, ?, ?, ?)').run(`${job.id}:0:0`, `${job.id}:0`, JSON.stringify(finding), job.provider, job.model);
            db.prepare("UPDATE evidence_chunks SET analyzed=1,searchText='Synthetic finding' WHERE evidenceId=?").run(job.id);
            db.prepare('UPDATE evidence_processing_jobs SET completed=1 WHERE id=?').run(job.id);
          }
          for (const phase of ['embedding','indexing','cross-referencing','generating graph','publishing graph']) {
            db.prepare('UPDATE evidence_processing_jobs SET phase=? WHERE id=?').run(phase, job.id);
            onProgress({ stage: phase }); await wait(90);
            if (phase === 'indexing' && job.format === 'csv' && !failed) { failed = true; throw new Error('Synthetic retryable failure'); }
          }
          db.prepare("UPDATE evidence_processing_jobs SET status='complete',phase='complete' WHERE id=?").run(job.id);
        } else db.prepare('DELETE FROM graph_cleanup WHERE caseId=?').run(params.caseId);
        const path = join(profile,'evidence',params.caseId,'graph.json');
        const revision = existsSync(path) ? JSON.parse(readFileSync(path)).revision + 1 : 1;
        const findings = db.prepare("SELECT f.* FROM evidence_findings f JOIN evidence_chunks c ON c.id=f.chunkId JOIN evidence_processing_jobs j ON j.id=c.evidenceId WHERE j.caseId=? AND j.status='complete'").all(params.caseId)
          .map(row => ({ ...JSON.parse(row.payload), id: row.id, provider: row.provider, model: row.model }));
        const nodes = [{ id:'inventory-node', kind:'entity', label:'Inventory', findings }];
        const relationships = [];
        for (const finding of findings) {
          const citation = finding.citations[0];
          nodes.push({ id:`evidence:${citation.id}`, kind:'evidence', label:citation.name, findings:[finding] });
          relationships.push({ id:`citation:${citation.id}`, kind:'citation', label:'Cited in', source:'inventory-node', target:`evidence:${citation.id}`, findings:[finding] });
        }
        if (findings.length) {
          nodes.push({ id:'stockroom', kind:'entity', label:'Stockroom', findings });
          relationships.push({ id:'stored-in', kind:'relationship', label:'Stored in', source:'inventory-node', target:'stockroom', findings });
        }
        writeFileSync(path, JSON.stringify({ caseId:params.caseId, schemaVersion:2, revision, nodes, relationships }));
        db.prepare('INSERT INTO graph_publications(caseId,revision) VALUES (?,?) ON CONFLICT(caseId) DO UPDATE SET revision=excluded.revision').run(params.caseId, revision);
        onProgress({ stage:'complete', graphUpdated:{caseId:params.caseId,revision,nodes:nodes.length,relationships:relationships.length} });
        return {status:'complete'};
      } finally { db.close(); }
    }
    if (method === 'graph:checkpoints') {
      const path = join(profile, 'evidence', params.caseId, 'graph.json');
      const graph = existsSync(path) && JSON.parse(readFileSync(path));
      if (params.action === 'save') {
        assert.equal(params.revision, graph.revision);
        const id = randomUUID();
        snapshots.set(id, { id, name: params.name || 'Test checkpoint', created: new Date().toISOString(),
          baseRevision: graph.revision, restoring: null, graph });
      }
      if (params.action === 'rename') snapshots.get(params.checkpointId).name = params.name.trim();
      if (params.action === 'delete') snapshots.delete(params.checkpointId);
      return { entries: [...snapshots.values()].map(({graph, ...record}) => record),
        preview: params.action === 'preview' ? snapshots.get(params.checkpointId).graph : undefined };
    }
    if (method === 'graph:load') {
      const path = join(profile,'evidence',params.caseId,'graph.json');
      return { graph: existsSync(path) ? JSON.parse(readFileSync(path)) : {caseId:params.caseId,schemaVersion:2,revision:0,nodes:[],relationships:[]}, schema:{type:'object'} };
    }
    throw new Error(`Unexpected request ${method}`);
  };
  return Object.assign(request, { stop: close, closed });
};
require('../dist/main/main.cjs');
async function until(check, label) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(100);
  }
  throw new Error(`Timed out: ${label}`);
}
app.whenReady().then(async () => {
  const window = await until(() => BrowserWindow.getAllWindows()[0], 'window');
  const run = code => window.webContents.executeJavaScript(code).catch(error => {
    throw new Error(`Renderer script failed: ${code}`, { cause: error });
  });
  const button = name => run(`(() => { const b = [...document.querySelectorAll('button')].find(b => b.getClientRects().length && !b.disabled && b.textContent.trim() === ${JSON.stringify(name)}); if (b) b.click(); return !!b })()`);
  const body = () => run('document.body.innerText');
  await until(() => run('Boolean(window.cases && document.querySelector("#case-list-title"))').catch(() => false), 'renderer');
  await until(() => button('Settings'), 'settings dropdown');
  await until(() => run('document.querySelector("#settings-menu").matches(":popover-open")'), 'settings dropdown is open');
  assert(await button('API providers'));
  await until(() => run('Boolean(document.querySelector("dialog[open] #provider-title"))'), 'provider settings');
  const providerTheme = await run(`(() => { const style = getComputedStyle(document.querySelector('dialog[open]')); return [style.backgroundColor, style.borderColor, style.borderRadius, style.padding] })()`);
  await run(`document.querySelector('[aria-label="Close settings"]').click()`);
  assert(await button('Settings'));
  await until(() => run(`document.querySelector('#settings-menu[popover]')?.matches(':popover-open') && (() => { document.querySelector('#settings-menu [aria-label="Graph database"]').click(); return true })()`), 'graph database setup');
  await until(() => run('Boolean(document.querySelector("dialog[open] #graph-settings-title"))'), 'graph settings dialog');
  const graphTheme = await run(`(() => { const style = getComputedStyle(document.querySelector('dialog[open]')); return [style.backgroundColor, style.borderColor, style.borderRadius, style.padding] })()`);
  assert.deepEqual(graphTheme, providerTheme);
  assert.equal(await run('document.querySelector("dialog[open] button.primary").textContent'), 'Set up local database');
  await run(`window.graphDatabase.configure({mode:'existing',uri:'bolt://127.0.0.1:7687',database:'neo4j',username:'neo4j',password:'synthetic-password'})`);
  await until(async () => /Connected · Neo4j 5.26/.test(await body()), 'graph connection ready');
  await run(`document.querySelector('[aria-label="Close graph settings"]').click()`);
  assert(await button('Settings'));
  await until(() => run(`document.querySelector('#settings-menu[popover]')?.matches(':popover-open') && (() => { document.querySelector('#settings-menu [aria-label="Graph database"]').click(); return true })()`), 'connected graph database settings');
  const checksBefore = calls.filter(call => call.method === 'graph:test').length;
  await until(() => button('Test connection'), 'test configured graph connection');
  await until(async () => /Connection test successful/.test(await body()), 'graph connection test result');
  assert.equal(calls.filter(call => call.method === 'graph:test').length, checksBefore + 1);
  assert.equal(await run('document.querySelector("dialog[open] button.primary").textContent'), 'Test connection');
  await run(`document.querySelector('[aria-label="Close graph settings"]').click()`);
  await until(() => button('New Case'), 'new case form');
  const select = (id, value) => run(`(() => { const field = document.getElementById(${JSON.stringify(id)}); const option = field && [...field.options].find(o => o.value === ${JSON.stringify(value)} && !o.disabled); if (!option) return false; field.value = option.value; field.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await until(() => select('case-provider', 'openai'), 'OpenAI provider');
  await until(() => select('case-investigation-model', 'gpt-5.6-luna'), 'documented model');
  assert(!/Not reported|Tool calling:|Structured output:|Images:/.test(await body()));
  assert(await select('case-investigation-model', 'unknown-model'));
  assert(!/Not reported|Tool calling:|Structured output:|Images:/.test(await body()));
  assert(await button('Cancel'));
  const record = await run(`window.cases.create({ title: 'Processing smoke test', description: 'Synthetic inventory check', provider: 'gemini', investigationModel: 'test-flash-lite', embeddingModel: 'test-embedding' })`);
  window.reload();
  await until(() => run(`(() => { const row = document.querySelector('.case-list-row'); if (row) row.click(); return !!row })()`).catch(() => false), 'open case');
  assert(await button('Settings'));
  await until(() => run('document.querySelector("#settings-menu").matches(":popover-open")'), 'case workspace settings dropdown');
  await run(`document.querySelector('#settings-menu').hidePopover()`);
  async function checkModelConfigurationScroll() {
    assert(await run(`(() => { const control = document.querySelector('[aria-label="Case Actions"]'); if (!control) return false; control.click(); return true })()`));
    await until(() => button('Model configuration'), 'open model configuration');
    await until(() => run('Boolean(document.querySelector(".case-model-form"))'), 'model configuration form');
    const layout = await run(`(() => {
      const content = document.querySelector('.case-workspace-content');
      const panel = document.querySelector('#panel-evidence');
      content.scrollTop = content.scrollHeight;
      const padding = parseFloat(getComputedStyle(document.querySelector('.case-workspace-inner')).paddingBottom);
      return { canScroll: content.scrollHeight > content.clientHeight, bottomSpace: content.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom, padding };
    })()`);
    assert(layout.canScroll, JSON.stringify(layout));
    assert(layout.bottomSpace >= layout.padding - 2, JSON.stringify(layout));
    assert(await button('Cancel'));
  }
  window.setSize(800, 560);
  await checkModelConfigurationScroll();
  window.setSize(1080, 700);
  await until(() => button('Import Evidence'), 'import button');
  const list = () => run(`window.evidenceProcessing.list(${JSON.stringify(record.id)})`);
  await until(async () => (await list()).filter(j => j.status === 'awaiting approval').length === files.length, 'local preparation');
  assert.equal(calls.filter(x => x.method === 'analysis').length, 0);
  const viewAnalysis = name => run(`(() => { const row = [...document.querySelectorAll('.processing-row')].find(row => row.innerText.includes(${JSON.stringify(name)})); const button = row && [...row.querySelectorAll('button')].find(button => button.textContent === 'View analysis'); if (button) button.click(); return !!button })()`);
  const openStep = label => run(`(() => { const summary = [...document.querySelectorAll('.processing-chunk summary')].find(summary => summary.textContent.startsWith(${JSON.stringify(label)})); if (summary) summary.click(); return !!summary })()`);
  await until(() => viewAnalysis('totals.csv'), 'CSV analysis details');
  await until(() => openStep('Analyze CSV dataset'), 'CSV analysis step');
  await until(async () => /Dataset overview · 2 records · 2 columns/.test(await body()), 'CSV dataset preview');
  assert.match(await body(), /Analyze CSV dataset · Awaiting approval/);
  assert.match(await body(), /0\/1 step/);
  await until(() => viewAnalysis('sample.png'), 'image analysis details');
  await until(() => openStep('Review image'), 'image analysis step');
  await until(async () => /Analysis will begin after you approve sharing this evidence/.test(await body()), 'image pending explanation');
  assert.doesNotMatch(await body(), /Open original image/);
  assert(await viewAnalysis('sample.png'));
  await until(() => button('Review batch'), 'approval review');
  const scope = await run('document.querySelector("dialog[open]").innerText');
  assert.match(scope, /sample.txt/); assert.match(scope, /totals.csv/); assert.match(scope, /test-flash-lite/);
  await button('Later');
  assert.equal(calls.filter(x => x.method === 'analysis').length, 0);
  await until(() => button('Review batch'), 'reopen approval');
  assert(await button('Approve processing'));
  await until(async () => /Analyzing.*(?:Review text|Analyze CSV dataset|Review image)/.test(await body()), 'visible active analysis step');
  assert(await run('Boolean(document.querySelector(".processing-progress"))'));
  await until(async () => (await list()).some(j => j.status === 'failed'), 'failed status');
  assert.match(await body(), /Synthetic retryable failure/);
  assert(!await run(`[...document.querySelectorAll('.processing-row button')].some(b => /Diagnostics|View details/i.test(b.textContent))`));
  assert(await button('Settings'));
  await until(() => run('document.querySelector("#settings-menu").matches(":popover-open")'), 'open settings for diagnostics');
  assert(await button('Diagnostics'));
  await until(() => run(`document.querySelector('dialog.diagnostics[open]')?.innerText.includes('job failed')`), 'persisted failure diagnostics');
  assert.match(await run(`document.querySelector('.diagnostic-history').innerText`), /totals.csv/);
  assert(await run(`(() => {
    const field = document.querySelector('.diagnostic-filters select');
    field.value = 'all';
    field.dispatchEvent(new Event('change', {bubbles:true}));
    return true;
  })()`));
  await until(() => run(`document.querySelector('.diagnostic-history')?.innerText.includes('app started')`), 'app and processing history');
  await run(`document.querySelector('[aria-label="Close diagnostics"]').click()`);
  await until(async () => (await list()).some(j => j.status === 'complete'), 'first graph published in the background');
  assert(existsSync(join(profile,'evidence',record.id,'graph.json')));
  assert.equal(calls.filter(x => x.method === 'graph:load').length, 0);
  assert(await run('document.querySelector("#tab-knowledge-graph").click(); true'));
  await until(() => run('Boolean(document.querySelector(".graph-canvas canvas"))'), 'initial published graph without a model request on open');
  await until(() => button('Retry'), 'retry UI');
  await until(async () => (await list()).every(j => j.status === 'complete'), 'complete after retry');
  await until(async () => /4 of 4 complete/.test(await body()), 'summary updated');
  assert(await button('Settings'));
  await until(() => run('document.querySelector("#settings-menu").matches(":popover-open")'), 'reopen settings after retry');
  assert(await button('Diagnostics'));
  await until(() => run(`document.querySelector('.diagnostic-history')?.innerText.includes('No issues found')`), 'retry cleared the issue');
  await run(`(() => {
    const field = document.querySelector('.diagnostic-filters select');
    field.value = 'all';
    field.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await until(() => run(`document.querySelector('.diagnostic-history')?.innerText.includes('job failed · Resolved')`), 'resolved history retained');
  await run(`document.querySelector('[aria-label="Close diagnostics"]').click()`);
  assert(existsSync(join(profile,'evidence',record.id,'graph.json')));
  assert.equal(calls.filter(x => x.method === 'analysis').length, 4);
  await until(async () => /Knowledge graph updated/.test(await body()), 'graph completed notification');
  await until(() => run(`document.querySelector('.graph-toolbar')?.innerText.includes('6 nodes')`), 'open graph includes the retried file');
  assert.doesNotMatch(await run(`document.querySelector('.graph-toolbar').innerText`), /revision/i);
  assert.equal(JSON.parse(readFileSync(join(profile,'evidence',record.id,'graph.json'))).revision, 4);
  assert.equal(snapshots.size, 0, 'imports create no checkpoints');
  await until(() => button('Checkpoint'), 'checkpoint action');
  await until(() => button('Save checkpoint'), 'save working graph');
  await until(() => run("!!document.querySelector('.checkpoint-row .checkpoint-entry')"), 'saved copy listed');
  await until(() => button('Checkpoint'), 'save the same revision again');
  await until(() => button('Save checkpoint'), 'confirm duplicate save');
  await until(() => run("document.querySelectorAll('.checkpoint-row').length === 2"), 'both copies listed');
  assert(await run(`[...document.querySelectorAll('.checkpoint-row')].every(row =>
    row.querySelector('small:last-child').textContent === 'Current' &&
    row.querySelector('.graph-actions button').disabled &&
    !row.querySelector('.graph-actions button:last-child').disabled)`));
  await run("document.querySelector('.checkpoint-row .checkpoint-entry').click()");
  await until(async () => (await body()).includes('Back to current'), 'preview in the graph canvas');
  assert.equal(JSON.parse(readFileSync(join(profile,'evidence',record.id,'graph.json'))).revision, 4);
  assert(await button('Rename'));
  await until(() => run("document.querySelector('.checkpoint-dialog input')?.value === 'Test checkpoint'"), 'existing name');
  await run(`(() => {
    const input = document.querySelector('.checkpoint-dialog input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'First import');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  assert(await button('Save name'));
  await until(() => run("document.querySelector('.checkpoint-status strong').textContent.endsWith('First import')"), 'renamed preview');
  assert.equal(snapshots.size, 2);
  assert(await button('Back to current'));
  await until(() => run("document.querySelector('.checkpoint-status p').textContent === 'First import'"), 'renamed current checkpoint');
  await until(() => button('Delete'), 'delete checkpoint');
  await until(() => run("!!document.querySelector('.checkpoint-dialog[open]')"), 'confirm checkpoint deletion');
  await run("document.querySelector('.checkpoint-dialog .danger').click()");
  await until(() => run("document.querySelectorAll('.checkpoint-row').length === 1"), 'keep the other copy');
  assert.equal(snapshots.size, 1);
  assert(await button('Delete'));
  await until(() => run("!!document.querySelector('.checkpoint-dialog[open]')"), 'confirm last copy deletion');
  await run("document.querySelector('.checkpoint-dialog .danger').click()");
  await until(() => snapshots.size === 0, 'delete last copy');
  await run("document.querySelector('.graph-toolbar [aria-expanded]').click()");
  assert.doesNotMatch(await body(), /Refresh graph/);
  assert(await button('Evidence'));
  await until(() => run(`(() => { const row = [...document.querySelectorAll('.evidence-row button')].find(b => b.textContent.includes('totals.csv')); if (row) row.click(); return !!row })()`), 'open CSV');
  await until(async () => /Records 1–100 of 201/.test(await body()), 'first CSV page');
  const firstTable = await run(`(() => {
    const table = document.querySelector('[aria-label="CSV contents"]');
    return { header: [...table.querySelectorAll('thead th')].map(th => th.textContent), first: table.querySelector('tbody tr th').textContent, count: table.tBodies[0].rows.length, bold: getComputedStyle(table.querySelector('thead th')).fontWeight };
  })()`);
  assert.deepEqual(firstTable, { header: ['Source row', 'Item', 'Count'], first: '2', count: 100, bold: '700' });
  const previewLayout = await run(`(() => {
    const preview = document.querySelector('.evidence-preview-pane');
    const content = document.querySelector('.case-workspace-content');
    return { previewHeight: preview.clientHeight, workspaceHeight: content.clientHeight, previewScrolls: preview.scrollHeight > preview.clientHeight };
  })()`);
  assert(previewLayout.previewHeight >= previewLayout.workspaceHeight * .65, JSON.stringify(previewLayout));
  assert(previewLayout.previewScrolls, JSON.stringify(previewLayout));
  assert(await button('Next Rows'));
  await until(async () => /Records 101–200 of 201/.test(await body()), 'second CSV page');
  assert.equal(await run(`document.querySelector('[aria-label="CSV contents"] tbody tr th').textContent`), '102');
  assert.equal(await run(`document.querySelector('[aria-label="CSV contents"] thead th:nth-child(2)').textContent`), 'Item');
  assert(await button('Next Rows'));
  await until(async () => /Records 201–201 of 201/.test(await body()), 'last CSV page');
  assert.equal(await run(`document.querySelector('[aria-label="CSV contents"] tbody tr th').textContent`), '202');
  async function jumpToSourceRow(row) {
    await run(`(() => { const field = document.querySelector('[aria-label="Go to CSV source row"]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(String(row))}); field.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert(await button('Go to row'));
  }
  await jumpToSourceRow(101);
  await until(() => run(`document.querySelector('tbody .cited-row th')?.textContent === '101'`), 'source row at first page boundary');
  await jumpToSourceRow(1);
  await until(() => run(`Boolean(document.querySelector('thead .cited-row'))`), 'source header row');
  await until(() => run(`(() => { const row = [...document.querySelectorAll('.evidence-row button')].find(b => b.textContent.includes('sample.pdf')); if (row) row.click(); return !!row })()`), 'open PDF');
  await until(() => run('Boolean(document.querySelector(".pdf-page-frame canvas"))'), 'PDF rendered');
  const pdfLayout = await run(`(() => {
    const frame = document.querySelector('.pdf-page-frame');
    const workspace = document.querySelector('.case-workspace-content');
    workspace.scrollTop = workspace.scrollHeight;
    return { frameHeight: frame.clientHeight, workspaceHeight: workspace.clientHeight, pageScrolls: workspace.scrollHeight > workspace.clientHeight, bottomVisible: frame.getBoundingClientRect().bottom <= workspace.getBoundingClientRect().bottom };
  })()`);
  assert(pdfLayout.frameHeight >= pdfLayout.workspaceHeight * .6, JSON.stringify(pdfLayout));
  assert(pdfLayout.pageScrolls && pdfLayout.bottomVisible, JSON.stringify(pdfLayout));
  assert(await button('Fit Page'));
  assert(await button('Next'));
  await until(() => run(`document.querySelector('.pdf-page-frame canvas')?.getAttribute('aria-label') === 'PDF page 2'`), 'next PDF page');
  await until(() => viewAnalysis('sample.pdf'), 'open PDF analysis');
  await until(() => openStep('Page 1 · Visual review'), 'open PDF review step');
  assert(await button('Open page 1'));
  await until(() => run(`document.querySelector('.pdf-page-frame canvas')?.getAttribute('aria-label') === 'PDF page 1'`), 'open cited PDF page');
  assert(await viewAnalysis('sample.pdf'));
  window.setSize(800, 560);
  await checkModelConfigurationScroll();
  window.setSize(1080, 700);
  assert(await run('document.querySelector("#tab-knowledge-graph").click(); true'));
  assert.match(await body(), /4 of 4 complete/);
  await until(() => run('Boolean(document.querySelector(".graph-canvas canvas"))'), 'knowledge graph rendered');
  assert(!await run(`Array.from(document.querySelectorAll('.graph-toolbar button')).some(button => button.textContent.trim() === 'Reconcile entities')`));
  await until(() => select('graph-item-picker', 'inventory-node'), 'select graph entity');
  await until(async () => /Inventory count verified/.test(await body()), 'graph finding details');
  window.setSize(800, 560);
  assert.equal(await run('document.querySelector("#tab-knowledge-graph").textContent.trim()'), 'Graph');
  assert(await button('View Graph Data'));
  await until(() => run('!!document.querySelector(".graph-data table") && !document.querySelector(".graph-data pre")'), 'default graph table');
  const graphRows = () => run(`[...document.querySelectorAll('.graph-data tbody tr')].map(row => row.innerText)`);
  assert(await select('graph-data-kind', 'relationship'));
  await until(async () => (await graphRows()).length === 1, 'filter relationships');
  assert.match((await graphRows())[0], /Stored in[\s\S]*Inventory → Stockroom/);
  assert(await select('graph-data-kind', 'evidence'));
  const searchGraph = value => run(`(() => {
    const field = document.querySelector('.graph-data input[type=search]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await searchGraph('SAMPLE.TXT');
  await until(async () => (await graphRows()).length === 1 && /Source\s+sample.txt/.test((await graphRows())[0]), 'search sources');
  await searchGraph('missing-name');
  await until(async () => /No matching items/.test((await graphRows())[0]), 'empty graph search');
  assert(await button('Raw Data'));
  await until(() => run('document.querySelector(".graph-data pre")?.textContent.includes("inventory-node")'), 'graph JSON view');
  assert.doesNotMatch(await run(`document.querySelector('.graph-data').innerText`), /revision/i);
  assert(await run(`(() => {
    const dialog = document.querySelector('dialog.graph-data:modal');
    const box = dialog?.querySelector('pre').getBoundingClientRect();
    return box && box.top > 0 && box.bottom <= innerHeight && box.height > 150 && box.left >= 0 && box.right <= innerWidth;
  })()`));
  assert.deepEqual(await run(`[...document.querySelectorAll('.graph-data .graph-actions button')].map(b => b.textContent)`), ['Table', 'Raw Data']);
  await run(`document.querySelector('[aria-label="Close graph data"]').click()`);
  await until(() => run('!document.querySelector(".graph-data pre")'), 'close raw graph data');
  assert(await button('View Graph Data'));
  await until(() => run('!!document.querySelector(".graph-data table")'), 'reopen graph table');
  assert(await select('graph-data-kind', 'entity'));
  await until(async () => (await graphRows()).length === 2, 'filter entities');
  window.setSize(1080, 700);
  assert(await run(`[...document.querySelectorAll('.graph-data .graph-source')].find(b => b.textContent === 'sample.txt · line 1').click(); true`));
  await until(() => run('document.querySelector("#tab-evidence").getAttribute("aria-selected") === "true"'), 'graph citation opens evidence');
  const done = await list();
  const chunks = await run(`window.evidenceProcessing.details(${JSON.stringify(record.id)}, ${JSON.stringify(done[0].id)})`);
  assert.equal(chunks[0].findings[0].text, 'Inventory count verified');
  await until(() => button('Open Chat'), 'open chat');
  await until(() => button('New Chat'), 'new chat');
  await until(() => run('Boolean(document.querySelector(".chat-composer textarea"))'), 'chat composer');
  await run(`(() => { const t = document.querySelector('.chat-composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Check the total'); t.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await until(() => button('Send'), 'chat send');
  await until(async () => /Review sharing for this chat/.test(await body()), 'chat sharing');
  assert.match(await body(), /Embedding model: gemini/);
  assert.equal(calls.filter(x => x.method === 'chat:send').length, 0);
  assert(await button('Cancel'));
  await until(async () => !/Review sharing for this chat/.test(await body()), 'declined before sending');
  assert.equal(calls.filter(x => x.method === 'chat:send').length, 0);
  assert(await button('Send'));
  await until(async () => /including files you add later/.test(await body()), 'approval explains future files');
  await until(() => button('Approve chat and send'), 'single chat approval');
  await until(async () => /Synthetic reply/.test(await body()), 'chat reply');
  assert.match(await body(), /Sources used \u00b7 Graph references \(3 nodes, 1 relationship\) \u00b7 Graph search \(2 files\) \u00b7 Evidence opened \(1 file\) \u00b7 No graph matches/);
  await run('document.querySelector(".chat-sources summary").click()');
  assert.equal(await run('document.querySelectorAll(".chat-markdown .chat-graph-link").length'), 4);
  assert.equal(await run('document.querySelectorAll(".chat-sources .chat-graph-link").length'), 4);
  assert.deepEqual(await run('[...document.querySelectorAll(".chat-source-locations button")].map(b => b.textContent)'),
    ['row 2', 'row 3', 'page 2', 'page 2']);
  assert.deepEqual(await run('[...document.querySelectorAll(".chat-sources h4")].map(h => h.textContent)'),
    ['Graph references (3 nodes, 1 relationship)', 'Graph search (2 files)', 'Evidence opened (1 file)']);
  assert.match(await body(), /Inventory → Stored in → Stockroom/);
  assert.match(await body(), /lease.pdf/);
  assert.equal(await run('document.querySelectorAll(".chat-sources button[title*=Foreign]").length'), 0);
  assert(await run('parseFloat(getComputedStyle(document.querySelector(".chat-markdown p")).marginBottom) >= 10'));
  assert(await run('document.querySelector(".chat-sources").scrollWidth <= document.querySelector(".chat-sources").clientWidth'));
  const followGraphLink = index => run('document.querySelectorAll(".chat-graph-link")[' + index + '].click(); true');
  const selectedItem = () => run('document.querySelector("#graph-item-picker")?.value');
  await followGraphLink(0);
  await until(async () => (await selectedItem()) === 'inventory-node', 'chat opens exact entity');
  await run('document.querySelectorAll(".chat-sources .chat-graph-link")[1].click()');
  await until(async () => (await selectedItem()) === 'stored-in', 'chat opens relationship');
  assert.match(await body(), /Inventory → Stockroom/);
  await followGraphLink(3);
  await until(async () => /no longer available in the current graph/.test(await body()), 'missing graph item');
  assert.equal(await selectedItem(), '');
  await run('document.querySelector(".chat-sources .chat-graph-link").click()');
  await until(async () => (await selectedItem()) === 'inventory-node', 'summary opens same entity');
  assert.equal(calls.find(x => x.method === 'chat:send').params.catalog.length, files.length);
  assert.notEqual(calls.find(x => x.method === 'chat:send').worker, calls.find(x => x.method === 'analysis').worker);
  await run(`(() => { const t = document.querySelector('.chat-composer textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Check a calculation'); t.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await until(() => button('Send'), 'send second turn');
  await until(() => failedOnce, 'turn started');
  assert.equal(await run("Boolean(document.querySelector('.chat-turn-status button'))"), false);
  assert.doesNotMatch(await body(), /Connect a model/);
  await until(async () => /Synthetic calculation failed/.test(await body()), 'failure status');
  const chatHistory = await run(`window.evidenceProcessing.history({issuesOnly:false,component:'Chat',search:'Processing smoke test',day:''})`);
  assert.deepEqual(chatHistory.events.map(row => row.event), ['request.failed', 'request.started', 'request.completed', 'request.started']);
  assert.doesNotMatch(JSON.stringify(chatHistory), /Check the total|Check a calculation|Synthetic reply|synthetic-password/);
  await until(() => button('Retry'), 'retry with existing consent');
  await until(() => calls.filter(x => x.method === 'chat:send').length === 3, 'no approval on retry');
  await until(async () => /Synthetic reply/.test(await body()), 'retry success');
  await until(() => run('document.querySelector(".graph-result")?.innerText.includes("Stockroom")'), 'approved graph items');
  assert.equal(await run('document.querySelector(".chat-sources summary span:nth-child(2)").textContent'),
    'Graph references (2 nodes, 1 relationship)');
  await run('document.querySelector(".chat-sources summary").click()');
  assert.deepEqual(await run('[...document.querySelectorAll(".chat-sources .chat-graph-link")].map(b => b.textContent)'),
    ['Inventory', 'Stockroom', 'Stored in']);
  await run('document.querySelectorAll(".chat-sources .chat-graph-link")[2].click()');
  await until(async () => (await selectedItem()) === 'stored-in', 'approved relationship opens from sources');
  const sent = calls.find(x => x.method === 'chat:send').params;
  const api = 'window.investigationChat';
  const args = [sent.caseId, sent.chatId, sent.provider, sent.model];
  const sharingScope = (...params) => run(`${api}.scope(...${JSON.stringify(params)})`);
  const original = await sharingScope(...args);
  assert.equal(original.needsApproval, false);
  const changed = [...args.slice(0, 3), 'different-model'];
  const added = randomUUID();
  const scopeDb = new DatabaseSync(join(profile, 'opendetective.sqlite'));
  const columns = scopeDb.prepare('PRAGMA table_info(evidence)').all().map(col => col.name);
  const values = columns.map(col => col === 'id' ? '?' : col).join(',');
  scopeDb.prepare(`INSERT INTO evidence SELECT ${values} FROM evidence WHERE caseId=? LIMIT 1`).run(added, sent.caseId);
  try {
    const expanded = await sharingScope(...args);
    assert.equal(expanded.needsApproval, false);
    assert.equal(expanded.files.length, original.files.length + 1);
    await run(`${api}.send(...${JSON.stringify([...args, 'Read added evidence', [added], randomUUID()])}).then(() => true)`);
    assert.equal(calls.filter(x => x.method === 'chat:send').at(-1).params.catalog.length, expanded.files.length);
    assert.equal((await sharingScope(...changed)).needsApproval, true);
    assert.match(await run(`${api}.send(...${JSON.stringify([...changed, 'Changed model', [], randomUUID(), original.token])}).then(() => "sent", error => error.message)`), /sharing scope/);
    assert.equal(calls.filter(x => x.method === 'chat:send').length, 4);
  } finally {
    scopeDb.prepare('DELETE FROM evidence WHERE id=?').run(added);
    scopeDb.close();
  }
  const otherChat = await run(`${api}.create('${sent.caseId}')`);
  assert.equal((await sharingScope(sent.caseId, otherChat.id, sent.provider, sent.model)).needsApproval, true);
  window.reload();
  await until(() => run(`(() => { const row = document.querySelector('.case-list-row'); if (row) row.click(); return !!row })()`).catch(() => false), 'case reopen');
  await until(async () => /4 of 4 complete/.test(await body()), 'retained status');
  assert.equal((await sharingScope(...args)).needsApproval, false);
  const csv = done.find(job => job.format === 'csv');
  const derived = join(profile, 'evidence', record.id, `csv-${csv.id}`);
  mkdirSync(derived, { recursive: true });
  writeFileSync(join(derived, 'data.duckdb'), 'synthetic store');
  await run(`window.evidence.remove(${JSON.stringify(record.id)}, ${JSON.stringify(csv.id)})`);
  assert.equal(existsSync(derived), false);
  assert.equal(existsSync(files[1]), true);
  console.log('PASS: automatic graph publication and refresh, notification, approval, failure and retry, previews, graph citations, chat failure and reopened case');
  app.quit();
}).catch(error => { console.error(error); app.exit(1); });
setTimeout(() => { console.error('Smoke test timed out'); app.exit(1); }, 60000).unref();
