import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import process from 'node:process'
import test from 'node:test'

const FAKE_TOKEN = 'fake-token'
const ROOT = process.cwd()
const BASE_ENV = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: '/tmp',
  ...(process.env.NODE_ENV ? { NODE_ENV: process.env.NODE_ENV } : {}),
  ...(process.env.npm_config_omit ? { npm_config_omit: process.env.npm_config_omit } : {}),
}
for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSSLMODE', 'LOCAL_PGVECTOR']) {
  if (process.env[name] !== undefined) BASE_ENV[name] = process.env[name]
}

function launch(name, command, args, env) {
  const child = spawn(command, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const logs = []
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()))
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()))
  return { name, child, logs, exit: once(child, 'exit') }
}

async function waitFor(check, name, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${name} did not become ready${lastError ? `: ${lastError.message}` : ''}`)
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  return port
}

function processTree(rootPid) {
  const children = new Map()
  for (const line of execFileSync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')) {
    const [pid, parentPid] = line.trim().split(/\s+/).map(Number)
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid)) continue
    const list = children.get(parentPid) || []
    list.push(pid)
    children.set(parentPid, list)
  }
  const descendants = []
  const visit = (parentPid) => {
    for (const childPid of children.get(parentPid) || []) {
      visit(childPid)
      descendants.push(childPid)
    }
  }
  visit(rootPid)
  return [...descendants, rootPid]
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

async function stopByPid(job) {
  if (!job.child.pid) return
  const pids = processTree(job.child.pid).filter(isAlive)
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline && pids.some(isAlive)) await new Promise((resolve) => setTimeout(resolve, 50))
  const remaining = pids.filter(isAlive)
  for (const pid of remaining) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const killDeadline = Date.now() + 2_000
  while (Date.now() < killDeadline && remaining.some(isAlive)) await new Promise((resolve) => setTimeout(resolve, 25))
  const stillRunning = remaining.filter(isAlive)
  if (stillRunning.length) throw new Error(`${job.name} processes did not stop by PID: ${stillRunning.join(', ')}`)
}

test('npm run dev enables local OBO with a fake Databricks token', { timeout: 60_000 }, async () => {
  // AppKit's dev OBO resolves the identity by running `databricks current-user me --host <DATABRICKS_HOST>`; a CLI build that rejects `--host`
  // (v1.30.0 on some machines) or no CLI at all (CI) answers 401 to every request. This test is about OUR wiring (NODE_ENV=development under
  // omit=dev, the dev scripts, AppKit's server options), so the CLI is a stub that prints a SCIM user: the test needs no real CLI or workspace.
  const stubDir = mkdtempSync(path.join(os.tmpdir(), 'ai-prism-obo-cli-'))
  writeFileSync(path.join(stubDir, 'databricks'), `#!${process.execPath}\nconsole.log(JSON.stringify({ id: 'obo-dev-user', userName: 'obo-dev@example.com' }))\n`)
  chmodSync(path.join(stubDir, 'databricks'), 0o755)
  const devEnv = { ...BASE_ENV, PATH: `${stubDir}${path.delimiter}${BASE_ENV.PATH}` }
  const PORT = await freePort()
  let GATEWAY_PORT = await freePort()
  while (GATEWAY_PORT === PORT) GATEWAY_PORT = await freePort()
  const gateway = launch(process.execPath, process.execPath, ['scripts/fake-gateway.mjs', '--port', String(GATEWAY_PORT)], BASE_ENV)
  const app = launch('npm run dev', 'npm', ['run', 'dev'], {
    ...devEnv,
    PORT: String(PORT),
    DATABRICKS_HOST: `http://127.0.0.1:${GATEWAY_PORT}`,
    DATABRICKS_TOKEN: FAKE_TOKEN,
  })

  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${GATEWAY_PORT}/api/2.0/serving-endpoints`)).ok, 'fake gateway')
    let health
    try {
      health = await waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${PORT}/health`)
        return response.ok ? response : null
      }, 'npm run dev health')
    } catch (error) {
      const startupOutput = app.logs.join('').replaceAll(FAKE_TOKEN, '[dummy token redacted]')
      throw new Error(`${error.message}\n${startupOutput}`)
    }
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: 'ok' })

    const identity = await fetch(`http://127.0.0.1:${PORT}/api/me`)
    assert.equal(identity.status, 200, 'the local OBO middleware should inject the fake token identity')
    assert.ok(app.logs.join('').includes('Local OBO headers enabled'), 'the local OBO middleware should be active')
    assert.ok(![...app.logs, ...gateway.logs].join('').includes(FAKE_TOKEN), 'the dummy token must not be logged')
  } finally {
    await stopByPid(app)
    await stopByPid(gateway)
    rmSync(stubDir, { recursive: true })
  }
})
