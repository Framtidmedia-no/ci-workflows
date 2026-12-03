// Selvtest for Doppler-synk-motoren (registerdrevet synk av Supabase Vault/Auth fra Doppler).
// Kjøres med: node --test tests/doppler-synk.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { parseDopplerRef, validerRegister } from '../scripts/doppler-synk/register.mjs'
import { hentVerdi, prefiks } from '../scripts/doppler-synk/doppler.mjs'
import { vaultLik, vaultSkriv } from '../scripts/doppler-synk/vault.mjs'
import { authSkriv } from '../scripts/doppler-synk/auth.mjs'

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

// ---------- Vault-mål ----------

const VAULT_REF = 'abcdefghijklmnopqrst'
const FALSK_VAULT_VERDI = 'FALSK-VAULT-HEMMELIGHET-987'
const QUERY_URL = `https://api.supabase.com/v1/projects/${VAULT_REF}/database/query`

/** Fake fetch som logger kall og svarer med `svar(sql, nr)` → { status, rader }. Feilsvar ekkoer hele forespørselen. */
function vaultFetch(svar) {
  const kall = []
  const fn = async (url, init) => {
    const body = init?.body ?? ''
    const { query: sql, parameters } = JSON.parse(body)
    kall.push({ url, init, body, sql, parameters })
    const { status = 201, rader = [] } = svar(sql, kall.length)
    const tekst = status >= 400 ? `ERROR: syntax error i ${body}` : JSON.stringify(rader)
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (status >= 400 ? { message: tekst } : rader),
      text: async () => tekst,
    }
  }
  return { fn, kall }
}

