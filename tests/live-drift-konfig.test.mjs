// FRA-2454: skjemalistene i _config.sqlinc avgjør hva live-sjekken ser. Alt som ikke leses fullt skal stoppe jobben, ellers
// blir den stille smalere enn pgTAP. Kjører skriptet fra workflowen mot en falsk Management API. Trenger ikke Docker.
// Kjør: node --test tests/live-drift-konfig.test.mjs
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REF = 'abcdefghijklmnopqrst'
const AV = Object.fromEntries(['phone', 'web_authn'].flatMap((t) => [[`mfa_${t}_enroll_enabled`, false], [`mfa_${t}_verify_enabled`, false]]))
const WF = readFileSync(new URL('../.github/workflows/supabase-live-drift.yml', import.meta.url), 'utf8')
const SKRIPT = WF.split('# >>> drift\n')[1].split('# <<< drift')[0].replace(/^ {10}/gm, '')

let tmp, server, base
let funn = []
before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'konfig-'))
  mkdirSync(join(tmp, 'supabase'))
  writeFileSync(join(tmp, 'drift.sh'), SKRIPT)
  server = createServer((req, res) => {
    const deler = []
    req.on('data', (d) => deler.push(d))
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (req.url.endsWith('/config/auth')) return res.end(JSON.stringify(AV))
      res.end(JSON.stringify(/to_regclass/.test(Buffer.concat(deler).toString()) ? [{ finnes: false }] : funn))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}`
})
after(() => { server.close(); rmSync(tmp, { recursive: true, force: true }) })

function kjor(konfig) {
  writeFileSync(join(tmp, 'supabase/_config.sqlinc'), konfig)
  return new Promise((ferdig) => {
    let ut = ''
    const p = spawn('bash', [join(tmp, 'drift.sh')], {
      env: { PATH: process.env.PATH, SUPABASE_ACCESS_TOKEN: 'x', REF_INPUT: REF, DRIFT_API_BASE: base, WORKDIR: tmp, CONFIG_FILE: 'supabase/_config.sqlinc' },
    })
    p.stdout.on('data', (d) => { ut += d })
    p.stderr.on('data', (d) => { ut += d })
    p.on('close', (kode) => ferdig({ kode, ut }))
  })
}

const LESBARE = {
  'vanlig form': "insert into tests_skjemaer values ('public'), ('crm') on conflict do nothing;",
  'store bokstaver': "INSERT INTO TESTS_SKJEMAER VALUES ('crm') ON CONFLICT DO NOTHING;",
  'skjemakvalifisert og sitert': `insert into pg_temp."tests_skjemaer" ("skjema") values ('crm');`,
  'privat liste med konfliktmål': "insert into tests_private_skjemaer (skjema) values\n  ('crm') -- jobbkø\non conflict (skjema) do nothing;",
  'blokkommentar rett foran': "/* godkjent; se sak */\ninsert into tests_skjemaer values ('crm');",
  'blokkommentar i setningen': "insert /* x */ into/**/tests_skjemaer values ('crm') /* y */;",
  'med create table foran': "create temp table if not exists tests_skjemaer (skjema text primary key);\ninsert into tests_skjemaer values ('crm');",
}
for (const [navn, konfig] of Object.entries(LESBARE)) {
  test(`leses: ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 0, ut)
    assert.match(ut, /Sjekker skjemaene: public, crm\n/)
  })
}

const ULESELIGE = {
  'uttrykk i én av radene': "insert into tests_skjemaer values ('crm'), (lower('CRM_DEL'));",
  'løs tekst i values': "insert into tests_skjemaer values ('crm'), 'crm_del';",
  'select i stedet for values': "insert into tests_skjemaer select 'crm';",
  'annen kolonne enn skjema': "insert into tests_skjemaer (navn) values ('crm');",
  'to kolonner': "insert into tests_skjemaer values ('crm', 'x');",
  'returning etter values': "insert into tests_private_skjemaer values ('crm') returning *;",
  'create table as': "create temp table tests_skjemaer as select 'crm'::text as skjema;",
  'do-blokk': "do $$ begin insert into tests_skjemaer values ('crm'); end $$;",
}
for (const [navn, konfig] of Object.entries(ULESELIGE)) {
  test(`stopper: ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 1, ut)
    assert.match(ut, /Kunne ikke lese skjemalisten/)
  })
}

test('stopper: ugyldig skjemanavn når ikke SQL', async () => {
  const { kode, ut } = await kjor("insert into tests_skjemaer values ('crm'') or (''1');")
  assert.equal(kode, 1, ut)
  assert.match(ut, /Ugyldig skjemanavn/)
})

// Live-sjekken leser bare hovedfila. En include ville gitt færre skjemaer uten feil, så den stopper jobben.
const METAKOMMANDOER = {
  '\\ir alene': '\\ir skjemaer.sqlinc',
  '\\i etter SQL på samme linje': "select 1 \\i skjemaer.sqlinc",
  '\\include_relative etter streng med --': "select '--'; \\include_relative skjemaer.sqlinc",
}
for (const [navn, konfig] of Object.entries(METAKOMMANDOER)) {
  test(`stopper: ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 1, ut)
    assert.match(ut, /psql-kommando/)
  })
}

