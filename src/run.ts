import { fork, type ForkOptions } from 'node:child_process';
import type { JobResult } from './jobs.js';
import type { JobName } from './worker.js';

const TIMEOUT_MS = 120_000;
const MEMORY_MB = 1536;

let last: Promise<unknown> = Promise.resolve();

/** One task at a time, reading of the files included: several large files at once would fill the memory of the computer. */
export function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const mine = last.then(task);
  last = mine.catch(() => undefined);
  return mine;
}

/**
 * In its own process, so that a file made to never end, or to crash a library, cannot take the server down.
 * A thread would not be enough: the image library works outside JavaScript, where a thread cannot be stopped.
 */
export function run(name: JobName, files: Uint8Array[], options: object, signal: AbortSignal): Promise<JobResult> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const settings: ForkOptions & { windowsHide: boolean } = {
      serialization: 'advanced',
      execArgv: ['--max-old-space-size=1024'],
      // The standard output of the server carries the protocol: a library that prints there would break it.
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    };
    // The child also watches itself: it must not outlive a server that was closed.
    const child = fork(new URL('./worker.js', import.meta.url), [String(TIMEOUT_MS + 5000), String(MEMORY_MB)], settings);
    const finish = (act: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      child.removeAllListeners('exit');
      // The next task waits until this one has really given its memory back.
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return act();
      child.once('exit', act);
      child.kill('SIGKILL');
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));
    const cancel = () => fail('Cancelled.');
    const timer = setTimeout(() => fail(`Stopped after ${TIMEOUT_MS / 1000} seconds: this file asks for too much work.`), TIMEOUT_MS);
    const crashed = () => fail('This file cannot be processed: it is damaged, or it needs more than 1.5 GB of memory. For a large image, try max_width or another format.');
    signal.addEventListener('abort', cancel);
    child.once('message', (m) => {
      const message = m as { result: JobResult } | { error: string };
      if ('error' in message) fail(message.error); else finish(() => resolve(message.result));
    });
    child.on('error', crashed);
    child.once('exit', crashed);
    child.send({ name, files, options }, () => undefined);
  });
}
