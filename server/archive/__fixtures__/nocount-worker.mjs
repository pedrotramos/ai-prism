// Test worker for refusalCharge.test.ts: a malformed refusal reply that carries no inflatedBytes (and one with junk).
import { workerData, parentPort } from 'node:worker_threads'
const junk = workerData?.job?.junk
parentPort.postMessage({ ok: false, code: 'zip_invalid', message: 'zip_invalid: x', ...(junk === undefined ? {} : { inflatedBytes: junk }) })
