import { workerData } from 'node:worker_threads';

/** In a thread of its own: it keeps watching while the main thread is busy and answers nobody. */
const [milliseconds, megabytes] = workerData as [number, number];
const end = Date.now() + milliseconds;
setInterval(() => {
  if (Date.now() > end || process.memoryUsage.rss() > megabytes * 1024 * 1024) process.kill(process.pid, 'SIGKILL');
}, 50);
