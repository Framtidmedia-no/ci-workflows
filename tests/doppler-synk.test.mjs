// Selvtest for Doppler-synk-motoren (registerdrevet synk av Supabase Vault/Auth fra Doppler).
// Kjøres med: node --test tests/doppler-synk.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { parseDopplerRef, validerRegister, ORGANISASJONER, INSTANSER } from '../scripts/doppler-synk/register.mjs'
import { hentVerdi, prefiks } from '../scripts/doppler-synk/doppler.mjs'
import { vaultLik, vaultSkriv } from '../scripts/doppler-synk/vault.mjs'
import { authSkriv } from '../scripts/doppler-synk/auth.mjs'
import { verifiser } from '../scripts/doppler-synk/verifiser.mjs'
import { kjorSynk, formaterLinje, medVern, main, hentRefs } from '../scripts/doppler-synk/synk.mjs'
import { sjekkRegister } from '../scripts/doppler-synk/sjekk-register.mjs'
import { varsle } from '../scripts/doppler-synk/varsle.mjs'

/** Sant når url har nøyaktig dette vertsnavnet (og denne stien, hvis gitt). Aldri prefiks eller delstreng. */
function erUrl(url, vertsnavn, sti) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.hostname === vertsnavn && (sti === undefined || u.pathname === sti)
}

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
        verifiser: { type: 'http', url: `https://${REF}.supabase.co/functions/v1/ping`, forvent: [200], bearer_fra_vault: true },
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

test('validerRegister: captcha-felt krever captcha-verifisering, smtp_pass krever auth-epost', () => {
  // Captcha-secret med http-verifisering ville omgått sperren «verifiser før skriving».
  const reg = gyldig()
  reg.mal[1].mal.felt = 'security_captcha_secret'
  reg.mal[1].verifiser = { type: 'http', url: `https://${REF}.supabase.co/auth/v1/health`, forvent: [200] }
  let r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('security_captcha_secret') && f.includes('captcha')), r.feil.join('|'))

  const reg2 = gyldig()
  reg2.mal[1].verifiser = { type: 'captcha' }
  r = validerRegister(reg2, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('smtp_pass') && f.includes('auth-epost')), r.feil.join('|'))

  // Riktig paring godtas.
  const reg3 = gyldig()
  reg3.mal[1].mal.felt = 'security_captcha_secret'
  reg3.mal[1].verifiser = { type: 'captcha' }
  assert.deepEqual(validerRegister(reg3, refs), { ok: true, feil: [] })
})

test('validerRegister: captcha og auth-epost bare på auth-mål, http bare på vault-mål', () => {
  const reg = gyldig()
  reg.mal[0].verifiser = { type: 'captcha' }
  let r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('captcha') && f.includes('auth')), r.feil.join('|'))

  const reg2 = gyldig()
  reg2.mal[0].verifiser = { ...reg2.mal[1].verifiser }
  r = validerRegister(reg2, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('auth-epost')), r.feil.join('|'))

  const reg3 = gyldig()
  reg3.mal[1].verifiser = { type: 'http', url: `https://${REF}.supabase.co/auth/v1/health`, forvent: [200] }
  r = validerRegister(reg3, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('http') && f.includes('vault')), r.feil.join('|'))
})

test('validerRegister: appens eget domene er lov når secreten tilhører appens Doppler-prosjekt', () => {
  // Framtidmedia.no har selv nøkkelen i miljøet, så /api/synk-helse kan få den som Bearer.
  const reg = gyldig()
  reg.doppler_prosjekter = ['framtid-crm', 'framtidmedia-no']
  reg.mal[0].doppler = 'framtidmedia-no/prd/KONTAKTSKJEMA_DB_NOKKEL'
  reg.mal[0].verifiser.url = 'https://framtidmedia.no/api/synk-helse'
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, true, r.feil.join('|'))
})

test('validerRegister: appdomenet avvises for andre prosjekter og i forfalskede former', () => {
  const annet = gyldig()
  annet.mal[0].verifiser.url = 'https://framtidmedia.no/api/synk-helse'
  assert.equal(validerRegister(annet, refs).ok, false, 'framtid-crm-secret til framtidmedia.no')
  for (const url of [
    'http://framtidmedia.no/api/synk-helse',
    'https://framtidmedia.no:8443/api/synk-helse',
    'https://bruker@framtidmedia.no/api/synk-helse',
    'https://framtidmedia.no.angriper.example/api/synk-helse',
    'https://angriper.framtidmedia.no/api/synk-helse',
    'https://framtidmedia.no./api/synk-helse',
    'https://framtidmedia.no/api/annen-rute',
    'https://framtidmedia.no/api/synk-helse?x=1',
    'https://framtidmedia.no/api/synk-helse#x',
    'https://framtidmedia.no/',
  ]) {
    const reg = gyldig()
    reg.doppler_prosjekter = ['framtid-crm', 'framtidmedia-no']
    reg.mal[0].doppler = 'framtidmedia-no/prd/KONTAKTSKJEMA_DB_NOKKEL'
    reg.mal[0].verifiser.url = url
    const r = validerRegister(reg, refs)
    assert.equal(r.ok, false, url)
    assert.ok(r.feil.some((f) => f.includes('verifiser.url')), `${url}: ${r.feil.join('|')}`)
  }
})

test('validerRegister: appverifisering gjelder bare den eksakte Doppler-refen', () => {
  for (const doppler of [
    'framtidmedia-no/dev/KONTAKTSKJEMA_DB_NOKKEL',
    'framtidmedia-no/prd/SUPABASE_SERVICE_ROLE_KEY',
    '__proto__/prd/KONTAKTSKJEMA_DB_NOKKEL',
    'constructor/prd/KONTAKTSKJEMA_DB_NOKKEL',
  ]) {
    const reg = gyldig()
    reg.doppler_prosjekter = ['framtid-crm', 'framtidmedia-no', '__proto__', 'constructor']
    reg.mal[0].doppler = doppler
    reg.mal[0].verifiser.url = 'https://framtidmedia.no/api/synk-helse'
    const r = validerRegister(reg, refs)
    assert.equal(r.ok, false, doppler)
    assert.ok(r.feil.some((f) => f.includes('verifiser.url')), `${doppler}: ${r.feil.join('|')}`)
  }
})

test('validerRegister: verifiser.url må være https mot <ref>.supabase.co', () => {
  // Verdien sendes som Bearer: en annen vert ville fått secreten.
  for (const url of [
    'https://angriper.example/ping',
    `http://${REF}.supabase.co/functions/v1/ping`,
    `https://${REF}.supabase.co.angriper.example/ping`,
    'https://zzzzzzzzzzzzzzzzzzzz.supabase.co/functions/v1/ping',
    `https://${REF}.supabase.co:8443/functions/v1/ping`,
    `https://bruker@${REF}.supabase.co/functions/v1/ping`,
    'ikke en url',
  ]) {
    const reg = gyldig()
    reg.mal[0].verifiser.url = url
    const r = validerRegister(reg, refs)
    assert.equal(r.ok, false, url)
    assert.ok(r.feil.some((f) => f.includes('verifiser.url')), `${url}: ${r.feil.join('|')}`)
  }
})

test('validerRegister: gr-instans krever gange-rolv-prosjekter, framtid forbyr dem', () => {
  const gr = { instans: 'gr', doppler_prosjekter: ['gange-rolv-catering', 'framtid-crm'], mal: [] }
  let r = validerRegister(gr, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('framtid-crm')), r.feil.join('|'))
  assert.deepEqual(validerRegister({ instans: 'gr', doppler_prosjekter: ['gange-rolv-catering'], mal: [] }, refs), { ok: true, feil: [] })

  const reg = gyldig()
  reg.doppler_prosjekter.push('gange-rolv-catering')
  r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('gange-rolv-catering')), r.feil.join('|'))
})

test('validerRegister: id bare med a-z, 0-9 og bindestrek', () => {
  for (const id of ['Store', 'med mellomrom', 'æøå', 'a_b', 'a/b', '`rm`']) {
    const reg = gyldig()
    reg.mal[0].id = id
    const r = validerRegister(reg, refs)
    assert.equal(r.ok, false, id)
  }
})

test('sjekkRegister validerer registeret strukturelt med refs fra registeret selv', () => {
  assert.deepEqual(sjekkRegister({ instans: 'framtid', doppler_prosjekter: [], mal: [] }), { ok: true, feil: [] })
  assert.deepEqual(sjekkRegister(gyldig()), { ok: true, feil: [] })
  const reg = gyldig()
  reg.mal[1].verifiser = { type: 'captcha' }
  assert.equal(sjekkRegister(reg).ok, false)
  // Refs som ikke har Supabase-form godtas ikke bare fordi de står i registeret.
  const reg2 = gyldig()
  reg2.mal[0].mal.ref = 'IKKE-EN-REF'
  reg2.mal[0].verifiser.url = 'https://IKKE-EN-REF.supabase.co/x'
  assert.equal(sjekkRegister(reg2).ok, false)
  assert.equal(sjekkRegister(null).ok, false)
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
    return { ok: true, status: 200, json: async () => ({ success: true, name: 'NAVN', value: { raw: 'rå', computed: 'beregnet' } }) }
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
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, name: 'NAVN', value: {} }) })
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

// ---------- Verifiseringer ----------

const V_REF = 'abcdefghijklmnopqrst'
const V_VERDI = 'FALSK-VERIFISER-VERDI-777'
const V_SERVICE_ROLE = 'FALSK-SERVICE-ROLE-888'
const V_RESEND = 'FALSK-RESEND-NOKKEL-999'
const V_BRUKER_ID = '11111111-2222-3333-4444-555555555555'
const HEMMELIGE = [V_VERDI, V_SERVICE_ROLE, V_RESEND, TOKEN]

/** Sjekker at detalj ikke inneholder noen av de falske hemmelighetene. */
function utenLekkasje(r) {
  for (const h of HEMMELIGE) assert.ok(!r.detalj.includes(h), `detalj lekker ${h}`)
}

/** Falsk klokke: sov flytter tiden fram i stedet for å vente. */
function falskKlokke() {
  let t = 1_700_000_000_000
  return { naa: () => t, sov: async (ms) => { t += ms } }
}

const httpMal = (forvent, bearer = false) => ({
  id: 'crm-webhook',
  mal: { type: 'vault', ref: V_REF, navn: 'webhook' },
  verifiser: { type: 'http', url: 'https://eksempel.test/api/ping', forvent, bearer_fra_vault: bearer },
})

