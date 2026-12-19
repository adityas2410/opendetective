globalThis.runCsv = (request) => new Promise((resolve, reject) => {
  const worker = new Worker('worker.js');
  worker.onmessage = ({ data }) => {
    worker.terminate();
    if (typeof data !== 'string' || new TextEncoder().encode(data).length > 32 * 1024) {
      reject(new Error('CSV computation exceeded the output limit.'));
      return;
    }
    resolve(data);
  };
  worker.onerror = () => { worker.terminate(); reject(new Error('CSV analysis runtime failed.')); };
  worker.postMessage(request);
});
