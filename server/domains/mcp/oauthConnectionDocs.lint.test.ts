// The old env ring (AI_PRISM_TOKEN_KEYS) is gone (sched-k-secret-scope, design §15.20.4): no operator-facing sample or page may tell anyone to provision it.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const FILES = ['bundle/optional/oauth-connection.yml.example', 'docs/oauth-connection.md', 'docs/pt-BR/oauth-connection.md', 'docs/es/oauth-connection.md']

for (const f of FILES) {
  test(`${f} does not instruct the retired env key ring`, () => {
    const text = readFileSync(f, 'utf8')
    assert.doesNotMatch(text, /AI_PRISM_TOKEN_KEYS|token-keys|token_keys_key|k1:<base64|k1:%s/, f)
    assert.match(text, /schedules\.md/, `${f} points to docs/schedules.md`)
  })
}