test('http ok ved 200', async () => {
  const kall = []
  const fn = async (url, init) => {
    kall.push({ url, init })
    return { ok: true, status: 200, text: async () => V_VERDI }
  }
  const r = await verifiser(fn, httpMal([200], true), { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, true)
  assert.match(r.detalj, /200/)
  assert.equal(kall[0].url, 'https://eksempel.test/api/ping')
  assert.equal(kall[0].init.headers.Authorization, `Bearer ${V_VERDI}`)
  utenLekkasje(r)
})

test('http sender ikke Bearer uten bearer_fra_vault', async () => {
  const kall = []
  const fn = async (url, init) => {
    kall.push({ url, init })
    return { ok: true, status: 200 }
  }
  await verifiser(fn, httpMal([200]), { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(kall[0].init.headers?.Authorization, undefined)
})

test('http feiler ved 401 selv om 401 står i forvent', async () => {
  const fn = async () => ({ ok: false, status: 401 })
  const r = await verifiser(fn, httpMal([200, 401], true), { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, false)
  assert.match(r.detalj, /401/)
  utenLekkasje(r)
})

test('http feiler ved status utenfor forvent og når fetch kaster', async () => {
  const r1 = await verifiser(async () => ({ ok: false, status: 500 }), httpMal([200]), { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r1.ok, false)
  assert.match(r1.detalj, /500/)
  const r2 = await verifiser(
    async () => {
      throw new Error(`nett nede ${V_VERDI}`)
    },
    httpMal([200], true),
    { verdi: V_VERDI, dopplerToken: TOKEN },
  )
  assert.equal(r2.ok, false)
  utenLekkasje(r2)
})

const authEpostMal = {
  id: 'catering-smtp',
  mal: { type: 'auth', ref: V_REF, felt: 'smtp_pass' },
  verifiser: { type: 'auth-epost', service_role: 'gr-catering/prd/SERVICE_ROLE', resend: 'gr-catering/prd/RESEND_KEY' },
}

/**
 * Fake fetch for auth-epost. `resendSvar(adresse, n)` gir last_event for n-te poll (null = ikke funnet ennå).
 * `invite`/`slett` gir status for de to Supabase-kallene.
 */
function authEpostFetch({ resendSvar, invite = 200, slett = 200, toForm = (a) => a, rydd = () => ({ status: 200, rader: [{ totalt: 1, slettet: 1 }] }) }) {
  const kall = []
  let adresse
  let polls = 0
  const fn = async (url, init = {}) => {
    kall.push({ url, init })
    const u = new URL(url)
    // Opprydding av testrader som triggerne lager (verifiser.rydd), via Management API.
    if (u.hostname === 'api.supabase.com' && u.pathname.endsWith('/database/query')) {
      const { query, parameters } = JSON.parse(init.body)
      const svar = rydd(query, parameters)
      return { ok: svar.status < 300, status: svar.status, json: async () => svar.rader ?? { message: `${query} ${V_SERVICE_ROLE}` } }
    }
    if (u.hostname === 'api.doppler.com') {
      const navn = u.searchParams.get('name')
      const verdi = navn === 'SERVICE_ROLE' ? V_SERVICE_ROLE : V_RESEND
      return { ok: true, status: 200, json: async () => ({ success: true, name: 'NAVN', value: { computed: verdi } }) }
    }
    if (u.pathname === '/auth/v1/invite') {
      adresse = JSON.parse(init.body).email
      // Supabase gir bare bruker-id ved suksess; feilsvar har kode og melding.
      const svar = invite < 300 ? { id: V_BRUKER_ID, email: adresse } : { code: invite, msg: 'feil' }
      return { ok: invite < 300, status: invite, json: async () => svar }
    }
    if (u.pathname.startsWith('/auth/v1/admin/users/')) {
      return { ok: slett < 300, status: slett, json: async () => ({}) }
    }
    if (u.hostname === 'api.resend.com') {
      polls += 1
      const ev = resendSvar(adresse, polls)
      const data = [{ id: 'annen', to: ['noen@eksempel.test'], last_event: 'delivered' }]
      if (ev) data.push({ id: 'e-1', to: [toForm(adresse)], last_event: ev, html: V_VERDI })
      return { ok: true, status: 200, json: async () => ({ data }) }
    }
    throw new Error(`uventet url ${url}`)
  }
  return { fn, kall, adresse: () => adresse }
}

const authCtx = (klokke, venteMs) => ({
  verdi: V_VERDI,
  dopplerToken: TOKEN,
  venteMs,
  intervallMs: 5,
  naa: klokke.naa,
  sov: klokke.sov,
})

test('auth-epost ok når Resend sier delivered', async () => {
  const f = authEpostFetch({ resendSvar: (_a, n) => (n < 3 ? (n === 1 ? null : 'sent') : 'delivered') })
  const r = await verifiser(f.fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r.ok, true, r.detalj)
  assert.match(f.adresse(), /^delivered\+synk-catering-smtp-\d+@resend\.dev$/)

  const invite = f.kall.find((k) => k.url === `https://${V_REF}.supabase.co/auth/v1/invite`)
  assert.equal(invite.init.method, 'POST')
  assert.equal(invite.init.headers.apikey, V_SERVICE_ROLE)
  assert.equal(invite.init.headers.Authorization, `Bearer ${V_SERVICE_ROLE}`)

  const resend = f.kall.find((k) => erUrl(k.url, 'api.resend.com', '/emails'))
  assert.equal(resend.init.headers.Authorization, `Bearer ${V_RESEND}`)

  const slett = f.kall.filter((k) => k.init.method === 'DELETE')
  assert.equal(slett.length, 1)
  assert.equal(slett[0].url, `https://${V_REF}.supabase.co/auth/v1/admin/users/${V_BRUKER_ID}`)
  assert.equal(slett[0].init.headers.Authorization, `Bearer ${V_SERVICE_ROLE}`)
  utenLekkasje(r)
})

test('auth-epost feiler ved bounced', async () => {
  const f = authEpostFetch({ resendSvar: () => 'bounced' })
  const r = await verifiser(f.fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /bounced/)
  utenLekkasje(r)
})

test('auth-epost feiler ved tidsavbrudd', async () => {
  const f = authEpostFetch({ resendSvar: () => 'sent' })
  const r = await verifiser(f.fn, authEpostMal, authCtx(falskKlokke(), 50))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /50 ms/)
  // Med 5 ms intervall og 50 ms frist blir det et endelig antall polls, ikke heng.
  const polls = f.kall.filter((k) => erUrl(k.url, 'api.resend.com')).length
  assert.ok(polls >= 2 && polls <= 12, `polls: ${polls}`)
  utenLekkasje(r)
})

test('auth-epost sletter testbruker også ved feil', async () => {
  for (const resendSvar of [() => 'bounced', () => null]) {
    const f = authEpostFetch({ resendSvar })
    const r = await verifiser(f.fn, authEpostMal, authCtx(falskKlokke(), 50))
    assert.equal(r.ok, false)
    const slett = f.kall.filter((k) => k.init.method === 'DELETE')
    assert.equal(slett.length, 1)
    assert.ok(slett[0].url.endsWith(`/auth/v1/admin/users/${V_BRUKER_ID}`))
  }
  // Resend-kallet kaster: slettingen skjer likevel.
  const f = authEpostFetch({ resendSvar: () => 'sent' })
  const kastende = async (url, init) => {
    if (erUrl(url, 'api.resend.com')) throw new Error(`nett ${V_RESEND}`)
    return f.fn(url, init)
  }
  const r = await verifiser(kastende, authEpostMal, authCtx(falskKlokke(), 50))
  assert.equal(r.ok, false)
  assert.equal(f.kall.filter((k) => k.init.method === 'DELETE').length, 1)
  utenLekkasje(r)
})

test('auth-epost sletter ikke når invite feiler, og feiler når sletting feiler', async () => {
  const f1 = authEpostFetch({ resendSvar: () => 'delivered', invite: 422 })
  const r1 = await verifiser(f1.fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r1.ok, false)
  assert.match(r1.detalj, /422/)
  assert.equal(f1.kall.filter((k) => k.init.method === 'DELETE').length, 0)
  utenLekkasje(r1)

  const f2 = authEpostFetch({ resendSvar: () => 'delivered', slett: 500 })
  const r2 = await verifiser(f2.fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r2.ok, false)
  assert.match(r2.detalj, /ikke slettet/)
  utenLekkasje(r2)
})

const captchaMal = { id: 'catering-captcha', mal: { type: 'auth', ref: V_REF, felt: 'security_captcha_secret' }, verifiser: { type: 'captcha' } }

function captchaFetch(koder, status = 200) {
  const kall = []
  const fn = async (url, init) => {
    kall.push({ url, init })
    return { ok: status < 300, status, json: async () => ({ success: false, 'error-codes': koder }) }
  }
  return { fn, kall }
}

test('captcha ok ved invalid-input-response', async () => {
  const { fn, kall } = captchaFetch(['invalid-input-response'])
  const r = await verifiser(fn, captchaMal, { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, true, r.detalj)
  assert.equal(kall[0].url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
  assert.equal(kall[0].init.method, 'POST')
  const body = new URLSearchParams(kall[0].init.body.toString())
  assert.equal(body.get('secret'), V_VERDI)
  assert.equal(body.get('response'), 'ugyldig')
  utenLekkasje(r)
})

test('captcha feiler ved invalid-input-secret', async () => {
  const { fn } = captchaFetch(['invalid-input-secret', 'invalid-input-response'])
  const r = await verifiser(fn, captchaMal, { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, false)
  assert.match(r.detalj, /invalid-input-secret/)
  utenLekkasje(r)
})

test('captcha feiler ved ugyldig JSON uten å lekke', async () => {
  const fn = async () => ({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError(`Unexpected token in ${V_VERDI}`)
    },
  })
  const r = await verifiser(fn, captchaMal, { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, false)
  utenLekkasje(r)
})

// ---------- Verifiseringer: fix-runde 1 ----------

test('auth-epost avslutter med venteMs og intervallMs som NaN', async () => {
  const f = authEpostFetch({ resendSvar: () => 'sent' })
  const klokke = falskKlokke()
  const ctx = { ...authCtx(klokke), venteMs: NaN, intervallMs: NaN }
  const r = await verifiser(f.fn, authEpostMal, ctx)
  assert.equal(r.ok, false)
  // Standardverdiene brukes: 120 000 ms frist, 5 000 ms intervall.
  assert.match(r.detalj, /120000 ms/)
  const polls = f.kall.filter((k) => erUrl(k.url, 'api.resend.com')).length
  assert.ok(polls > 1 && polls <= 30, `polls: ${polls}`)
  assert.equal(f.kall.filter((k) => k.init.method === 'DELETE').length, 1)
})

test('auth-epost avslutter også med ugyldige tall som 0, -1 og Infinity', async () => {
  for (const [venteMs, intervallMs] of [[0, 0], [-1, -1], [Infinity, Infinity], ['50', '5']]) {
    const f = authEpostFetch({ resendSvar: () => 'sent' })
    const r = await verifiser(f.fn, authEpostMal, { ...authCtx(falskKlokke()), venteMs, intervallMs })
    assert.equal(r.ok, false)
    assert.match(r.detalj, /120000 ms/)
  }
})

test('hentVerdi lekker ikke når fetch kaster med token i meldingen', async () => {
  const fn = async () => {
    throw new Error(`ECONNRESET Authorization: Bearer ${TOKEN}`)
  }
  await assert.rejects(
    () => hentVerdi(fn, TOKEN, 'framtid-crm/prd/WEBHOOK_SECRET'),
    (e) => {
      assert.equal(e.message, 'Doppler-kall feilet for framtid-crm/prd/WEBHOOK_SECRET')
      assert.ok(!e.message.includes(TOKEN))
      assert.equal(e.cause, undefined)
      return true
    },
  )
  // Samme feil gjennom auth-epost: detalj får bare den faste meldingen.
  const r = await verifiser(fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /Doppler-kall feilet for gr-catering\/prd\/SERVICE_ROLE/)
  utenLekkasje(r)
})

test('auth-epost viser mulig gjenglemt testbruker når invite-kallet kaster', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered' })
  const kastende = async (url, init) => {
    if (url.endsWith('/auth/v1/invite')) {
      f.fn(url, init) // registrerer adressen i fakeen
      throw new Error(`socket hang up ${V_SERVICE_ROLE}`)
    }
    return f.fn(url, init)
  }
  const r = await verifiser(kastende, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.ok(r.detalj.includes(`mulig gjenglemt testbruker ${f.adresse()}`), r.detalj)
  assert.equal(f.kall.filter((k) => k.init.method === 'DELETE').length, 0)
  utenLekkasje(r)
})

test('auth-epost bruker små bokstaver i adressen og matcher Resend uansett store/små', async () => {
  const mal = { ...authEpostMal, id: 'Catering-SMTP' }
  const f = authEpostFetch({ resendSvar: () => 'delivered', toForm: (a) => a.toUpperCase() })
  const r = await verifiser(f.fn, mal, authCtx(falskKlokke()))
  assert.equal(r.ok, true, r.detalj)
  assert.match(f.adresse(), /^delivered\+synk-catering-smtp-\d+@resend\.dev$/)
})

test('captcha avviser Cloudflare test-secrets uten å kalle fetch', async () => {
  for (const verdi of ['1x0000000000000000000000000000000AA', '2x0000000000000000000000000000000AA', '3x0000000000000000000000000000000AA']) {
    const { fn, kall } = captchaFetch(['invalid-input-response'])
    const r = await verifiser(fn, captchaMal, { verdi, dopplerToken: TOKEN })
    assert.equal(r.ok, false)
    assert.equal(r.detalj, 'Cloudflare test-secret')
    assert.equal(kall.length, 0)
  }
})

test('http gir ok:false når forvent ikke er en liste', async () => {
  const mal = httpMal(undefined)
  const r = await verifiser(async () => ({ ok: true, status: 200 }), mal, { verdi: V_VERDI, dopplerToken: TOKEN })
  assert.equal(r.ok, false)
  assert.match(r.detalj, /forvent/)
})

// ---------- Verifiseringer: carry fra Task 5 ----------

test('auth-epost: invite 5xx uten bruker-id nevner mulig gjenglemt testbruker', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered', invite: 503 })
  const r = await verifiser(f.fn, authEpostMal, authCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /503/)
  assert.ok(r.detalj.includes(`mulig gjenglemt testbruker ${f.adresse()}`), r.detalj)
  utenLekkasje(r)

  // 4xx betyr at brukeren ikke ble opprettet: ingen gjenglemt-tekst.
  const f4 = authEpostFetch({ resendSvar: () => 'delivered', invite: 422 })
  const r4 = await verifiser(f4.fn, authEpostMal, authCtx(falskKlokke()))
  assert.ok(!r4.detalj.includes('gjenglemt'), r4.detalj)
})

// ---------- Orkestrering og varsling ----------

const S_REF = 'zxcrpsvvssdjrkwbyefs'
const S_VERDI = 'FALSK-SYNK-VERDI-4242'
const S_SB_TOKEN = 'FALSK-SUPABASE-BOT-TOKEN-1313'
const S_SLACK = 'https://slack.eksempel.test/webhook/FALSKSLACKHEMMELIG'
const S_KUMA = 'https://uptime.eksempel.test/api/push/FALSKKUMAHEMMELIG'
const S_HEMMELIGE = [S_VERDI, S_SB_TOKEN, TOKEN, 'FALSKKUMAHEMMELIG', 'FALSKSLACKHEMMELIG']
const S_TOKENS = { doppler: TOKEN, supabase: S_SB_TOKEN }

const vaultMal = (id, over = {}) => ({
  id,
  doppler: `gange-rolv-catering/prd/${id.toUpperCase().replaceAll('-', '_')}`,
  paakoblet: true,
  mal: { type: 'vault', ref: S_REF, navn: id.replaceAll('-', '_') },
  verifiser: { type: 'http', url: `https://${S_REF}.supabase.co/functions/v1/${id}`, forvent: [200], bearer_fra_vault: true },
  ...over,
})
const authSmtpMal = (over = {}) => ({
  id: 'catering-smtp',
  doppler: 'gange-rolv-catering/prd/RESEND_API_KEY',
  paakoblet: true,
  mal: { type: 'auth', ref: S_REF, felt: 'smtp_pass' },
  verifiser: { type: 'http', url: `https://${S_REF}.supabase.co/auth/v1/health`, forvent: [200] },
  ...over,
})
const authCaptchaMal = (over = {}) => ({
  id: 'catering-captcha',
  doppler: 'gange-rolv-catering/prd/TURNSTILE_SECRET',
  paakoblet: true,
  mal: { type: 'auth', ref: S_REF, felt: 'security_captcha_secret' },
  verifiser: { type: 'captcha' },
  ...over,
})
const register = (mal) => ({ instans: 'gr', doppler_prosjekter: ['gange-rolv-catering'], mal })

/**
 * Falsk verden for hele løpet. `vault[navn]` = 'lik' | 'ulik' | 'mangler'. `http[sti]` = status.
 * `kast` = id-er der Doppler-hentingen kaster. Alle kall logges som { hva, url, init }.
 */
function synkVerden({ vault = {}, http = {}, turnstile = ['invalid-input-response'], kast = new Set(), projects = [S_REF], projectsStatus = 200, authStatus = 200 } = {}) {
  const kall = []
  const fn = async (url, init = {}) => {
    const u = new URL(url)
    const logg = (hva) => kall.push({ hva, url, init })
    if (u.hostname === 'api.doppler.com') {
      logg('doppler')
      const navn = u.searchParams.get('name')
      if ([...kast].some((id) => id.toUpperCase().replaceAll('-', '_') === navn)) throw new Error(`nett nede ${S_VERDI}`)
      return { ok: true, status: 200, json: async () => ({ success: true, name: 'NAVN', value: { computed: S_VERDI } }) }
    }
    // Scopede org-tokens: refs hentes fra organisasjonens prosjektliste, paginert med limit/offset.
    if (u.hostname === 'api.supabase.com' && /^\/v1\/organizations\/[^/]+\/projects$/.test(u.pathname)) {
      logg('projects')
      if (projectsStatus !== 200) return { ok: false, status: projectsStatus, json: async () => ({ message: S_SB_TOKEN }) }
      const limit = Number(u.searchParams.get('limit') ?? 100)
      const offset = Number(u.searchParams.get('offset') ?? 0)
      const side = projects.slice(offset, offset + limit).map((ref) => ({ ref, name: 'x', is_branch: false, status: 'ACTIVE_HEALTHY' }))
      return { ok: true, status: 200, json: async () => ({ pagination: { count: projects.length, limit, offset }, projects: side }) }
    }
    if (u.hostname === 'api.supabase.com' && u.pathname.endsWith('/database/query')) {
      const { query } = JSON.parse(init.body)
      // Navnet står som `name = 'x'`, eller som andre argument til create_secret.
      const navn = (/name = '([a-z0-9_]+)'/.exec(query) ?? /create_secret\(\$1::text, '([a-z0-9_]+)'\)/.exec(query))?.[1]
      const tilstand = vault[navn] ?? 'lik'
      if (query.includes(' as lik ')) {
        logg(`vaultLik:${navn}`)
        return { ok: true, status: 200, json: async () => (tilstand === 'mangler' ? [] : [{ lik: tilstand === 'lik' }]) }
      }
      if (query.startsWith('select id from vault.secrets')) {
        logg(`vaultFinnes:${navn}`)
        return { ok: true, status: 200, json: async () => (tilstand === 'mangler' ? [] : [{ id: 'x' }]) }
      }
      logg(`vaultSkriv:${navn}`)
      return { ok: true, status: 200, json: async () => [{}] }
    }
    if (u.hostname === 'api.supabase.com' && u.pathname.endsWith('/config/auth')) {
      logg(`authSkriv:${Object.keys(JSON.parse(init.body))[0]}`)
      return { ok: authStatus < 300, status: authStatus, json: async () => ({}) }
    }
    if (u.hostname === 'challenges.cloudflare.com') {
      logg('turnstile')
      return { ok: true, status: 200, json: async () => ({ success: false, 'error-codes': turnstile }) }
    }
    if (u.hostname === `${S_REF}.supabase.co`) {
      logg(`verifiser:${u.pathname}`)
      const status = http[u.pathname] ?? 200
      return { ok: status < 300, status }
    }
    if (u.hostname === 'slack.eksempel.test') {
      logg('slack')
      return { ok: true, status: 200, text: async () => 'ok' }
    }
    if (u.hostname === 'uptime.eksempel.test') {
      logg('kuma')
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    throw new Error(`uventet url ${url}`)
  }
  const hva = () => kall.map((k) => k.hva)
  const skrivinger = () => hva().filter((h) => h.startsWith('vaultSkriv') || h.startsWith('authSkriv'))
  return { fn, kall, hva, skrivinger }
}

const synkOpts = (over = {}) => ({ modus: 'synk', utlostAvEndring: false, tokens: S_TOKENS, ...over })

function utenSynkLekkasje(tekst) {
  for (const h of S_HEMMELIGE) assert.ok(!tekst.includes(h), `lekker ${h}`)
}

test('kjorSynk skriver ikke når paakoblet er false', async () => {
  const w = synkVerden({ vault: { a: 'ulik', b: 'mangler' } })
  const reg = register([
    vaultMal('a', { paakoblet: false }),
    vaultMal('b', { paakoblet: false }),
    authSmtpMal({ paakoblet: false }),
    authCaptchaMal({ paakoblet: false }),
  ])
  const res = await kjorSynk(w.fn, reg, synkOpts({ utlostAvEndring: true }))
  assert.deepEqual(w.skrivinger(), [])
  assert.equal(res.length, 4)
  // Verifiseringen kjøres likevel, og ulik uten påkobling er ikke FEIL.
  assert.ok(w.hva().includes('verifiser:/functions/v1/a'))
  assert.ok(w.hva().includes('turnstile'))
  for (const r of res) {
    assert.equal(r.status, 'verifisert', `${r.id}: ${r.detalj}`)
    assert.match(r.detalj, /ikke skrevet \(ikke påkoblet\)/)
  }
  assert.match(res[0].detalj, /^ulik Doppler, ikke skrevet \(ikke påkoblet\)/)
  assert.match(res[1].detalj, /^mangler i Vault, ikke skrevet \(ikke påkoblet\)/)

  // bare_verifiser skriver heller aldri, selv påkoblet og utløst av endring.
  const w2 = synkVerden({ vault: { a: 'ulik' } })
  await kjorSynk(w2.fn, register([vaultMal('a'), authSmtpMal(), authCaptchaMal()]), synkOpts({ modus: 'bare_verifiser', utlostAvEndring: true }))
  assert.deepEqual(w2.skrivinger(), [])
})

test('kjorSynk skriver ved ulik og verifiserer etterpå', async () => {
  const w = synkVerden({ vault: { a: 'ulik', b: 'lik', c: 'mangler' } })
  const res = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b'), vaultMal('c')]), synkOpts())
  const h = w.hva()
  assert.ok(h.indexOf('vaultSkriv:a') > -1)
  assert.ok(h.indexOf('verifiser:/functions/v1/a') > h.indexOf('vaultSkriv:a'), 'verifisering etter skriving')
  assert.ok(!h.includes('vaultSkriv:b'), 'lik skal ikke skrives')
  assert.ok(h.includes('vaultSkriv:c'), 'mangler skal opprettes')
  const [a, b, c] = res
  assert.deepEqual([a.status, a.steg], ['skrev', 'verifiser'])
  assert.deepEqual([b.status, b.steg], ['lik', 'verifiser'])
  assert.equal(c.status, 'skrev')
  assert.equal(a.id, 'a')
  assert.equal(a.ref, S_REF)
  assert.equal(a.mal, 'vault:a')

  // Verifisering som feiler etter skriving gir FEIL i steg verifiser.
  const w2 = synkVerden({ vault: { a: 'ulik' }, http: { '/functions/v1/a': 401 } })
  const [r2] = await kjorSynk(w2.fn, register([vaultMal('a')]), synkOpts())
  assert.deepEqual([r2.status, r2.steg], ['FEIL', 'verifiser'])
})

test('kjorSynk kjører auth etter vault', async () => {
  const w = synkVerden({ vault: { a: 'ulik', b: 'ulik' } })
  // Auth står først i registeret, men skal kjøres sist.
  const res = await kjorSynk(w.fn, register([authSmtpMal(), vaultMal('a'), authCaptchaMal(), vaultMal('b')]), synkOpts({ utlostAvEndring: true }))
  const h = w.hva()
  const sisteVault = Math.max(h.lastIndexOf('verifiser:/functions/v1/a'), h.lastIndexOf('verifiser:/functions/v1/b'))
  const forsteAuth = h.findIndex((x) => x.startsWith('authSkriv') || x === 'turnstile' || x === 'verifiser:/auth/v1/health')
  assert.ok(sisteVault > -1 && forsteAuth > sisteVault, `rekkefølge: ${h.join(' ')}`)
  assert.deepEqual(res.map((r) => r.id), ['a', 'b', 'catering-smtp', 'catering-captcha'])
  assert.deepEqual(w.skrivinger().filter((s) => s.startsWith('auth')), ['authSkriv:smtp_pass', 'authSkriv:security_captcha_secret'])
})

test('kjorSynk skriver ikke auth uten utlostAvEndring', async () => {
  const w = synkVerden()
  const res = await kjorSynk(w.fn, register([authSmtpMal(), authCaptchaMal()]), synkOpts({ utlostAvEndring: false }))
  assert.deepEqual(w.skrivinger(), [])
  // Verifiseringen kjøres fortsatt (nattlig).
  assert.deepEqual(res.map((r) => r.status), ['verifisert', 'verifisert'])
})

test('kjorSynk: captcha verifiseres før skriving, og skrives ikke når verifiseringen feiler', async () => {
  const w = synkVerden()
  await kjorSynk(w.fn, register([authCaptchaMal()]), synkOpts({ utlostAvEndring: true }))
  assert.ok(w.hva().indexOf('turnstile') > -1)
  assert.ok(w.hva().indexOf('turnstile') < w.hva().indexOf('authSkriv:security_captcha_secret'))

  const w2 = synkVerden({ turnstile: ['invalid-input-secret'] })
  const [r] = await kjorSynk(w2.fn, register([authCaptchaMal()]), synkOpts({ utlostAvEndring: true }))
  assert.deepEqual(w2.skrivinger(), [])
  assert.deepEqual([r.status, r.steg], ['FEIL', 'verifiser'])
  assert.match(r.detalj, /ikke skrevet/)
})

test('kjorSynk fortsetter etter at ett mål kaster', async () => {
  const w = synkVerden({ vault: { b: 'ulik' }, kast: new Set(['a']) })
  const res = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b'), authSmtpMal()]), synkOpts({ utlostAvEndring: true }))
  assert.equal(res.length, 3)
  assert.deepEqual([res[0].status, res[0].steg], ['FEIL', 'hent'])
  assert.equal(res[1].status, 'skrev')
  assert.equal(res[2].status, 'skrev')
  for (const r of res) utenSynkLekkasje(r.detalj)
})

test('kjorSynk filtrerer på id eller ref', async () => {
  const w = synkVerden()
  const res = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b')]), synkOpts({ filter: 'b' }))
  assert.deepEqual(res.map((r) => r.id), ['b'])
  const res2 = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b')]), synkOpts({ filter: S_REF }))
  assert.deepEqual(res2.map((r) => r.id), ['a', 'b'])
})

test('formaterLinje viser ref-prefiks, mål, steg og status', () => {
  const linje = formaterLinje({ id: 'a', ref: S_REF, mal: 'vault:edge_service_key', steg: 'verifiser', status: 'lik', detalj: 'lik Doppler, verifisert 200' })
  assert.match(linje, /zxcrps…/)
  assert.match(linje, /vault:edge_service_key/)
  assert.match(linje, /verifiser/)
  assert.match(linje, /lik Doppler, verifisert 200/)
})

test('varsle sender down til Kuma når én feilet', async () => {
  const w = synkVerden()
  const res = [
    { id: 'a', ref: S_REF, mal: 'vault:a', steg: 'verifiser', status: 'lik', detalj: 'ok' },
    { id: 'b', ref: S_REF, mal: 'vault:b', steg: 'skriv', status: 'FEIL', detalj: 'Supabase svarte 500' },
  ]
  await varsle(w.fn, res, { slackUrl: S_SLACK, kumaPushUrl: S_KUMA })
  const slack = w.kall.filter((k) => k.hva === 'slack')
  assert.equal(slack.length, 1)
  const tekst = JSON.parse(slack[0].init.body).text
  assert.match(tekst, /vault:b/)
  assert.match(tekst, /skriv/)
  const kuma = w.kall.filter((k) => k.hva === 'kuma')
  assert.equal(kuma.length, 1)
  const ku = new URL(kuma[0].url)
  assert.equal(ku.searchParams.get('status'), 'down')
  assert.match(ku.searchParams.get('msg'), /1/)
  assert.equal(ku.pathname, '/api/push/FALSKKUMAHEMMELIG')

  // Alt grønt: ingen Slack, Kuma up.
  const w2 = synkVerden()
  await varsle(w2.fn, [res[0]], { slackUrl: S_SLACK, kumaPushUrl: S_KUMA })
  assert.equal(w2.kall.filter((k) => k.hva === 'slack').length, 0)
  assert.equal(new URL(w2.kall.find((k) => k.hva === 'kuma').url).searchParams.get('status'), 'up')
})

test('varsle kaster fast tekst uten URL når Slack feiler, men pusher Kuma likevel', async () => {
  const kall = []
  const fn = async (url) => {
    kall.push(url)
    if (erUrl(url, 'slack.eksempel.test')) throw new Error(`nede ${S_SLACK}`)
    return { ok: true, status: 200 }
  }
  const feil = [{ id: 'b', ref: S_REF, mal: 'vault:b', steg: 'skriv', status: 'FEIL', detalj: 'x' }]
  await assert.rejects(varsle(fn, feil, { slackUrl: S_SLACK, kumaPushUrl: S_KUMA }), (e) => {
    utenSynkLekkasje(e.message)
    return /Slack/.test(e.message)
  })
  assert.ok(kall.some((u) => erUrl(u, 'uptime.eksempel.test')))
})

test('medVern: alle kall får tidsavbrudd og redirect:error', async () => {
  const sett = []
  const vernet = medVern(async (url, init) => {
    sett.push(init)
    return { ok: true, status: 200 }
  })
  await vernet('https://eksempel.test/a', { method: 'POST', headers: { a: 'b' } })
  assert.equal(sett[0].redirect, 'error')
  assert.ok(sett[0].signal instanceof AbortSignal)
  assert.equal(sett[0].method, 'POST')
})

test('medVern avbryter et kall som henger, og følger ikke redirect (ekte fetch mot lokal server)', async () => {
  const { createServer } = await import('node:http')
  let maaletTruffet = false
  const server = createServer((req, res) => {
    if (req.url === '/henger') return // svarer aldri
    if (req.url === '/omdiriger') {
      res.writeHead(302, { Location: '/maal' })
      return res.end()
    }
    if (req.url === '/maal') maaletTruffet = true
    res.end('ok')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const vernet = medVern(fetch, { timeoutMs: 100 })
    const start = Date.now()
    await assert.rejects(vernet(`${base}/henger`), (e) => /tidsavbrudd/.test(e.message))
    assert.ok(Date.now() - start < 5_000)
    await assert.rejects(vernet(`${base}/omdiriger`), (e) => /omdirigering|nettverk/.test(e.message))
    assert.equal(maaletTruffet, false, 'redirect skal ikke følges')
  } finally {
    server.closeAllConnections()
    await new Promise((r) => server.close(r))
  }
})

/** Kjører main med falsk verden og fanger stdout/stderr. */
async function kjorMain(w, args, { register: reg, env = {}, lesFeil = false } = {}) {
  const ut = []
  const feil = []
  const kode = await main(args, {
    env: { DOPPLER_TOKEN: TOKEN, SUPABASE_BOT_TOKEN: S_SB_TOKEN, SLACK_WEBHOOK_URL: S_SLACK, KUMA_PUSH_URL: S_KUMA, ...env },
    fetch: w.fn,
    lesFil: async () => {
      if (lesFeil) throw new Error('ENOENT')
      return JSON.stringify(reg)
    },
    ut: (s) => ut.push(s),
    feil: (s) => feil.push(s),
  })
  return { kode, ut: ut.join('\n'), feil: feil.join('\n') }
}

test('ingen verdi i noen formatert linje', async () => {
  const w = synkVerden({ vault: { a: 'ulik', b: 'lik' }, http: { '/functions/v1/b': 500 }, kast: new Set(['c']) })
  const reg = register([vaultMal('a'), vaultMal('b'), vaultMal('c'), authCaptchaMal()])
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: reg })
  assert.equal(r.kode, 1)
  assert.ok(r.ut.includes('zxcrps…'), r.ut)
  utenSynkLekkasje(r.ut)
  utenSynkLekkasje(r.feil)
  for (const k of w.kall.filter((k) => k.hva === 'slack')) utenSynkLekkasje(k.init.body)
  // To FEIL (b verifiser, c hent) gir to Slack-meldinger og Kuma down.
  assert.equal(w.kall.filter((k) => k.hva === 'slack').length, 2)
  assert.equal(new URL(w.kall.find((k) => k.hva === 'kuma').url).searchParams.get('status'), 'down')
})

test('main: alle kall går gjennom medVern (redirect:error + signal)', async () => {
  const w = synkVerden({ vault: { a: 'ulik' } })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([vaultMal('a'), authCaptchaMal()]) })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(w.kall.length > 5)
  for (const k of w.kall) {
    assert.equal(k.init.redirect, 'error', k.hva)
    assert.ok(k.init.signal instanceof AbortSignal, k.hva)
  }
  assert.equal(new URL(w.kall.find((k) => k.hva === 'kuma').url).searchParams.get('status'), 'up')
})

test('main: refs kommer fra organisasjonens prosjektliste med bot-token, og ukjent ref stopper alt', async () => {
  const w = synkVerden({ projects: ['aaaaaaaaaaaaaaaaaaaa'] })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk'], { register: register([vaultMal('a')]) })
  assert.equal(r.kode, 1)
  const p = w.kall.find((k) => k.hva === 'projects')
  assert.equal(p.url, 'https://api.supabase.com/v1/organizations/mwftelwachyidiajjnib/projects?limit=100&offset=0')
  assert.equal(p.init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
  // Ingenting etter valideringen utenom avbruddsvarselet: ingen Doppler, ingen Vault, ingen Auth.
  assert.deepEqual(w.hva(), ['projects', 'slack', 'kuma'])
  assert.match(r.feil, /finnes ikke i instansens organisasjon/)
  utenSynkLekkasje(r.feil)
})

test('main: ugyldige argumenter og manglende tokens gir exit 1 uten kall', async () => {
  const w = synkVerden()
  assert.equal((await kjorMain(w, ['--modus', 'synk'], { register: register([]) })).kode, 1)
  assert.equal((await kjorMain(w, ['--register', 'r.json', '--modus', 'alt'], { register: register([]) })).kode, 1)
  assert.equal((await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: register([]), env: { SUPABASE_BOT_TOKEN: '' } })).kode, 1)
  assert.equal(w.kall.length, 0)
})

test('main: filter som ikke treffer noe gir exit 1, og filtrert grønn kjøring sender ikke Kuma up', async () => {
  const w = synkVerden()
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk', '--filter', 'finnes-ikke'], { register: register([vaultMal('a')]) })
  assert.equal(r.kode, 1)
  const w2 = synkVerden()
  const r2 = await kjorMain(w2, ['--register', 'r.json', '--modus', 'synk', '--filter', 'a'], { register: register([vaultMal('a')]) })
  assert.equal(r2.kode, 0, r2.ut + r2.feil)
  assert.equal(w2.kall.filter((k) => k.hva === 'kuma').length, 0)
})

// ---------- Orkestrering: fix-runde 1 ----------

/** Sjekker avbruddsvarselet: én Slack-melding og Kuma down, med fast tekst og uten lekkasje. */
function sjekkAvbruddsvarsel(w, r, stegTekst) {
  assert.equal(r.kode, 1)
  const slack = w.kall.filter((k) => k.hva === 'slack')
  assert.equal(slack.length, 1)
  const tekst = JSON.parse(slack[0].init.body).text
  assert.match(tekst, stegTekst)
  utenSynkLekkasje(tekst)
  const kuma = w.kall.filter((k) => k.hva === 'kuma')
  assert.equal(kuma.length, 1)
  const ku = new URL(kuma[0].url)
  assert.equal(ku.searchParams.get('status'), 'down')
  utenSynkLekkasje(ku.searchParams.get('msg'))
  utenSynkLekkasje(r.ut)
  utenSynkLekkasje(r.feil)
  // Ingen mål kjørt.
  assert.ok(!w.hva().some((h) => h === 'doppler' || h.startsWith('vault') || h.startsWith('auth')), w.hva().join(' '))
}

test('main: hentRefs 401 gir Kuma down og én Slack-melding, uten URL eller token i output', async () => {
  const w = synkVerden({ projectsStatus: 401 })
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: register([vaultMal('a')]) })
  sjekkAvbruddsvarsel(w, r, /hent refs/)
})

test('main: register som ikke kan leses gir Kuma down og én Slack-melding', async () => {
  const w = synkVerden()
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { lesFeil: true })
  sjekkAvbruddsvarsel(w, r, /les register/)
})