test('vaultLik sender bare hash, aldri verdien', async () => {
  const { fn, kall } = vaultFetch(() => ({ rader: [{ lik: true }] }))
  const r = await vaultLik(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI)
  assert.equal(r, 'lik')
  assert.equal(kall.length, 1)
  assert.equal(kall[0].url, QUERY_URL)
  assert.equal(kall[0].init.method, 'POST')
  assert.equal(kall[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.ok(!kall[0].body.includes(FALSK_VAULT_VERDI))
  const hash = createHash('sha256').update(FALSK_VAULT_VERDI).digest('hex')
  assert.ok(kall[0].sql.includes(hash))
  assert.ok(kall[0].sql.includes("'webhook_secret'"))
})

test('vaultLik skiller lik, ulik og mangler', async () => {
  assert.equal(await vaultLik(vaultFetch(() => ({ rader: [{ lik: false }] })).fn, TOKEN, VAULT_REF, 'x', 'v'), 'ulik')
  assert.equal(await vaultLik(vaultFetch(() => ({ rader: [] })).fn, TOKEN, VAULT_REF, 'x', 'v'), 'mangler')
  // NULL-verdi i Vault gir lik = null: regnes som ulik, ikke lik.
  assert.equal(await vaultLik(vaultFetch(() => ({ rader: [{ lik: null }] })).fn, TOKEN, VAULT_REF, 'x', 'v'), 'ulik')
})

test('vaultLik og vaultSkriv avviser ugyldig navn før kall', async () => {
  const { fn, kall } = vaultFetch(() => ({ rader: [] }))
  await assert.rejects(() => vaultLik(fn, TOKEN, VAULT_REF, "x'; drop table y; --", 'v'))
  await assert.rejects(() => vaultSkriv(fn, TOKEN, VAULT_REF, 'Stor_Bokstav', 'v'))
  await assert.rejects(() => vaultSkriv(fn, TOKEN, VAULT_REF, '', 'v'))
  assert.equal(kall.length, 0)
})

test('vaultLik kaster uten svartekst ved feilstatus og ugyldig JSON', async () => {
  const { fn } = vaultFetch(() => ({ status: 500 }))
  await assert.rejects(
    () => vaultLik(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI),
    (e) => {
      assert.ok(e.message.includes('500'))
      assert.ok(e.message.includes(VAULT_REF))
      assert.ok(e.message.includes('webhook_secret'))
      assert.ok(!e.message.includes('syntax error'))
      assert.ok(!e.message.includes(TOKEN))
      return true
    },
  )
  const ugyldig = async () => ({
    ok: true,
    status: 201,
    json: async () => {
      throw new SyntaxError(`Unexpected token ${FALSK_VAULT_VERDI}`)
    },
  })
  await assert.rejects(
    () => vaultLik(ugyldig, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI),
    (e) => {
      assert.ok(!e.message.includes(FALSK_VAULT_VERDI))
      assert.equal(e.cause, undefined)
      return true
    },
  )
})

test('vaultSkriv kaster uten verdi i meldingen', async () => {
  // Første kall (finnes navnet?) svarer ok, skrivingen svarer 400 og ekkoer hele forespørselen.
  const { fn, kall } = vaultFetch((_sql, nr) => (nr === 1 ? { rader: [{ id: '00000000-0000-0000-0000-000000000001' }] } : { status: 400 }))
  await assert.rejects(
    () => vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI),
    (e) => {
      assert.ok(!e.message.includes(FALSK_VAULT_VERDI))
      assert.ok(!e.message.includes(TOKEN))
      assert.ok(e.message.includes('400'))
      assert.ok(e.message.includes(VAULT_REF))
      assert.ok(e.message.includes('webhook_secret'))
      assert.equal(e.cause, undefined)
      return true
    },
  )
  // Verdien ble faktisk sendt i skrivekallet, så testen beviser at ekkoet ble holdt ute.
  assert.ok(kall[1].body.includes(FALSK_VAULT_VERDI))
})

test('vaultSkriv avviser tom verdi', async () => {
  const { fn, kall } = vaultFetch(() => ({ rader: [] }))
  await assert.rejects(() => vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', ''))
  await assert.rejects(() => vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', undefined))
  assert.equal(kall.length, 0)
})

test('vaultSkriv sender verdien som parameter, aldri i SQL-teksten', async () => {
  // Verdi som ville brutt ut av både enkel- og dollar-quoting hvis den ble interpolert.
  const farlig = "x'); drop table y; -- $vs0123456789ab"
  const { fn, kall } = vaultFetch(() => ({ rader: [] }))
  await vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', farlig)
  assert.equal(kall.length, 2)
  for (const k of kall) assert.ok(!k.sql.includes(farlig))
  assert.equal(kall[0].parameters, undefined)
  assert.deepEqual(kall[1].parameters, [farlig])
  assert.ok(kall[1].sql.includes('$1::text'))
})

test('vaultSkriv bruker create_secret når mangler', async () => {
  const { fn, kall } = vaultFetch((_sql, nr) => (nr === 1 ? { rader: [] } : { rader: [{ create_secret: 'uuid' }] }))
  await vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI)
  assert.equal(kall.length, 2)
  assert.ok(!kall[0].body.includes(FALSK_VAULT_VERDI))
  assert.ok(kall[1].sql.includes('vault.create_secret($1::text'))
  assert.ok(!kall[1].sql.includes('update_secret'))
  assert.ok(kall[1].sql.includes("'webhook_secret'"))
  assert.deepEqual(kall[1].parameters, [FALSK_VAULT_VERDI])
})

test('vaultSkriv bruker update_secret når navnet finnes', async () => {
  const { fn, kall } = vaultFetch((_sql, nr) => (nr === 1 ? { rader: [{ id: '00000000-0000-0000-0000-000000000001' }] } : { rader: [{ update_secret: '' }] }))
  await vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI)
  assert.equal(kall.length, 2)
  assert.ok(kall[1].sql.includes('vault.update_secret(id, $1::text)'))
  assert.ok(!kall[1].sql.includes('create_secret'))
  assert.ok(kall[1].sql.includes("name = 'webhook_secret'"))
  assert.deepEqual(kall[1].parameters, [FALSK_VAULT_VERDI])
})

test('vaultSkriv kaster når update ikke treffer noen rad', async () => {
  // Navnet fantes ved oppslaget, men update-spørringen svarer med tom liste (slettet imellom).
  const { fn } = vaultFetch((_sql, nr) => (nr === 1 ? { rader: [{ id: '00000000-0000-0000-0000-000000000001' }] } : { rader: [] }))
  await assert.rejects(
    () => vaultSkriv(fn, TOKEN, VAULT_REF, 'webhook_secret', FALSK_VAULT_VERDI),
    (e) => {
      assert.equal(e.message, `Vault-oppdatering traff ikke webhook_secret i ${VAULT_REF}`)
      return true
    },
  )
})

// ---------- Auth-mål ----------

const AUTH_REF = 'abcdefghijklmnopqrst'
const FALSK_AUTH_VERDI = 'FALSK-AUTH-HEMMELIGHET-654'
const AUTH_URL = `https://api.supabase.com/v1/projects/${AUTH_REF}/config/auth`

/** Fake fetch som husker kallene. `svar` gir { ok, status } (standard 200). */
function authFetch(svar = { ok: true, status: 200 }) {
  const kall = []
  const fn = async (url, init) => {
    kall.push({ url, init })
    return { ...svar, json: async () => ({ lekkasje: FALSK_AUTH_VERDI }), text: async () => FALSK_AUTH_VERDI }
  }
  return { fn, kall }
}

test('authSkriv sender bare valgt felt', async () => {
  for (const felt of ['smtp_pass', 'security_captcha_secret']) {
    const { fn, kall } = authFetch()
    await authSkriv(fn, TOKEN, AUTH_REF, felt, FALSK_AUTH_VERDI)
    assert.equal(kall.length, 1)
    assert.equal(kall[0].url, AUTH_URL)
    assert.equal(kall[0].init.method, 'PATCH')
    assert.equal(kall[0].init.headers.Authorization, `Bearer ${TOKEN}`)
    assert.deepEqual(JSON.parse(kall[0].init.body), { [felt]: FALSK_AUTH_VERDI })
  }
})

test('authSkriv nekter andre felt uten å kalle fetch', async () => {
  const { fn, kall } = authFetch()
  for (const felt of ['site_url', 'security_captcha_enabled', 'SMTP_PASS', '', undefined, 'smtp_pass ']) {
    await assert.rejects(() => authSkriv(fn, TOKEN, AUTH_REF, felt, FALSK_AUTH_VERDI), /Auth-felt/)
  }
  assert.equal(kall.length, 0)
})

test('authSkriv nekter tom eller ikke-tekst verdi uten å kalle fetch', async () => {
  const { fn, kall } = authFetch()
  for (const verdi of ['', undefined, null, 123, {}]) {
    await assert.rejects(() => authSkriv(fn, TOKEN, AUTH_REF, 'smtp_pass', verdi), /Tom verdi/)
  }
  assert.equal(kall.length, 0)
})

test('authSkriv kaster uten verdi eller token i meldingen', async () => {
  const { fn } = authFetch({ ok: false, status: 400 })
  await assert.rejects(
    () => authSkriv(fn, TOKEN, AUTH_REF, 'smtp_pass', FALSK_AUTH_VERDI),
    (e) => {
      assert.equal(e.message, `Supabase svarte 400 for Auth ${AUTH_REF}/smtp_pass`)
      assert.ok(!e.message.includes(FALSK_AUTH_VERDI))
      assert.ok(!e.message.includes(TOKEN))
      assert.equal(e.cause, undefined)
      return true
    },
  )
})

test('authSkriv feiler uten å lekke når fetch selv kaster', async () => {
  const fn = async () => {
    throw new Error(`nettverksfeil med ${FALSK_AUTH_VERDI} og ${TOKEN}`)
  }
  await assert.rejects(
    () => authSkriv(fn, TOKEN, AUTH_REF, 'security_captcha_secret', FALSK_AUTH_VERDI),
    (e) => {
      assert.ok(!e.message.includes(FALSK_AUTH_VERDI))
      assert.ok(!e.message.includes(TOKEN))
      assert.equal(e.cause, undefined)
      return true
    },
  )
})
