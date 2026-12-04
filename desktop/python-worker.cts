import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { app } from 'electron';

export function startPythonWorker(projectDirectory: string) {
  const windows = process.platform === 'win32';
  const venvPython = join(projectDirectory, '.venv', ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const python = existsSync(venvPython) ? venvPython : windows ? 'python' : 'python3';
  const script = join(projectDirectory, 'src', 'opendetective', 'worker.py');
  const worker = spawn(python, ['-X', 'utf8', script], { windowsHide: true });
  const responses = createInterface({ input: worker.stdout });
  let stopping = false;

  function stop() {
    stopping = true;
    clearTimeout(timeout);
    responses.close();
    worker.stdin.destroy();
    worker.kill();
  }

  function fail(error: unknown) {
    if (stopping) return;
    console.error('Python worker:', error);
    stop();
  }

  const timeout = setTimeout(() => fail('Timed out waiting for pong.'), 5000);
  app.once('will-quit', stop);
  worker.on('error', fail);
  worker.stdin.on('error', fail);
  worker.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  worker.once('close', (code, signal) => {
    fail(`Exited (${signal ?? code}).`);
    app.removeListener('will-quit', stop);
  });
  responses.once('line', (line) => {
    try {
      const response = JSON.parse(line);
      if (response?.id !== 1 || response.result !== 'pong') {
        throw new Error('Unexpected ping response.');
      }
      clearTimeout(timeout);
      console.info('Python worker: pong');
    } catch (error) {
      fail(error);
    }
  });
  worker.stdin.write(`${JSON.stringify({ id: 1, method: 'ping' })}\n`);
}