test('main: valideringsfeil gir Kuma down og én Slack-melding uten registerinnhold', async () => {
  const w = synkVerden({ projects: ['aaaaaaaaaaaaaaaaaaaa'] })
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: register([vaultMal('a')]) })
  sjekkAvbruddsvarsel(w, r, /valider register/)
  const tekst = JSON.parse(w.kall.find((k) => k.hva === 'slack').init.body).text
  assert.ok(!tekst.includes(S_REF) && !tekst.includes('gange-rolv-catering'), tekst)
})

test('main: manglende KUMA_PUSH_URL i ufiltrert kjøring gir exit 1', async () => {
  const w = synkVerden()
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: register([vaultMal('a')]), env: { KUMA_PUSH_URL: '' } })
  assert.equal(r.kode, 1)
  assert.match(r.feil, /KUMA_PUSH_URL mangler/)
})

// ---------- Refs fra Supabase-organisasjonen (scopede org-tokens) ----------

/** 20 små bokstaver, unik per i (< 676). */
const lagRef = (i) => `${'q'.repeat(18)}${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`

/** Falsk org-endepunkt. `sider(offset, limit)` gir { count, projects } for hvert kall; alle kall logges. */
function orgVerden(sider) {
  const kall = []
  const fn = async (url, init = {}) => {
    kall.push({ url, init })
    const u = new URL(url)
    const offset = Number(u.searchParams.get('offset'))
    const limit = Number(u.searchParams.get('limit'))
    const { count, projects } = sider(offset, limit)
    return { ok: true, status: 200, json: async () => ({ pagination: { count, limit, offset }, projects }) }
  }
  return { fn, kall }
}

