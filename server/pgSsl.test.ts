import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pgSslOptions } from './db/pool.ts'
import { warnIfUnverifiedTls } from './db/pool.ts'

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBAAAA\n-----END CERTIFICATE-----\n'

// C-08: the chain is verified by default (Lakebase presents a publicly trusted
// certificate, Let's Encrypt, checked live on ws3), the opt-out is explicit.
test('default: TLS on and the chain verified against the system trust store', () => {
  assert.deepEqual(pgSslOptions({}), { rejectUnauthorized: true })
  assert.deepEqual(pgSslOptions({ PGSSLMODE: 'require' }), { rejectUnauthorized: true })
})

test('PGSSL_ALLOW_UNVERIFIED=1 is the documented opt-out: encrypted, not verified', () => {
  assert.deepEqual(pgSslOptions({ PGSSL_ALLOW_UNVERIFIED: '1' }), { rejectUnauthorized: false })
  assert.deepEqual(pgSslOptions({ PGSSL_ALLOW_UNVERIFIED: 'true', PG_SSL_CA: PEM }), { ca: PEM, rejectUnauthorized: false })
  assert.deepEqual(pgSslOptions({ PGSSL_ALLOW_UNVERIFIED: '0' }), { rejectUnauthorized: true })
  assert.deepEqual(pgSslOptions({ PGSSL_ALLOW_UNVERIFIED: 'banana' }), { rejectUnauthorized: true })
})

test('warnIfUnverifiedTls: one warning per process, only when TLS is on and unverified', () => {
  const msgs: string[] = []
  const log = { warn: (m: string) => void msgs.push(m) }
  assert.equal(warnIfUnverifiedTls({}, log), false)
  assert.equal(warnIfUnverifiedTls({ PGSSLMODE: 'disable' }, log), false)
  assert.equal(msgs.length, 0)
  assert.equal(warnIfUnverifiedTls({ PGSSL_ALLOW_UNVERIFIED: '1' }, log), true)
  assert.equal(warnIfUnverifiedTls({ PGSSL_ALLOW_UNVERIFIED: '1' }, log), false, 'once per process')
  assert.equal(msgs.length, 1)
  assert.match(msgs[0]!, /PGSSL_ALLOW_UNVERIFIED/)
})

test('PGSSLMODE=disable turns TLS off, whatever the CA knobs say', () => {
  assert.equal(pgSslOptions({ PGSSLMODE: 'disable', PG_SSL_CA: PEM }), false)
  assert.equal(pgSslOptions({ PGSSLMODE: 'false' }), false)
})

test('PG_SSL_CA (inline PEM) pins the CA and verifies the chain', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_CA: PEM }), { ca: PEM, rejectUnauthorized: true })
})

test('PG_SSL_CA as a file path is read', () => {
  const file = path.join(os.tmpdir(), `ai-prism-ca-${process.pid}.pem`)
  fs.writeFileSync(file, PEM)
  try {
    assert.deepEqual(pgSslOptions({ PG_SSL_CA: file }), { ca: PEM, rejectUnauthorized: true })
  } finally {
    fs.unlinkSync(file)
  }
})

test('an explicit PG_SSL_REJECT_UNAUTHORIZED wins over the CA default', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_CA: PEM, PG_SSL_REJECT_UNAUTHORIZED: '0' }), { ca: PEM, rejectUnauthorized: false })
  assert.deepEqual(pgSslOptions({ PG_SSL_REJECT_UNAUTHORIZED: '1' }), { rejectUnauthorized: true })
})

// W1-5: PG_SSL_VERIFY is the documented switch; PG_SSL_REJECT_UNAUTHORIZED stays
// as its legacy alias. An explicit "off" in either one wins (diagnostics), the
// default without a CA and without a switch is unchanged (encrypted, not verified).
test('PG_SSL_VERIFY=1 verifies the chain with or without a pinned CA', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '1' }), { rejectUnauthorized: true })
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: 'true' }), { rejectUnauthorized: true })
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '1', PG_SSL_CA: PEM }), { ca: PEM, rejectUnauthorized: true })
})

test('PG_SSL_VERIFY=0 turns verification off even with a pinned CA', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '0', PG_SSL_CA: PEM }), { ca: PEM, rejectUnauthorized: false })
})

test('an explicit off in either switch wins over an on in the other', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '1', PG_SSL_REJECT_UNAUTHORIZED: '0' }), { rejectUnauthorized: false })
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '0', PG_SSL_REJECT_UNAUTHORIZED: '1' }), { rejectUnauthorized: false })
})

test('an empty PG_SSL_VERIFY is the same as unset', () => {
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: '' }), { rejectUnauthorized: true })
  assert.deepEqual(pgSslOptions({ PG_SSL_VERIFY: ' ', PG_SSL_CA: PEM }), { ca: PEM, rejectUnauthorized: true })
})

// A local fake Postgres speaking just the SSLRequest handshake, with a
// self-signed certificate: the default options must refuse it, the opt-out and a
// pinned CA must get through the TLS layer.
import { execFileSync } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import pg from 'pg'

function selfSigned() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-prism-fake-pg-'))
  const key = path.join(dir, 'key.pem')
  const crt = path.join(dir, 'crt.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  const out = { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(crt, 'utf8') }
  fs.rmSync(dir, { recursive: true, force: true })
  return out
}

async function connectCode(port: number, ssl: unknown): Promise<string> {
  const client = new pg.Client({ host: 'localhost', port, user: 'u', password: 'p', database: 'd', ssl: ssl as pg.ClientConfig['ssl'], connectionTimeoutMillis: 5000 })
  client.on('error', () => {})
  try {
    await client.connect()
    return 'connected'
  } catch (e) {
    return String((e as { code?: string }).code || (e as Error).message)
  } finally {
    client.end().catch(() => {})
  }
}

test('a local fake TLS endpoint: untrusted cert refused by default, accepted with the opt-out or a pinned CA', async () => {
  const { key, cert } = selfSigned()
  const server = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('S')
      const t = new tls.TLSSocket(sock, { isServer: true, key, cert })
      t.on('error', () => {})
      t.on('data', () => t.destroy()) // never completes the Postgres startup
    })
    sock.on('error', () => {})
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as net.AddressInfo
  try {
    const refused = await connectCode(port, pgSslOptions({}))
    assert.match(refused, /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/, `default must reject the untrusted cert, got ${refused}`)
    const opted = await connectCode(port, pgSslOptions({ PGSSL_ALLOW_UNVERIFIED: '1' }))
    assert.doesNotMatch(opted, /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/, `opt-out must pass the TLS layer, got ${opted}`)
    const pinned = await connectCode(port, pgSslOptions({ PG_SSL_CA: cert }))
    assert.doesNotMatch(pinned, /SELF_SIGNED|UNABLE_TO_VERIFY|CERT/, `a pinned CA must pass the TLS layer, got ${pinned}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
})
