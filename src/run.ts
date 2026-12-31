import { Worker } from 'node:worker_threads';
import type { JobResult } from './jobs.js';
import type { JobName } from './worker.js';

const TIMEOUT_MS = 120_000;
const MEMORY_MB = 1024;

let last: Promise<unknown> = Promise.resolve();

/** One job at a time: several large files at once would fill the memory of the computer. */
export function run(name: JobName, files: Uint8Array[], options: object, signal: AbortSignal): Promise<JobResult> {
  const job = last.then(() => start(name, files, options, signal));
  last = job.catch(() => undefined);
  return job;
}

/** In its own thread, so that a file made to never end can be stopped without stopping the server. */
function start(name: JobName, files: Uint8Array[], options: object, signal: AbortSignal): Promise<JobResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { name, files, options },
      resourceLimits: { maxOldGenerationSizeMb: MEMORY_MB },
      // The standard output of the server carries the protocol: a library that prints there would break it.
      stdout: true,
    });
    worker.stdout.resume();
    const finish = (act: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      void worker.terminate();
      act();
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));
    const cancel = () => fail('Cancelled.');
    const timer = setTimeout(() => fail(`Stopped after ${TIMEOUT_MS / 1000} seconds: this file asks for too much work.`), TIMEOUT_MS);
    signal.addEventListener('abort', cancel);
    worker.once('message', (m: { result: JobResult } | { error: string }) => ('error' in m ? fail(m.error) : finish(() => resolve(m.result))));
    worker.once('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'This file needs too much memory.' : 'This file cannot be processed.'));
    worker.once('exit', () => fail('This file cannot be processed.'));
  });
}