test('ORGANISASJONER har én slug per instans', () => {
  assert.deepEqual(Object.keys(ORGANISASJONER).sort(), [...INSTANSER].sort())
  assert.equal(ORGANISASJONER.framtid, 'ikhnlupggzjicdnoswfa')
  assert.equal(ORGANISASJONER.gr, 'mwftelwachyidiajjnib')
  assert.ok(Object.isFrozen(ORGANISASJONER))
})

test('hentRefs paginerer over to sider og tar med branch-prosjekter', async () => {
  const alle = Array.from({ length: 150 }, (_, i) => ({ ref: lagRef(i), name: `p${i}`, is_branch: i % 2 === 0, status: 'ACTIVE_HEALTHY' }))
  const w = orgVerden((offset, limit) => ({ count: alle.length, projects: alle.slice(offset, offset + limit) }))
  const refs = await hentRefs(w.fn, S_SB_TOKEN, 'ikhnlupggzjicdnoswfa')
  assert.equal(refs.size, 150)
  assert.ok(refs.has(lagRef(0)) && refs.has(lagRef(149)))
  assert.deepEqual(
    w.kall.map((k) => k.url),
    [
      'https://api.supabase.com/v1/organizations/ikhnlupggzjicdnoswfa/projects?limit=100&offset=0',
      'https://api.supabase.com/v1/organizations/ikhnlupggzjicdnoswfa/projects?limit=100&offset=100',
    ],
  )
  for (const k of w.kall) assert.equal(k.init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
})

test('hentRefs beholder GYLDIG_REF-filteret', async () => {
  const projects = [{ ref: lagRef(1) }, { ref: 'FEIL-REF' }, { ref: 'kort' }, { name: 'uten ref' }, null]
  const w = orgVerden(() => ({ count: projects.length, projects }))
  assert.deepEqual([...(await hentRefs(w.fn, S_SB_TOKEN, 'ikhnlupggzjicdnoswfa'))], [lagRef(1)])
})

test('hentRefs kaster ved tom side før count er nådd, uten token eller query i meldingen', async () => {
  const w = orgVerden((offset) => ({ count: 150, projects: offset === 0 ? Array.from({ length: 100 }, (_, i) => ({ ref: lagRef(i) })) : [] }))
  await assert.rejects(hentRefs(w.fn, S_SB_TOKEN, 'ikhnlupggzjicdnoswfa'), (e) => {
    assert.match(e.message, /tom side/)
    assert.ok(!e.message.includes(S_SB_TOKEN) && !e.message.includes('?') && !e.message.includes('offset='), e.message)
    return true
  })
  assert.equal(w.kall.length, 2)
})

test('hentRefs stopper etter 50 sider selv om count ikke er nådd', async () => {
  const w = orgVerden((offset, limit) => ({ count: 1_000_000, projects: Array.from({ length: limit }, (_, i) => ({ ref: lagRef((offset + i) % 676) })) }))
  await assert.rejects(hentRefs(w.fn, S_SB_TOKEN, 'ikhnlupggzjicdnoswfa'), /50 sider/)
  assert.equal(w.kall.length, 50)
})

test('hentRefs kaster ved feilstatus, ugyldig JSON, manglende liste og manglende count, uten lekkasje', async () => {
  const svar = [
    { ok: false, status: 403, json: async () => ({ message: S_SB_TOKEN }) },
    { ok: true, status: 200, json: async () => { throw new SyntaxError(`Unexpected token ${S_SB_TOKEN}`) } },
    { ok: true, status: 200, json: async () => [{ ref: lagRef(1) }] },
    { ok: true, status: 200, json: async () => ({ projects: [{ ref: lagRef(1) }] }) },
  ]
  const forvent = [/403/, /gyldig JSON/, /prosjektliste/, /count/]
  for (const [i, s] of svar.entries()) {
    await assert.rejects(hentRefs(async () => s, S_SB_TOKEN, 'ikhnlupggzjicdnoswfa'), (e) => {
      assert.match(e.message, forvent[i])
      assert.ok(!e.message.includes(S_SB_TOKEN) && !e.message.includes('?'), e.message)
      return true
    })
  }
})

test('hentRefs koder slugen og nekter manglende organisasjon uten kall', async () => {
  const w = orgVerden(() => ({ count: 0, projects: [] }))
  await hentRefs(w.fn, S_SB_TOKEN, 'a/b?c')
  assert.equal(new URL(w.kall[0].url).pathname, '/v1/organizations/a%2Fb%3Fc/projects')
  for (const org of [undefined, '', 42]) {
    const w2 = orgVerden(() => ({ count: 0, projects: [] }))
    await assert.rejects(hentRefs(w2.fn, S_SB_TOKEN, org), /organisasjon/)
    assert.equal(w2.kall.length, 0)
  }
})

test('main: framtid- og gr-register treffer hver sin organisasjon', async () => {
  const wGr = synkVerden()
  const rGr = await kjorMain(wGr, ['--register', 'r.json', '--modus', 'synk'], { register: register([vaultMal('a')]) })
  assert.equal(rGr.kode, 0, rGr.ut + rGr.feil)
  const grKall = wGr.kall.filter((k) => k.hva === 'projects')
  assert.equal(grKall.length, 1)
  assert.equal(new URL(grKall[0].url).pathname, '/v1/organizations/mwftelwachyidiajjnib/projects')

  const wF = synkVerden()
  const rF = await kjorMain(wF, ['--register', 'r.json', '--modus', 'synk'], { register: { instans: 'framtid', doppler_prosjekter: ['framtid-crm'], mal: [] } })
  assert.equal(rF.kode, 0, rF.ut + rF.feil)
  const fKall = wF.kall.filter((k) => k.hva === 'projects')
  assert.equal(fKall.length, 1)
  assert.equal(new URL(fKall[0].url).pathname, '/v1/organizations/ikhnlupggzjicdnoswfa/projects')
})

test('main: ukjent eller manglende instans stopper før noe kall til Supabase, med avbruddsvarsel', async () => {
  for (const instans of ['annet', undefined, 'toString', '__proto__', 'constructor']) {
    const w = synkVerden()
    const reg = { ...register([vaultMal('a')]), instans }
    const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: reg })
    sjekkAvbruddsvarsel(w, r, /valider register/)
    assert.deepEqual(w.hva(), ['slack', 'kuma'], String(instans))
    assert.match(r.feil, /instans/)
  }
  // Registeret som JSON null stopper også uten Supabase-kall.
  const w = synkVerden()
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk'], { register: null })
  assert.equal(r.kode, 1)
  assert.deepEqual(w.hva(), ['slack', 'kuma'])
})

