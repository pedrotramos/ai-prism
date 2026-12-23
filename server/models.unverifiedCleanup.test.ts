// S-01: the seeded-price cleanup behind GET /api/models is an admin write; it must not run for a request whose identity the
// binding could not verify (the read itself stays allowed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reconcileSeededPrices } from './models.ts'

test('reconcileSeededPrices does nothing for an unverified identity, even for the owner email', async () => {
  const overrides = { 'some-model': { priceIn: 1, priceOut: 2 } }
  const req = { email: 'owner@example.com', token: 'tok', isAdmin: true, identityUnverified: true }
  assert.equal(await reconcileSeededPrices(req, overrides), overrides, 'returned untouched: no database call, no admin check')
})
