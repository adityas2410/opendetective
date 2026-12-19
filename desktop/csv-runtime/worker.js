importScripts('pyodide.js');

self.onmessage = async ({ data: request }) => {
  self.onmessage = null;
  try {
    const runtime = await loadPyodide({ packages: ['pandas'], jsglobals: {}, stdout: () => {}, stderr: () => {} });
    runtime.FS.mkdir('/evidence');
    for (const [index, file] of request.files.entries()) {
      const path = `/evidence/${index}.csv`;
      runtime.FS.writeFile(path, Uint8Array.from(atob(file.data), char => char.charCodeAt(0)));
    }
    const runner = await fetch('runner.py').then(response => response.text());
    runtime.globals.set('request_json', JSON.stringify({ ids: request.files.map(file => file.id), code: request.code,
      dataset: request.dataset, sourceReferences: request.sourceReferences }));
    const result = runtime.runPython(runner);
    self.postMessage(result);
  } catch (error) {
    self.postMessage(JSON.stringify({ error: String(error).slice(0, 500) }));
  }
};