test('kjorSynk: påkoblet mål som er ulikt men ikke skrevet gir FEIL, så Kuma ikke kan bli up', async () => {
  const w = synkVerden({ vault: { a: 'ulik', b: 'mangler', c: 'lik' } })
  const res = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b'), vaultMal('c')]), synkOpts({ modus: 'bare_verifiser' }))
  assert.deepEqual(w.skrivinger(), [])
  assert.equal(res[0].status, 'FEIL')
  assert.match(res[0].detalj, /^ulik Doppler, ikke skrevet \(bare_verifiser\)/)
  assert.equal(res[1].status, 'FEIL')
  assert.match(res[1].detalj, /^mangler i Vault, ikke skrevet \(bare_verifiser\)/)
  assert.equal(res[2].status, 'lik')

  // Samme kjøring via main gir Kuma down.
  const w2 = synkVerden({ vault: { a: 'ulik' } })
  const r = await kjorMain(w2, ['--register', 'r.json', '--modus', 'bare_verifiser'], { register: register([vaultMal('a')]) })
  assert.equal(r.kode, 1)
  assert.equal(new URL(w2.kall.find((k) => k.hva === 'kuma').url).searchParams.get('status'), 'down')
})

test('kjorSynk: Auth-skriving OK men verifisering feiler gir FEIL i steg verifiser', async () => {
  const w = synkVerden({ http: { '/auth/v1/health': 500 } })
  const [r] = await kjorSynk(w.fn, register([authSmtpMal()]), synkOpts({ utlostAvEndring: true }))
  assert.deepEqual(w.skrivinger(), ['authSkriv:smtp_pass'])
  assert.deepEqual([r.status, r.steg], ['FEIL', 'verifiser'])
  assert.match(r.detalj, /^skrevet, /)
})

test('kjorSynk: authSkriv som kaster gir FEIL i steg skriv', async () => {
  const w = synkVerden({ authStatus: 500 })
  const [r] = await kjorSynk(w.fn, register([authSmtpMal()]), synkOpts({ utlostAvEndring: true }))
  assert.deepEqual([r.status, r.steg], ['FEIL', 'skriv'])
  assert.match(r.detalj, /500/)
  assert.ok(!w.hva().includes('verifiser:/auth/v1/health'), 'ingen verifisering etter feilet skriving')
  utenSynkLekkasje(r.detalj)
})

// ---------- Final review fix-bølge ----------

test('kjorSynk: captcha-feltet verifiseres mot Turnstile før skriving, uansett verifiser-type', async () => {
  // Uvalidert mål med http-verifisering: registeret skal stoppe dette, men porten i synk.mjs
  // knyttes til feltet og bruker alltid captcha-verifisering (forsvar i dybden).
  const httpVerifiser = { type: 'http', url: `https://${S_REF}.supabase.co/auth/v1/health`, forvent: [200] }
  const w = synkVerden({ turnstile: ['invalid-input-secret'] })
  const [r] = await kjorSynk(w.fn, register([authCaptchaMal({ verifiser: httpVerifiser })]), synkOpts({ utlostAvEndring: true }))
  assert.deepEqual(w.skrivinger(), [])
  assert.ok(w.hva().includes('turnstile'), w.hva().join(' '))
  assert.ok(!w.hva().includes('verifiser:/auth/v1/health'), 'http-verifiseringen skal ikke brukes')
  assert.deepEqual([r.status, r.steg], ['FEIL', 'verifiser'])
  assert.match(r.detalj, /ikke skrevet/)

  // http-endepunktet svarer 200, men det teller ikke: bare Turnstile avgjør.
  const w2 = synkVerden()
  const [r2] = await kjorSynk(w2.fn, register([authCaptchaMal({ verifiser: httpVerifiser })]), synkOpts({ utlostAvEndring: true }))
  assert.ok(w2.hva().indexOf('turnstile') > -1 && w2.hva().indexOf('turnstile') < w2.hva().indexOf('authSkriv:security_captcha_secret'))
  assert.ok(!w2.hva().includes('verifiser:/auth/v1/health'))
  assert.equal(r2.status, 'skrev')
})

test('kjorSynk: bareId gjør at filteret bare treffer id, ikke ref', async () => {
  const w = synkVerden()
  const res = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b')]), synkOpts({ filter: S_REF, bareId: true }))
  assert.deepEqual(res, [])
  const res2 = await kjorSynk(w.fn, register([vaultMal('a'), vaultMal('b')]), synkOpts({ filter: 'b', bareId: true }))
  assert.deepEqual(res2.map((r) => r.id), ['b'])
})

test('main: --bare-id med filter som ikke er en mål-id gir exit 1 med fast tekst, uten Doppler-kall', async () => {
  for (const args of [['--filter', S_REF], ['--filter', 'finnes-ikke'], []]) {
    const w = synkVerden()
    const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk', '--utlost-av-endring', '--bare-id', ...args], { register: register([vaultMal('a'), authCaptchaMal()]) })
    assert.equal(r.kode, 1, args.join(' '))
    assert.match(r.feil, /--bare-id krever et filter som er en mål-id i registeret/)
    assert.ok(!r.feil.includes(S_REF), 'filteret skal ikke ekkoes')
    assert.deepEqual(w.skrivinger(), [])
    assert.ok(!w.hva().includes('doppler'), w.hva().join(' '))
  }
  // Gyldig id kjører som vanlig.
  const w = synkVerden()
  const r = await kjorMain(w, ['--register', 'r.json', '--modus', 'synk', '--utlost-av-endring', '--bare-id', '--filter', 'catering-captcha'], { register: register([vaultMal('a'), authCaptchaMal()]) })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.deepEqual(w.skrivinger(), ['authSkriv:security_captcha_secret'])
})

