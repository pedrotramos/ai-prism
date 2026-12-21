// Test worker for pool.test.ts: answers with its thread id (fresh worker per job).
import { workerData, parentPort, threadId } from 'node:worker_threads'
const ms = workerData?.job?.holdMs ?? 0
setTimeout(() => parentPort.postMessage({ ok: true, result: { members: [], skipped: [], inflatedBytes: 0, entries: 0, threadId, email: workerData.job.email } }), ms)