test('leses: backslash i en ren kommentarlinje stopper ikke', async () => {
  const { kode, ut } = await kjor("-- synkes ikke, se \\ir i testene\ninsert into tests_skjemaer values ('crm');")
  assert.equal(kode, 0, ut)
})

// Kommentarer fjernes før vakten, men bare ekte kommentarer: en streng eller blokkommentar kan ikke skjule en include.
const KOMMENTARER = {
  'etter en gyldig insert på samme linje': "insert into tests_skjemaer values ('crm'); -- se \\ir i pgTAP",
  'i blokkommentar etter setningen': "insert into tests_skjemaer values ('crm');\n/* bruk ikke \\ir her */",
}
for (const [navn, konfig] of Object.entries(KOMMENTARER)) {
  test(`leses: backslash i kommentar ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 0, ut)
    assert.match(ut, /Sjekker skjemaene: public, crm\n/)
  })
}
const SKJULT = {
  "apostrof i blokkommentar foran streng med --": "/* ' */ select '--'; \\ir skjemaer.sqlinc",
  'dollarsitert streng med --': "select $$ -- $$; \\ir skjemaer.sqlinc",
  'identifikator med --': 'select 1 as "a--b"; \\ir skjemaer.sqlinc',
  'blokkommentar med --': "/* -- */ \\ir skjemaer.sqlinc",
}
for (const [navn, konfig] of Object.entries(SKJULT)) {
  test(`stopper: include etter ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 1, ut)
    assert.match(ut, /psql-kommando/)
  })
}

// Lesingen følger psql: nestede blokkommentarer, $ i navn og vognretur. Alt uvanlig stopper.
const OMGAAELSER = {
  'nestet blokkommentar': "/* /* */ -- */ \\ir skjemaer.sqlinc",
  '$$ rett etter et navn': "select 1 as a$$, '$$ --'; \\ir skjemaer.sqlinc",
  'kommentar avsluttet med vognretur': "select 1; -- x\r\\ir skjemaer.sqlinc",
  'blokkommentar uten slutt': "insert into tests_skjemaer values ('crm');\n/* /* */",
  'streng uten slutt': "insert into tests_skjemaer values ('crm');\nselect '-- ",
  'dollarsitat uten slutt': "insert into tests_skjemaer values ('crm');\ndo $$ begin",
}
for (const [navn, konfig] of Object.entries(OMGAAELSER)) {
  test(`stopper: ${navn}`, async () => {
    const { kode, ut } = await kjor(konfig)
    assert.equal(kode, 1, ut)
    assert.doesNotMatch(ut, /Sjekker skjemaene/)
  })
}

const UTKOMMENTERT = {
  'blokkommentar': "/* gammelt:\n;insert into tests_rls_unntak values ('x');\n*/",
  'nestet blokkommentar': "/* /* */ ; insert into tests_rls_unntak values ('x'); */",
  'kommentar i do-blokk': "do $$ begin\n  -- gammelt; insert into tests_rls_unntak values ('x');\nend $$;",
  'streng': "select $q$; insert into tests_rls_unntak values ('x');$q$;",
}
for (const [navn, konfig] of Object.entries(UTKOMMENTERT)) {
  test(`unntak teller ikke: ${navn}`, async () => {
    funn = [{ kind: 'rls_av', skjema: 'public', navn: 'public.x', detalj: '' }]
    const { kode, ut } = await kjor(konfig)
    funn = []
    assert.equal(kode, 1, ut)
    assert.match(ut, /rls_av: public\.x/)
  })
}

test('unntak teller: vanlig insert etter en kommentarlinje og en streng med semikolon', async () => {
  funn = [{ kind: 'rls_av', skjema: 'public', navn: 'public.x', detalj: '' }]
  const { kode, ut } = await kjor("-- godkjent; se sak\nselect 'a;b';\ninsert into tests_rls_unntak values ('x') on conflict do nothing; -- ja")
  funn = []
  assert.equal(kode, 0, ut)
})

test('utkommentert skjemaliste teller ikke', async () => {
  const { kode, ut } = await kjor("insert into tests_skjemaer values ('crm');\n/* x; insert into tests_skjemaer values ('borte'); */")
  assert.equal(kode, 0, ut)
  assert.match(ut, /Sjekker skjemaene: public, crm\n/)
})

test('unntak teller: blokkommentar rett foran insert', async () => {
  funn = [{ kind: 'rls_av', skjema: 'public', navn: 'public.x', detalj: '' }]
  const { kode, ut } = await kjor("/* godkjent /* av Frank */; */ insert into tests_rls_unntak values ('x') on conflict do nothing;")
  funn = []
  assert.equal(kode, 0, ut)
})