test('kjorSynk: mål som ikke rekker å starte innen totalbudsjettet får FEIL uten å kjøres', async () => {
  let tid = 0
  const w = synkVerden({ vault: { a: 'ulik', b: 'ulik', c: 'ulik' } })
  // Hvert Doppler-kall «tar» 6 minutter på den falske klokka.
  const fn = async (url, init) => {
    if (new URL(url).hostname === 'api.doppler.com') tid += 6 * 60_000
    return w.fn(url, init)
  }
  const res = await kjorSynk(fn, register([vaultMal('a'), vaultMal('b'), vaultMal('c'), authCaptchaMal()]), synkOpts({ totalMs: 10 * 60_000, naa: () => tid }))
  assert.deepEqual(res.map((r) => r.id), ['a', 'b', 'c', 'catering-captcha'])
  assert.deepEqual(res.map((r) => r.status), ['skrev', 'skrev', 'FEIL', 'FEIL'])
  for (const r of res.slice(2)) assert.match(r.detalj, /tidsbudsjett brukt opp/)
  assert.deepEqual(w.skrivinger(), ['vaultSkriv:a', 'vaultSkriv:b'])
  assert.equal(w.kall.filter((k) => k.hva === 'doppler').length, 2, 'c og captcha skal ikke hentes')
})

test('kjorSynk: standard totalbudsjett er 15 minutter', async () => {
  let tid = 0
  const w = synkVerden()
  const fn = async (url, init) => {
    if (new URL(url).hostname === 'api.doppler.com') tid += 14 * 60_000
    return w.fn(url, init)
  }
  const res = await kjorSynk(fn, register([vaultMal('a'), vaultMal('b'), vaultMal('c')]), synkOpts({ naa: () => tid }))
  assert.deepEqual(res.map((r) => r.status), ['lik', 'lik', 'FEIL'])
})

// ---------- Workflows (doppler-synk.yml, doppler-synk-framtid.yml, selvtest.yml) ----------

const lesWf = (navn) => readFileSync(new URL(`../.github/workflows/${navn}`, import.meta.url), 'utf8')

/** Henter run-blokka i et steg (standard «Kjør synk», uten innrykk), så guarden kan kjøres som ekte bash. */
function synkSteg(navn = 'Kjør synk') {
  const linjer = lesWf('doppler-synk.yml').split('\n')
  const fra = linjer.findIndex((l) => l.trim() === `- name: ${navn}`)
  const run = linjer.findIndex((l, i) => i > fra && l.trim() === 'run: |')
  assert.ok(fra > -1 && run > fra, `fant ikke steget ${navn}`)
  const innrykk = linjer[run].indexOf('run') + 2
  const blokk = []
  for (const l of linjer.slice(run + 1)) {
    if (l.trim() !== '' && l.search(/\S/) < innrykk) break
    blokk.push(l.slice(innrykk))
  }
  return blokk.join('\n')
}

/** Kjører guarden med en falsk `node` som skriver ut argumentene, én per linje. */
function kjorGuard(miljo, steg = 'Kjør synk') {
  const dir = mkdtempSync(join(tmpdir(), 'doppler-synk-guard-'))
  writeFileSync(join(dir, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\n')
  chmodSync(join(dir, 'node'), 0o755)
  const r = spawnSync('bash', ['-c', synkSteg(steg)], {
    env: { PATH: `${dir}:/usr/bin:/bin`, REGISTER: 'reg.json', MODUS: 'synk', FILTER: '', UTLOST_AV_ENDRING: 'false', SKRIV_AUTH: 'false', ...miljo },
    encoding: 'utf8',
  })
  return { kode: r.status, args: r.stdout.trim().split('\n'), feil: r.stderr }
}

test('doppler-synk.yml: skriv_auth krever filter og modus synk, og gir --utlost-av-endring', () => {
  let r = kjorGuard({ SKRIV_AUTH: 'true', FILTER: 'crm-captcha' })
  assert.equal(r.kode, 0, r.feil)
  assert.ok(r.args.includes('--utlost-av-endring'), r.args.join(' '))
  assert.ok(r.args.includes('--bare-id'), 'skriv_auth skal bare treffe en mål-id')
  assert.deepEqual(r.args.slice(r.args.indexOf('--filter'), r.args.indexOf('--filter') + 2), ['--filter', 'crm-captcha'])

  r = kjorGuard({ SKRIV_AUTH: 'true', FILTER: '' })
  assert.equal(r.kode, 1)
  assert.equal(r.args.join(''), '', 'node skal ikke kjøres')
  r = kjorGuard({ SKRIV_AUTH: 'true', FILTER: 'crm-captcha', MODUS: 'bare_verifiser' })
  assert.equal(r.kode, 1)
  assert.equal(r.args.join(''), '')

  // Uten skriv_auth og uten endring: ingen auth-skriving.
  r = kjorGuard({})
  assert.equal(r.kode, 0, r.feil)
  assert.ok(!r.args.includes('--utlost-av-endring'))
  r = kjorGuard({ UTLOST_AV_ENDRING: 'true' })
  assert.ok(r.args.includes('--utlost-av-endring'))
  assert.ok(!r.args.includes('--bare-id'), 'repository_dispatch kan fortsatt filtrere på ref')
})

test('doppler-synk.yml kjører motoren fra ci-workflows på ci-ref, registeret fra kalleren', () => {
  const wf = lesWf('doppler-synk.yml')
  assert.match(wf, /\n {6}ci-ref:\n {8}description: [^\n]+\n {8}type: string\n {8}required: true\n {6}\S/)
  // Valideringen står før checkouten av ci-workflows, og ci-ref sendes via env.
  assert.ok(wf.indexOf('- name: Valider ci-ref') > -1 && wf.indexOf('- name: Valider ci-ref') < wf.indexOf('repository: Framtidmedia-no/ci-workflows'))
  assert.match(wf, /CI_REF: \$\{\{ inputs\.ci-ref \}\}/)
  assert.match(wf, /\n {6}skriv_auth:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/)
  assert.match(wf, /repository: Framtidmedia-no\/ci-workflows\n {10}ref: \$\{\{ inputs\.ci-ref \}\}\n {10}path: \.ci-workflows-doppler-synk\n/)
  // Begge checkouts uten lagret token.
  assert.equal((wf.match(/actions\/checkout@/g) ?? []).length, 2)
  assert.equal((wf.match(/persist-credentials: false/g) ?? []).length, 2)
  const steg = synkSteg()
  assert.match(steg, /node \.ci-workflows-doppler-synk\/scripts\/doppler-synk\/synk\.mjs "\$\{args\[@\]\}"/)
  assert.ok(!/node scripts\/doppler-synk/.test(steg), 'skal ikke kjøre kallerens kopi av motoren')
  assert.match(wf, /SKRIV_AUTH: \$\{\{ inputs\.skriv_auth \}\}/)
  assert.match(wf, /timeout-minutes: 25\n/)
  assert.match(wf, /^permissions: \{\}$/m)
})

test('doppler-synk-framtid.yml: felles kø, skriv_auth og ci-ref videresendes', () => {
  const wf = lesWf('doppler-synk-framtid.yml')
  assert.match(wf, /concurrency:\n {2}group: doppler-synk-framtid\n {2}cancel-in-progress: false\n/)
  assert.match(wf, /\n {6}skriv_auth:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/)
  assert.match(wf, /ci-ref: \$\{\{ github\.sha \}\}/)
  assert.match(wf, /skriv_auth: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.skriv_auth \}\}/)
  // Doppler-webhooken bruker workflow_dispatch (token med bare Actions RW) og setter inputen utlost_av_endring.
  assert.match(
    wf,
    /utlost_av_endring: \$\{\{ github\.event_name == 'repository_dispatch' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.utlost_av_endring\) \}\}/,
  )
  assert.match(wf, /\n {6}utlost_av_endring:\n {8}description: [^\n]+\n {8}type: boolean\n {8}default: false\n/)
})

// GitHub: miljø-secrets i en gjenbrukbar workflow blir tom streng uten feil hvis kalleren ikke sender dem
// (med navn eller inherit). Kalleren sender de fire med navn; verdien hentes fra miljøet i den kalte jobben.
const SYNK_SECRETS = [
  'DOPPLER_TOKEN',
  'SUPABASE_BOT_TOKEN',
  'SLACK_WEBHOOK_URL',
  'KUMA_PUSH_URL',
  'SUPABASE_OAUTH_CLIENT_ID',
  'SUPABASE_OAUTH_CLIENT_SECRET',
  'SUPABASE_OAUTH_REFRESH_TOKEN',
  'DOPPLER_SKRIV_TOKEN',
]

test('doppler-synk-framtid.yml sender miljø-secretene med navn, aldri inherit', () => {
  const wf = lesWf('doppler-synk-framtid.yml')
  assert.ok(!/secrets: inherit/.test(wf), 'inherit sender alle secrets, bare de fire skal med')
  const blokk = wf.match(/\n {4}secrets:\n((?: {6}[A-Z_]+: [^\n]+\n?)+)/)
  assert.ok(blokk, 'jobben mangler secrets:-blokk')
  const sendt = blokk[1].trim().split('\n').map((l) => l.trim())
  assert.deepEqual(sendt, SYNK_SECRETS.map((n) => `${n}: \${{ secrets.${n} }}`))
})

test('doppler-synk.yml krever token-secretene og bruker secrets bare i env:', () => {
  const wf = lesWf('doppler-synk.yml')
  for (const n of ['DOPPLER_TOKEN', 'SUPABASE_BOT_TOKEN']) {
    assert.match(wf, new RegExp(`\\n {6}${n}:\\n {8}required: true\\n`), n)
  }
  for (const n of ['SLACK_WEBHOOK_URL', 'KUMA_PUSH_URL', 'SUPABASE_OAUTH_CLIENT_ID', 'SUPABASE_OAUTH_CLIENT_SECRET', 'SUPABASE_OAUTH_REFRESH_TOKEN', 'DOPPLER_SKRIV_TOKEN']) {
    assert.match(wf, new RegExp(`\\n {6}${n}:\\n {8}required: false\\n`), n)
  }
  assert.match(wf, /environment: \$\{\{ inputs\.environment \}\}/)
  assert.ok(!/secrets\./.test(synkSteg()), 'secrets skal aldri stå i run:')
  for (const n of SYNK_SECRETS) assert.match(wf, new RegExp(`\\n {10}${n}: \\$\\{\\{ secrets\\.${n} \\}\\}\\n`), n)
})

const REPO_ROT = fileURLToPath(new URL('..', import.meta.url))
const kjorSjekkRegister = (sti) =>
  spawnSync(process.execPath, ['scripts/doppler-synk/sjekk-register.mjs', sti], { cwd: REPO_ROT, encoding: 'utf8' })

test('selvtest sjekker Framtid-registeret, og registeret er gyldig', () => {
  assert.match(lesWf('selvtest.yml'), /- run: node scripts\/doppler-synk\/sjekk-register\.mjs doppler-synk-framtid\.json\n/)
  const r = kjorSjekkRegister('doppler-synk-framtid.json')
  assert.equal(r.status, 0, r.stderr)
})

test('sjekk-register avviser stier utenfor arbeidsmappa, med fast melding og exit 1', () => {
  const utenfor = mkdtempSync(join(tmpdir(), 'doppler-synk-utenfor-'))
  writeFileSync(join(utenfor, 'reg.json'), '{"instans":"framtid","doppler_prosjekter":[],"mal":[]}')
  for (const sti of [join(utenfor, 'reg.json'), '../reg.json', 'scripts/../../reg.json', '/etc/hosts.json']) {
    const r = kjorSjekkRegister(sti)
    assert.equal(r.status, 1, sti)
    assert.equal(r.stderr.trim(), 'Registerstien må være en .json-fil i arbeidsmappa', sti)
    assert.equal(r.stdout, '')
  }
})

test('sjekk-register avviser filer som ikke slutter på .json, med fast melding og exit 1', () => {
  for (const sti of ['tests/doppler-synk.test.mjs', 'package.json.bak', 'doppler-synk-framtid.json/', '.']) {
    const r = kjorSjekkRegister(sti)
    assert.equal(r.status, 1, sti)
    assert.equal(r.stderr.trim(), 'Registerstien må være en .json-fil i arbeidsmappa', sti)
    assert.equal(r.stdout, '')
  }
})

