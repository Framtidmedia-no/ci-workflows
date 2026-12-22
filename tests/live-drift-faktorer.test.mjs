// FRA-2892: supabase-live-drift.yml skal være rød når telefon- eller WebAuthn-MFA er slått på i Supabase Auth, eller når
// feltet mangler. Kjører skriptet fra workflowen mot en falsk Management API. Trenger ikke Docker (katalogspørringene svarer
// tomt; de testes mot ekte Postgres i live-drift.test.sh). Kjør: node --test tests/live-drift-faktorer.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FELT = ['mfa_phone_enroll_enabled', 'mfa_phone_verify_enabled', 'mfa_web_authn_enroll_enabled', 'mfa_web_authn_verify_enabled']
const REF = 'abcdefghijklmnopqrst'
const HEMMELIG = 'HEMMELIG-SMTP-PASSORD'
const AV = { ...Object.fromEntries(FELT.map((f) => [f, false])), smtp_pass: HEMMELIG }

const WF = readFileSync(new URL('../.github/workflows/supabase-live-drift.yml', import.meta.url), 'utf8')
const SKRIPT = WF.split('# >>> drift\n')[1].split('# <<< drift')[0].replace(/^ {10}/gm, '')

let tmp, server, base
let auth = { kode: 200, kropp: AV }

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'faktorer-'))
  writeFileSync(join(tmp, 'drift.sh'), SKRIPT)
  server = createServer((req, res) => {
    const deler = []
    req.on('data', (d) => deler.push(d))
    req.on('end', () => {
      const svar = (kode, kropp) => { res.writeHead(kode, { 'Content-Type': 'application/json' }); res.end(typeof kropp === 'string' ? kropp : JSON.stringify(kropp)) }
      if (req.url === `/v1/projects/${REF}/config/auth`) return svar(auth.kode, auth.kropp)
      if (req.url === `/v1/projects/${REF}/database/query`) {
        return svar(201, /to_regclass/.test(Buffer.concat(deler).toString()) ? [{ finnes: false }] : [])
      }
      svar(404, {})
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.close(); rmSync(tmp, { recursive: true, force: true }) })

async function kjor(svar, env = {}) {
  auth = { kode: 200, ...svar }
  const p = spawn('bash', [join(tmp, 'drift.sh')], {
    env: { PATH: process.env.PATH, SUPABASE_ACCESS_TOKEN: 'x', REF_INPUT: REF, MILJO: 'test', WORKDIR: tmp, DRIFT_API_BASE: base, GITHUB_STEP_SUMMARY: join(tmp, 'sammendrag.md'), ...env },
  })
  let ut = ''
  p.stdout.on('data', (d) => (ut += d))
  p.stderr.on('data', (d) => (ut += d))
  const kode = await new Promise((r) => p.on('close', r))
  const sammendrag = (() => { try { return readFileSync(join(tmp, 'sammendrag.md'), 'utf8') } catch { return '' } })()
  rmSync(join(tmp, 'sammendrag.md'), { force: true })
  assert.ok(!ut.includes(HEMMELIG) && !sammendrag.includes(HEMMELIG), 'auth-konfigen lekket til utskriften')
  return { kode, ut, sammendrag }
}

test('alle fire av: grønn, og feltene skrives ut som usann', async () => {
  const r = await kjor({ kropp: AV })
  assert.equal(r.kode, 0, r.ut)
  for (const f of FELT) assert.match(r.ut, new RegExp(`${f}: usann`))
  assert.match(r.ut, /OK: ingen nye funn/)
})

for (const felt of FELT) {
  test(`${felt} sann: rød`, async () => {
    const r = await kjor({ kropp: { ...AV, [felt]: true } })
    assert.equal(r.kode, 1, r.ut)
    assert.match(r.ut, new RegExp(`::error::auth_mfa_faktortype: ${felt} er sann`))
    assert.match(r.sammendrag, new RegExp(felt))
    assert.doesNotMatch(r.ut, /OK: ingen nye funn/)
  })

  test(`${felt} mangler: rød med tydelig melding`, async () => {
    const kropp = { ...AV }
    delete kropp[felt]
    const r = await kjor({ kropp })
    assert.equal(r.kode, 1, r.ut)
    assert.match(r.ut, new RegExp(`::error::auth_mfa_faktortype: ${felt} mangler`))
  })
}

test('verdi som ikke er sann/usann er rød, og selve verdien skrives ikke ut', async () => {
  for (const verdi of [null, 'false', 0]) {
    const r = await kjor({ kropp: { ...AV, mfa_phone_verify_enabled: verdi } })
    assert.equal(r.kode, 1, r.ut)
    assert.match(r.ut, /mfa_phone_verify_enabled mangler/)
  }
  const r = await kjor({ kropp: { ...AV, mfa_phone_verify_enabled: HEMMELIG } })
  assert.equal(r.kode, 1)
})

test('auth-konfigen kan ikke leses: rød, ikke grønn', async () => {
  const r = await kjor({ kode: 403, kropp: { message: HEMMELIG } })
  assert.equal(r.kode, 1, r.ut)
  assert.match(r.ut, /\/config\/auth svarte 403/)
})

test('svar som ikke er JSON: rød uten utdrag av svaret', async () => {
  const r = await kjor({ kropp: HEMMELIG })
  assert.equal(r.kode, 1, r.ut)
  assert.match(r.ut, /kunne ikke tolkes/)
})

test('hopp-over slår ikke av kontrollen (bare tillatte-mfa-faktorer unntar)', async () => {
  const r = await kjor({ kropp: { ...AV, mfa_phone_enroll_enabled: true } }, { HOPP_OVER: 'auth_mfa_faktortype' })
  assert.equal(r.kode, 1, r.ut)
})

test('unntak gjelder bare den oppgitte faktortypen', async () => {
  const paa = { ...AV, mfa_phone_enroll_enabled: true, mfa_phone_verify_enabled: true }
  const unntatt = await kjor({ kropp: paa }, { TILLATTE_MFA: 'phone' })
  assert.equal(unntatt.kode, 0, unntatt.ut)
  assert.match(unntatt.ut, /mfa_phone_enroll_enabled: unntatt/)
  assert.equal((await kjor({ kropp: paa }, { TILLATTE_MFA: 'web_authn' })).kode, 1)
  const begge = await kjor({ kropp: { ...paa, mfa_web_authn_verify_enabled: true } }, { TILLATTE_MFA: ' phone , web_authn ' })
  assert.equal(begge.kode, 0, begge.ut)
})

test('ukjent verdi i unntaket er rød (skrivefeil skal ikke gå stille)', async () => {
  const r = await kjor({ kropp: AV }, { TILLATTE_MFA: 'webauthn' })
  assert.equal(r.kode, 1, r.ut)
  assert.match(r.ut, /ukjent verdi i tillatte-mfa-faktorer/)
})

test('workflowen kobler inputen til skriptet, med tomt unntak som standard', () => {
  assert.match(WF, /TILLATTE_MFA: \$\{\{ inputs\.tillatte-mfa-faktorer \}\}/)
  assert.match(WF, /tillatte-mfa-faktorer:\n(?: {8}.*\n)*? {8}default: ''/)
})
