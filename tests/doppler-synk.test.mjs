// Selvtest for Doppler-synk-motoren (registerdrevet synk av Supabase Vault/Auth fra Doppler).
// Kjøres med: node --test tests/doppler-synk.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseDopplerRef, validerRegister } from '../scripts/doppler-synk/register.mjs'
import { hentVerdi, prefiks } from '../scripts/doppler-synk/doppler.mjs'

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

// ---------- Doppler-klient ----------

const TOKEN = 'FALSK-TESTTOKEN-skal-aldri-lekke'

test('hentVerdi returnerer computed-verdien', async () => {
  const kall = []
  const fakeFetch = async (url, init) => {
    kall.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ secret: { value: { raw: 'rå', computed: 'beregnet' } } }) }
  }
  const v = await hentVerdi(fakeFetch, TOKEN, 'framtid-crm/prd/WEBHOOK_SECRET')
  assert.equal(v, 'beregnet')
  assert.equal(kall.length, 1)
  const u = new URL(kall[0].url)
  assert.equal(u.origin + u.pathname, 'https://api.doppler.com/v3/configs/config/secret')
  assert.equal(u.searchParams.get('project'), 'framtid-crm')
  assert.equal(u.searchParams.get('config'), 'prd')
  assert.equal(u.searchParams.get('name'), 'WEBHOOK_SECRET')
  assert.equal(kall[0].init.headers.Authorization, `Bearer ${TOKEN}`)
})

test('hentVerdi kaster uten verdi i meldingen ved 404', async () => {
  const fakeFetch = async () => ({ ok: false, status: 404, json: async () => ({ messages: [`Fant ikke ${TOKEN}`] }), text: async () => TOKEN })
  await assert.rejects(
    () => hentVerdi(fakeFetch, TOKEN, 'framtid-crm/prd/MANGLER'),
    (e) => {
      assert.ok(!e.message.includes(TOKEN))
      assert.ok(e.message.includes('404'))
      assert.ok(e.message.includes('framtid-crm/prd/MANGLER'))
      return true
    },
  )
})

test('hentVerdi kaster når svaret mangler computed-verdi', async () => {
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ secret: { value: {} } }) })
  await assert.rejects(() => hentVerdi(fakeFetch, TOKEN, 'a/b/C'), /mangler/)
})

test('hentVerdi lekker ikke svartekst når JSON er ugyldig', async () => {
  const FALSK_VERDI = 'FALSK-HEMMELIGHET-12345'
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError(`Unexpected token ${FALSK_VERDI} in JSON at position 0`)
    },
  })
  await assert.rejects(
    () => hentVerdi(fakeFetch, TOKEN, 'a/b/C'),
    (e) => {
      assert.ok(!e.message.includes(FALSK_VERDI))
      assert.ok(!e.message.includes(TOKEN))
      assert.equal(e.message, 'Doppler-svaret var ikke gyldig JSON for a/b/C')
      assert.equal(e.cause, undefined)
      return true
    },
  )
})

test('prefiks gir 8 hex-tegn', () => {
  const p = prefiks('hemmelig')
  assert.match(p, /^[0-9a-f]{8}$/)
  assert.equal(p, prefiks('hemmelig'))
  assert.notEqual(p, prefiks('hemmelig2'))
  // sha256("abc") starter med ba7816bf
  assert.equal(prefiks('abc'), 'ba7816bf')
})