test('doppler-synk.yml: ci-ref må være en full commit-SHA', () => {
  const sha = 'a'.repeat(40)
  assert.equal(kjorGuard({ CI_REF: sha }, 'Valider ci-ref').kode, 0)
  assert.equal(kjorGuard({ CI_REF: '0123456789abcdef0123456789abcdef01234567' }, 'Valider ci-ref').kode, 0)
  for (const ref of ['main', '', 'A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), `${sha}\n`, 'refs/heads/main', `x${sha}`]) {
    assert.equal(kjorGuard({ CI_REF: ref }, 'Valider ci-ref').kode, 1, JSON.stringify(ref))
  }
})

// ---------- Opprydding av testrader (verifiser.rydd) ----------

const RYDD = [{ tabell: 'public.customers', kolonne: 'email' }]
const ryddMal = { ...authEpostMal, verifiser: { ...authEpostMal.verifiser, rydd: RYDD } }
const ryddCtx = (klokke) => ({ ...authCtx(klokke), supabaseToken: S_SB_TOKEN })
const ryddKall = (f) => f.kall.filter((k) => erUrl(k.url, 'api.supabase.com', `/v1/projects/${V_REF}/database/query`))

test('validerRegister godtar verifiser.rydd på auth-epost', () => {
  const reg = gyldig()
  reg.mal[1].verifiser.rydd = [{ tabell: 'public.customers', kolonne: 'email' }, { tabell: 'public.kunde_logg', kolonne: 'epost_2' }]
  assert.deepEqual(validerRegister(reg, refs), { ok: true, feil: [] })
})

test('validerRegister avviser ugyldig verifiser.rydd', () => {
  const ugyldige = [
    [],
    'public.customers',
    [{ tabell: 'auth.users', kolonne: 'email' }],
    [{ tabell: 'customers', kolonne: 'email' }],
    [{ tabell: 'public.customers; drop table x', kolonne: 'email' }],
    [{ tabell: 'public."customers"', kolonne: 'email' }],
    [{ tabell: 'public.Customers', kolonne: 'email' }],
    [{ tabell: 'public.customers', kolonne: 'email) or (true' }],
    [{ tabell: 'public.customers', kolonne: '' }],
    [{ tabell: 'public.customers', kolonne: 'email', hvor: '1=1' }],
    [null],
    Array.from({ length: 6 }, (_, i) => ({ tabell: `public.t${i}`, kolonne: 'email' })),
  ]
  for (const rydd of ugyldige) {
    const reg = gyldig()
    reg.mal[1].verifiser.rydd = rydd
    const r = validerRegister(reg, refs)
    assert.equal(r.ok, false, JSON.stringify(rydd))
    assert.ok(r.feil.some((f) => f.includes('rydd')), r.feil.join('|'))
  }
  // rydd er bare lov på auth-epost.
  const reg = gyldig()
  reg.mal[0].verifiser.rydd = RYDD
  const r = validerRegister(reg, refs)
  assert.equal(r.ok, false)
  assert.ok(r.feil.some((f) => f.includes('rydd')), r.feil.join('|'))
})

test('auth-epost med rydd sletter testraden etter testbrukeren, med adressen som parameter', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered' })
  const r = await verifiser(f.fn, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r.ok, true, r.detalj)
  assert.match(r.detalj, /public\.customers/)

  const rk = ryddKall(f)
  assert.equal(rk.length, 1)
  assert.equal(rk[0].init.method, 'POST')
  assert.equal(rk[0].init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
  const { query, parameters } = JSON.parse(rk[0].init.body)
  assert.deepEqual(parameters, [f.adresse()])
  // Adressen står aldri i SQL-teksten, bare som $1.
  assert.ok(!query.includes(f.adresse()))
  assert.ok(!query.includes('resend.dev'))
  assert.match(query, /delete from public\."customers"/)
  assert.match(query, /"email"/)
  assert.match(query, /\$1::text/)

  // Rekkefølge: testbrukeren slettes før radene triggerne laget.
  const iSlett = f.kall.findIndex((k) => k.init.method === 'DELETE')
  const iRydd = f.kall.indexOf(rk[0])
  assert.ok(iSlett >= 0 && iSlett < iRydd, `slett ${iSlett}, rydd ${iRydd}`)
  utenLekkasje(r)
})

test('auth-epost med rydd er ok når ingen rad fantes', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered', rydd: () => ({ status: 200, rader: [{ totalt: 0, slettet: 0 }] }) })
  const r = await verifiser(f.fn, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r.ok, true, r.detalj)
})

test('auth-epost med rydd feiler når flere enn én rad treffer, eller slettet antall avviker', async () => {
  for (const rader of [[{ totalt: 2, slettet: 0 }], [{ totalt: 1, slettet: 0 }], [{ totalt: 3, slettet: 3 }], [], [{ totalt: '1', slettet: 1 }]]) {
    const f = authEpostFetch({ resendSvar: () => 'delivered', rydd: () => ({ status: 200, rader }) })
    const r = await verifiser(f.fn, ryddMal, ryddCtx(falskKlokke()))
    assert.equal(r.ok, false, JSON.stringify(rader))
    assert.match(r.detalj, /opprydding/)
    utenLekkasje(r)
  }
})

test('auth-epost med rydd feiler når Management API feiler, uten svartekst i detalj', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered', rydd: () => ({ status: 500 }) })
  const r = await verifiser(f.fn, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /opprydding/)
  assert.match(r.detalj, /500/)
  assert.ok(!r.detalj.includes('delete'))
  utenLekkasje(r)

  // Kallet kaster: også FEIL.
  const f2 = authEpostFetch({ resendSvar: () => 'delivered' })
  const kastende = async (url, init) => {
    if (erUrl(url, 'api.supabase.com')) throw new Error(`nett ${S_SB_TOKEN}`)
    return f2.fn(url, init)
  }
  const r2 = await verifiser(kastende, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r2.ok, false)
  assert.ok(!r2.detalj.includes(S_SB_TOKEN))
})

test('auth-epost med rydd: rydder også når levering feiler, men ikke når invite feilet', async () => {
  const f = authEpostFetch({ resendSvar: () => 'bounced' })
  const r = await verifiser(f.fn, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /bounced/)
  assert.equal(ryddKall(f).length, 1)

  const f2 = authEpostFetch({ resendSvar: () => 'delivered', invite: 422 })
  const r2 = await verifiser(f2.fn, ryddMal, ryddCtx(falskKlokke()))
  assert.equal(r2.ok, false)
  assert.equal(ryddKall(f2).length, 0)
})

test('auth-epost med rydd feiler uten Supabase-token, og ingen rydd uten feltet', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered' })
  const r = await verifiser(f.fn, ryddMal, authCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.match(r.detalj, /opprydding/)
  assert.equal(ryddKall(f).length, 0)

  const f2 = authEpostFetch({ resendSvar: () => 'delivered' })
  const r2 = await verifiser(f2.fn, authEpostMal, ryddCtx(falskKlokke()))
  assert.equal(r2.ok, true, r2.detalj)
  assert.equal(ryddKall(f2).length, 0)
})

test('auth-epost med rydd: forsvar i dybden mot identifikatorer som ikke er validert', async () => {
  const farlig = { ...authEpostMal, verifiser: { ...authEpostMal.verifiser, rydd: [{ tabell: 'auth.users', kolonne: 'email' }] } }
  const f = authEpostFetch({ resendSvar: () => 'delivered' })
  const r = await verifiser(f.fn, farlig, ryddCtx(falskKlokke()))
  assert.equal(r.ok, false)
  assert.equal(ryddKall(f).length, 0)
})

test('kjorSynk sender Supabase-tokenet videre til opprydding i auth-epost', async () => {
  const f = authEpostFetch({ resendSvar: () => 'delivered' })
  const reg = {
    instans: 'gr',
    doppler_prosjekter: ['gr-catering'],
    mal: [{ ...ryddMal, doppler: 'gr-catering/prd/RESEND_KEY', paakoblet: false }],
  }
  const res = await kjorSynk(f.fn, reg, { modus: 'bare_verifiser', utlostAvEndring: false, tokens: S_TOKENS })
  assert.equal(res.length, 1)
  assert.equal(res[0].status, 'verifisert', res[0].detalj)
  const rk = ryddKall(f)
  assert.equal(rk.length, 1)
  assert.equal(rk[0].init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
})

// ---------- OAuth for Auth-skriving (FRA-2250) ----------

import { hentOAuthToken, lagreIDoppler } from '../scripts/doppler-synk/oauth.mjs'

const O_ID = 'FALSK-OAUTH-CLIENT-ID-77'
const O_SECRET = 'FALSK-OAUTH-CLIENT-SECRET-88'
const O_REFRESH = 'FALSK-OAUTH-REFRESH-GAMMEL-99'
const O_REFRESH_NY = 'FALSK-OAUTH-REFRESH-NY-11'
const O_ACCESS = 'FALSK-OAUTH-ACCESS-22'
const O_SKRIV = 'FALSK-DOPPLER-SKRIV-33'
const O_HEMMELIGE = [O_SECRET, O_REFRESH, O_REFRESH_NY, O_ACCESS, O_SKRIV]
const O_REF = 'doppler-synk-framtid/prd/SUPABASE_OAUTH_REFRESH_TOKEN'
const O_ENV = {
  SUPABASE_OAUTH_CLIENT_ID: O_ID,
  SUPABASE_OAUTH_CLIENT_SECRET: O_SECRET,
  SUPABASE_OAUTH_REFRESH_TOKEN: O_REFRESH,
  SYNK_ROTERING_DOPPLER_REF: O_REF,
  DOPPLER_SKRIV_TOKEN: O_SKRIV,
}

function utenOAuthLekkasje(tekst) {
  for (const h of O_HEMMELIGE) assert.ok(!String(tekst).includes(h), `lekker ${h}`)
}

/** synkVerden med OAuth-token-endepunkt og Doppler-skriving i tillegg. */
function oauthVerden({ tokenStatus = 200, roter = false, dopplerSkrivStatus = 200, ...rest } = {}) {
  const w = synkVerden(rest)
  const indre = w.fn
  w.fn = async (url, init = {}) => {
    if (erUrl(url, 'api.supabase.com', '/v1/oauth/token')) {
      w.kall.push({ hva: 'oauth', url, init })
      if (tokenStatus !== 200) return { ok: false, status: tokenStatus, json: async () => ({ message: O_REFRESH }) }
      return { ok: true, status: 200, json: async () => ({ access_token: O_ACCESS, refresh_token: roter ? O_REFRESH_NY : O_REFRESH, expires_in: 86400 }) }
    }
    if (erUrl(url, 'api.doppler.com', '/v3/configs/config/secrets') && init.method === 'POST') {
      w.kall.push({ hva: 'dopplerSkriv', url, init })
      return { ok: dopplerSkrivStatus < 300, status: dopplerSkrivStatus, json: async () => ({}) }
    }
    return indre(url, init)
  }
  return w
}

test('hentOAuthToken sender Basic auth og refresh token i body, og melder rotasjon', async () => {
  const w = oauthVerden({ roter: true })
  const r = await hentOAuthToken(w.fn, { clientId: O_ID, clientSecret: O_SECRET, refreshToken: O_REFRESH })
  assert.deepEqual(r, { accessToken: O_ACCESS, nyttRefreshToken: O_REFRESH_NY })
  const k = w.kall[0]
  assert.equal(k.init.method, 'POST')
  assert.equal(k.init.headers.Authorization, `Basic ${Buffer.from(`${O_ID}:${O_SECRET}`).toString('base64')}`)
  const body = new URLSearchParams(k.init.body)
  assert.equal(body.get('grant_type'), 'refresh_token')
  assert.equal(body.get('refresh_token'), O_REFRESH)
  utenOAuthLekkasje(k.url)
})

test('hentOAuthToken: samme refresh token gir nyttRefreshToken null', async () => {
  const w = oauthVerden({ roter: false })
  const r = await hentOAuthToken(w.fn, { clientId: O_ID, clientSecret: O_SECRET, refreshToken: O_REFRESH })
  assert.equal(r.nyttRefreshToken, null)
})

test('hentOAuthToken kaster uten svartekst eller hemmeligheter ved feil, og uten kall når noe mangler', async () => {
  const w = oauthVerden({ tokenStatus: 401 })
  await assert.rejects(hentOAuthToken(w.fn, { clientId: O_ID, clientSecret: O_SECRET, refreshToken: O_REFRESH }), (e) => {
    assert.match(e.message, /401/)
    utenOAuthLekkasje(e.message)
    return true
  })
  const w2 = oauthVerden()
  await assert.rejects(hentOAuthToken(w2.fn, { clientId: O_ID, clientSecret: '', refreshToken: O_REFRESH }), /client_secret mangler/)
  assert.equal(w2.kall.length, 0)
  const kaster = async () => {
    throw new Error(`nett nede ${O_SECRET}`)
  }
  await assert.rejects(hentOAuthToken(kaster, { clientId: O_ID, clientSecret: O_SECRET, refreshToken: O_REFRESH }), (e) => {
    utenOAuthLekkasje(e.message)
    return true
  })
})

test('lagreIDoppler sender verdien bare i body, til riktig prosjekt og config', async () => {
  const w = oauthVerden()
  await lagreIDoppler(w.fn, O_SKRIV, O_REF, O_REFRESH_NY)
  const k = w.kall[0]
  assert.equal(k.hva, 'dopplerSkriv')
  assert.equal(k.init.headers.Authorization, `Bearer ${O_SKRIV}`)
  assert.deepEqual(JSON.parse(k.init.body), { project: 'doppler-synk-framtid', config: 'prd', secrets: { SUPABASE_OAUTH_REFRESH_TOKEN: O_REFRESH_NY } })
  utenOAuthLekkasje(k.url)
  const w2 = oauthVerden({ dopplerSkrivStatus: 403 })
  await assert.rejects(lagreIDoppler(w2.fn, O_SKRIV, O_REF, O_REFRESH_NY), (e) => {
    assert.match(e.message, /403/)
    utenOAuthLekkasje(e.message)
    return true
  })
})

test('kjorSynk bruker tokens.auth til Auth-skriving og bot-token til Vault', async () => {
  const w = oauthVerden({ vault: { a: 'ulik' } })
  const reg = register([vaultMal('a'), authSmtpMal()])
  await kjorSynk(w.fn, reg, synkOpts({ utlostAvEndring: true, tokens: { ...S_TOKENS, auth: O_ACCESS } }))
  const auth = w.kall.find((k) => k.hva.startsWith('authSkriv'))
  assert.equal(auth.init.headers.Authorization, `Bearer ${O_ACCESS}`)
  const vault = w.kall.find((k) => k.hva.startsWith('vaultSkriv'))
  assert.equal(vault.init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
})

test('main med OAuth: henter access token før Auth-skriving og bruker det', async () => {
  const w = oauthVerden()
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]), env: O_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  const hva = w.hva()
  assert.ok(hva.indexOf('oauth') >= 0 && hva.indexOf('oauth') < hva.indexOf('authSkriv:security_captcha_secret'), hva.join(','))
  assert.equal(w.kall.find((k) => k.hva === 'authSkriv:security_captcha_secret').init.headers.Authorization, `Bearer ${O_ACCESS}`)
  assert.ok(!hva.includes('dopplerSkriv'), 'ingen rotasjon, ingen Doppler-skriving')
  utenOAuthLekkasje(r.ut + r.feil)
})

