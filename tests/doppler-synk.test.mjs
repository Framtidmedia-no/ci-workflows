// Selvtest for Doppler-synk-motoren (registerdrevet synk av Supabase Vault/Auth fra Doppler).
// Kjøres med: node --test tests/doppler-synk.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseDopplerRef, validerRegister } from '../scripts/doppler-synk/register.mjs'

// ---------- register og validering ----------

const REF = 'abcdefghijklmnopqrst'
const refs = new Set([REF])

function gyldig() {
  return {
    instans: 'framtid',
    doppler_prosjekter: ['framtid-crm'],
    mal: [
      {
        id: 'crm-vault-webhook',
        doppler: 'framtid-crm/prd/WEBHOOK_SECRET',
        paakoblet: true,
        mal: { type: 'vault', ref: REF, navn: 'webhook_secret' },
        verifiser: { type: 'http', url: 'https://example.invalid/api/ping', forvent: [200], bearer_fra_vault: true },
      },
      {
        id: 'crm-auth-smtp',
        doppler: 'framtid-crm/prd/RESEND_API_KEY',
        paakoblet: false,
        mal: { type: 'auth', ref: REF, felt: 'smtp_pass' },
        verifiser: { type: 'auth-epost', service_role: 'framtid-crm/prd/SUPABASE_SERVICE_ROLE_KEY', resend: 'framtid-crm/prd/RESEND_API_KEY' },
      },
    ],
  }
}

test('validerRegister godtar gyldig register', () => {
  assert.deepEqual(validerRegister(gyldig(), refs), { ok: true, feil: [] })
})

test('validerRegister avviser ref utenfor instansens organisasjon', () => {
  const reg = gyldig()
  reg.mal[0].mal.ref = 'zzzzzzzzzzzzzzzzzzzz'
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('zzzzzzzzzzzzzzzzzzzz')))
})

test('validerRegister avviser Doppler-prosjekt utenfor doppler_prosjekter', () => {
  const reg = gyldig()
  reg.mal[0].doppler = 'gange-rolv-catering/prd/X'
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('gange-rolv-catering')))
})

test('validerRegister avviser Doppler-prosjekt utenfor listen i verifiser-ledd', () => {
  const reg = gyldig()
  reg.mal[1].verifiser.resend = 'gange-rolv-catering/prd/RESEND'
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('gange-rolv-catering')))
})

test('validerRegister avviser ukjent auth-felt', () => {
  const reg = gyldig()
  reg.mal[1].mal.felt = 'jwt_secret'
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('jwt_secret')))
})

test('validerRegister avviser duplikat id', () => {
  const reg = gyldig()
  reg.mal[1].id = reg.mal[0].id
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('crm-vault-webhook')))
})

test('validerRegister avviser ukjent instans og ukjent verifiser-type', () => {
  const reg = gyldig()
  reg.instans = 'annet'
  reg.mal[0].verifiser = { type: 'magi' }
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('annet')))
  assert.ok(r.feil.some((f) => f.includes('magi')))
})

test('validerRegister godtar tomt register', () => {
  assert.deepEqual(validerRegister({ instans: 'framtid', doppler_prosjekter: [], mal: [] }, new Set()), { ok: true, feil: [] })
})

test('parseDopplerRef leser prosjekt/config/NAVN', () => {
  assert.deepEqual(parseDopplerRef('framtid-crm/prd/WEBHOOK_SECRET'), { prosjekt: 'framtid-crm', config: 'prd', navn: 'WEBHOOK_SECRET' })
})

test('parseDopplerRef kaster ved manglende ledd', () => {
  assert.throws(() => parseDopplerRef('a/b'))
  assert.throws(() => parseDopplerRef('a/b/'))
  assert.throws(() => parseDopplerRef('a/b/c/d'))
  assert.throws(() => parseDopplerRef(''))
  assert.throws(() => parseDopplerRef(undefined))
})