test('main med OAuth: rotert refresh token lagres i Doppler før Auth skrives', async () => {
  const w = oauthVerden({ roter: true })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]), env: O_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  const hva = w.hva()
  assert.ok(hva.indexOf('dopplerSkriv') > hva.indexOf('oauth') && hva.indexOf('dopplerSkriv') < hva.indexOf('authSkriv:security_captcha_secret'), hva.join(','))
  utenOAuthLekkasje(r.ut + r.feil)
  for (const k of w.kall.filter((k) => k.hva === 'slack')) utenOAuthLekkasje(k.init.body)
})

test('main med OAuth: rotasjon uten skrivetoken eller med feilet lagring stopper før Auth-skriving', async () => {
  for (const [env, opts] of [[{ ...O_ENV, DOPPLER_SKRIV_TOKEN: '' }, {}], [O_ENV, { dopplerSkrivStatus: 500 }]]) {
    const w = oauthVerden({ roter: true, ...opts })
    const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]), env })
    assert.equal(r.kode, 1)
    assert.ok(!w.hva().some((h) => h.startsWith('authSkriv')), w.hva().join(','))
    assert.match(r.feil, /refresh token/i)
    utenOAuthLekkasje(r.ut + r.feil)
    for (const k of w.kall.filter((k) => k.hva === 'slack')) utenOAuthLekkasje(k.init.body)
  }
})

test('main med OAuth: ingen tokenfornying når ingen Auth-mål skal skrives', async () => {
  const w = oauthVerden({ vault: { a: 'ulik' } })
  // Nattlig (ikke utløst av endring): Auth verifiseres bare.
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk'], { register: register([vaultMal('a'), authCaptchaMal()]), env: O_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(!w.hva().includes('oauth'))
  // Filter som bare treffer Vault: heller ingen fornying.
  const w2 = oauthVerden({ vault: { a: 'ulik' } })
  await kjorMain(w2, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring', '--filter', 'a'], { register: register([vaultMal('a'), authCaptchaMal()]), env: O_ENV })
  assert.ok(!w2.hva().includes('oauth'))
})

test('main med OAuth: OAuth-feil gir exit 1 og avbruddsvarsel uten lekkasje, og halv OAuth-konfig avvises uten kall', async () => {
  const w = oauthVerden({ tokenStatus: 400 })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]), env: O_ENV })
  assert.equal(r.kode, 1)
  assert.ok(!w.hva().some((h) => h.startsWith('authSkriv')))
  utenOAuthLekkasje(r.ut + r.feil)
  const w2 = oauthVerden()
  const r2 = await kjorMain(w2, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], {
    register: register([authCaptchaMal()]),
    env: { ...O_ENV, SUPABASE_OAUTH_REFRESH_TOKEN: '' },
  })
  assert.equal(r2.kode, 1)
  assert.equal(w2.kall.length, 0)
  assert.match(r2.feil, /OAuth/)
})

test('main uten OAuth-env: Auth skrives med bot-token som før', async () => {
  const w = oauthVerden()
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]) })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(!w.hva().includes('oauth'))
  assert.equal(w.kall.find((k) => k.hva === 'authSkriv:security_captcha_secret').init.headers.Authorization, `Bearer ${S_SB_TOKEN}`)
})

// ---------- Endringssjekk med hashlager (FRA-2250) ----------

const H_REF = 'doppler-synk-framtid/prd/SYNK_AUTH_HASHER'
const H_ENV = { ...O_ENV, SYNK_HASH_DOPPLER_REF: H_REF }
const sha = (v) => createHash('sha256').update(v).digest('hex')

/** oauthVerden der Doppler-secreten SYNK_AUTH_HASHER har `lager` (objekt) eller mangler (null). */
function hashVerden({ lager = {}, ...rest } = {}) {
  const w = oauthVerden(rest)
  const indre = w.fn
  w.fn = async (url, init = {}) => {
    const u = new URL(url)
    if (u.hostname === 'api.doppler.com' && u.searchParams.get('name') === 'SYNK_AUTH_HASHER') {
      w.kall.push({ hva: 'hashLes', url, init })
      if (lager === null) return { ok: false, status: 404, json: async () => ({}) }
      return { ok: true, status: 200, json: async () => ({ value: { computed: JSON.stringify(lager) } }) }
    }
    return indre(url, init)
  }
  return w
}
const lagretLager = (w) => {
  const k = w.kall.filter((k) => k.hva === 'dopplerSkriv').find((k) => JSON.parse(k.init.body).secrets.SYNK_AUTH_HASHER)
  return k ? JSON.parse(JSON.parse(k.init.body).secrets.SYNK_AUTH_HASHER) : undefined
}
const ENDR = ['--register', 'reg.json', '--modus', 'synk', '--endringssjekk']

test('endringssjekk uten endring: ingen refresh, ingen skriving, ingen verifisering, ingen Kuma', async () => {
  const w = hashVerden({ lager: { 'catering-captcha': sha(S_VERDI) } })
  const r = await kjorMain(w, ENDR, { register: register([vaultMal('a'), authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  const hva = w.hva()
  for (const h of ['oauth', 'turnstile', 'kuma', 'dopplerSkriv']) assert.ok(!hva.includes(h), `${h}: ${hva.join(',')}`)
  assert.ok(!hva.some((h) => h.startsWith('authSkriv') || h.startsWith('vault')), hva.join(','))
  assert.match(r.ut, /ingen endring/i)
})

test('endringssjekk med endret hash: refresh, skriver bare det målet og lagrer ny hash (aldri verdien)', async () => {
  const w = hashVerden({ lager: { 'catering-captcha': sha('gammel') } })
  const r = await kjorMain(w, ENDR, { register: register([vaultMal('a'), authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  const hva = w.hva()
  assert.ok(hva.includes('oauth'))
  assert.equal(hva.filter((h) => h.startsWith('authSkriv')).length, 1)
  assert.ok(!hva.some((h) => h.startsWith('vault')), 'Vault tas av nattkjøringen')
  assert.deepEqual(lagretLager(w), { 'catering-captcha': sha(S_VERDI) })
  for (const k of w.kall.filter((k) => k.hva === 'dopplerSkriv')) assert.ok(!k.init.body.includes(S_VERDI))
  assert.ok(!hva.includes('kuma'))
  utenOAuthLekkasje(r.ut + r.feil)
  utenSynkLekkasje(r.ut + r.feil)
})

test('endringssjekk: manglende hashlager (404) regnes som endring', async () => {
  const w = hashVerden({ lager: null })
  const r = await kjorMain(w, ENDR, { register: register([authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(w.hva().some((h) => h.startsWith('authSkriv')))
  assert.deepEqual(lagretLager(w), { 'catering-captcha': sha(S_VERDI) })
})

test('endringssjekk: feilet verifisering lagrer ikke hash, og andre hasher beholdes', async () => {
  const w = hashVerden({ lager: { annen: 'x', 'catering-captcha': sha('gammel') }, turnstile: ['invalid-input-secret'] })
  const r = await kjorMain(w, ENDR, { register: register([authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 1)
  assert.equal(lagretLager(w), undefined)
})

test('endringssjekk: lagring beholder hasher for andre mål', async () => {
  const w = hashVerden({ lager: { annen: 'x' } })
  await kjorMain(w, ENDR, { register: register([authCaptchaMal()]), env: H_ENV })
  assert.deepEqual(lagretLager(w), { annen: 'x', 'catering-captcha': sha(S_VERDI) })
})

test('webhook-kjøring (utløst av endring) hopper over Auth-mål med uendret hash, men kjører Vault', async () => {
  const w = hashVerden({ lager: { 'catering-captcha': sha(S_VERDI) }, vault: { a: 'ulik' } })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([vaultMal('a'), authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  const hva = w.hva()
  assert.ok(!hva.includes('oauth') && !hva.some((h) => h.startsWith('authSkriv')), hva.join(','))
  assert.ok(hva.includes('vaultSkriv:a'))
})

test('webhook-kjøring med endret hash skriver og lagrer hash', async () => {
  const w = hashVerden({ lager: {} })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring'], { register: register([authCaptchaMal()]), env: H_ENV })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(w.hva().some((h) => h.startsWith('authSkriv')))
  assert.deepEqual(lagretLager(w), { 'catering-captcha': sha(S_VERDI) })
})

test('skriv_auth (--bare-id) skriver selv om hashen er uendret, og lagrer hash', async () => {
  const w = hashVerden({ lager: { 'catering-captcha': sha(S_VERDI) } })
  const r = await kjorMain(w, ['--register', 'reg.json', '--modus', 'synk', '--utlost-av-endring', '--bare-id', '--filter', 'catering-captcha'], {
    register: register([authCaptchaMal()]),
    env: H_ENV,
  })
  assert.equal(r.kode, 0, r.ut + r.feil)
  assert.ok(w.hva().some((h) => h.startsWith('authSkriv')))
})

test('endringssjekk uten hashlager-konfig gir exit 1 uten kall', async () => {
  const w = hashVerden()
  const r = await kjorMain(w, ENDR, { register: register([authCaptchaMal()]), env: O_ENV })
  assert.equal(r.kode, 1)
  assert.equal(w.kall.length, 0)
  assert.match(r.feil, /hashlager/i)
})
