// Selvtest for scripts/dependency-sak/sak.mjs og dependency-sak.yml (FRA-2767).
// Kjøres med: node --test tests/dependency-sak.test.mjs
//
// a) security uten major: ingen sak ved opened; sak bare etter 48 t eller ved rød CI (planlagt kjøring)
// b) saken lukkes eller får kommentar når PR-en merges
// c) én sak per GHSA/CVE per Linear-team, PR-ene som vedlegg, tittel «Sikkerhet: <pakke> <fra> → <til> (<GHSA>) i N repoer»
// d) samtidige kjøringer i flere repoer gir ikke doble saker
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import {
  kjor, sarbarhetsIder, nokkel, sakId, pakkeInfo, trengerSak, beregnSak, vurderLukking, linearKlient, VENT_TIMER,
} from '../scripts/dependency-sak/sak.mjs'

const NAA = Date.parse('2026-12-18T12:00:00Z')
const timerSiden = (t) => new Date(NAA - t * 3_600_000).toISOString()
const GHSA = 'GHSA-3924-r96c-gp9w'
const CVE = 'CVE-2026-141514'

// Renovate-PR slik GitHub leverer den (felt vi bruker), med PR-tekst i Renovates format.
function pr({ repo = 'Framtidmedia-no/Elavit', nr = 61, labels = ['security'], timer = 1, sha = 'a'.repeat(40), pakke = 'minimatch', fra = '^11.0.1', til = '^11.0.10', ider = `[${CVE}](https://nvd.nist.gov/vuln/detail/${CVE}) / [${GHSA}](https://redirect.github.com/advisories/${GHSA})`, merged } = {}) {
  return {
    number: nr,
    html_url: `https://github.com/${repo}/pull/${nr}`,
    title: `chore(deps): update dependency ${pakke} to ${til} [security]`,
    body: `| Package | Change | Age | Confidence |\n|---|---|---|---|\n| [${pakke}](https://redirect.github.com/x) | [\`${fra}\` → \`${til}\`](https://renovatebot.com/diffs/npm/x) | ![age](x) | ![c](x) |\n\n### Testvarsel\n${ider}\n`,
    user: { login: 'renovate[bot]' },
    labels: labels.map((name) => ({ name })),
    state: 'open',
    created_at: timerSiden(timer),
    head: { sha },
    ...(merged === undefined ? {} : { merged, state: 'closed' }),
  }
}

// Falsk Linear: håndhever unik saks-ID som det ekte API-et, og gir fra seg kontrollen mellom hvert kall
// (setImmediate) så samtidige kjøringer flettes inn i hverandre.
function fakeLinear(teams = ['FRA', 'GR', 'MOBILE']) {
  const saker = new Map()
  let teller = 0
  const tikk = () => new Promise((r) => setImmediate(r))
  const ut = (s) => ({ id: s.id, identifier: s.identifier, tittel: s.tittel, beskrivelse: s.beskrivelse, tilstandType: s.tilstandType, vedlegg: [...s.vedlegg.values()].map((v) => structuredClone(v)) })
  return {
    saker,
    alle: () => [...saker.values()],
    async team(key) { await tikk(); return teams.includes(key) ? { id: `team-${key}`, key, ferdigState: 'completed', backlogState: 'backlog', triageState: 'triage' } : null },
    async sak(id) { await tikk(); const s = saker.get(id); return s ? ut(s) : null },
    async lagSak(input) {
      await tikk()
      const id = input.id ?? `auto-${++teller}`
      if (saker.has(id)) throw new Error('Entity with this id already exists')
      const identifier = `${input.teamId.slice(5)}-${++teller}`
      saker.set(id, { id, identifier, teamId: input.teamId, tittel: input.title, beskrivelse: input.description, prioritet: input.priority, tilstandType: input.stateId ?? 'backlog', vedlegg: new Map(), kommentarer: [] })
      return { id, identifier }
    },
    async oppdaterSak(id, i) {
      await tikk()
      const s = saker.get(id)
      if (i.title !== undefined) s.tittel = i.title
      if (i.description !== undefined) s.beskrivelse = i.description
      if (i.stateId) s.tilstandType = i.stateId
    },
    async vedlegg(issueId, { url, title, subtitle, metadata }) {
      await tikk()
      const s = saker.get(issueId)
      const gammelt = s.vedlegg.get(url)
      s.vedlegg.set(url, { url, title, subtitle, metadata, createdAt: gammelt?.createdAt ?? new Date(1e12 + ++teller * 1000).toISOString() })
    },
    async sakerForUrl(url) {
      await tikk()
      return [...saker.values()].filter((s) => s.vedlegg.has(url)).map((s) => ({ id: s.id, identifier: s.identifier, tilstandType: s.tilstandType, metadata: s.vedlegg.get(url).metadata }))
    },
    async kommenter(id, body) { await tikk(); saker.get(id).kommentarer.push(body) },
  }
}

function fakeGithub({ prer = {}, rod = new Set() } = {}) {
  return {
    apnePrer: async (repo) => prer[repo] ?? [],
    ciRod: async (_repo, sha) => rod.has(sha),
  }
}

const stille = () => {}
async function kjorPr(linear, p, action, { repo = p.html_url.split('/').slice(3, 5).join('/'), teamKey = 'FRA', apne = action === 'closed' ? [] : [p] } = {}) {
  const input = { hendelse: 'pull_request', event: { action, pull_request: p }, repo, teamKey, linear, github: fakeGithub({ prer: { [repo]: apne } }), naa: NAA, logg: stille }
  await kjor({ ...input, modus: 'enkeltsaker' })
  if (p.labels.some((label) => (label.name ?? label) === 'major')) await kjor({ ...input, modus: 'samlesak' })
}
async function kjorPlan(linear, repo, prer, { teamKey = 'FRA', rod } = {}) {
  const input = { hendelse: 'schedule', event: {}, repo, teamKey, linear, github: fakeGithub({ prer: { [repo]: prer }, rod }), naa: NAA, logg: stille }
  await kjor({ ...input, modus: 'enkeltsaker' })
  await kjor({ ...input, modus: 'samlesak' })
}

test('en forsinket åpnehendelse bruker dagens PR-liste og lar den lukkede samlesaken stå', async () => {
  const linear = fakeLinear()
  const p = pr({ repo: 'o/a', labels: ['major'] })
  await kjorPr(linear, p, 'opened')
  await kjorPr(linear, { ...p, state: 'closed', merged: true }, 'closed')
  await kjorPr(linear, p, 'opened', { apne: [] })
  const [samlesak] = linear.alle()
  assert.equal(samlesak.tilstandType, 'completed')
  assert.ok(!samlesak.beskrivelse.includes(p.html_url))
})

test('planlagt kjøring samler åpne majors per repo og holder sikkerhets-PR-er utenfor', async () => {
  const linear = fakeLinear()
  const a = pr({ repo: 'o/a', nr: 1, labels: ['major'] })
  const b = pr({ repo: 'o/a', nr: 2, labels: ['major'] })
  const c = pr({ repo: 'o/a', nr: 3, labels: ['major', 'security'] })
  const d = pr({ repo: 'o/b', nr: 4, labels: ['major'] })
  await Promise.all([kjorPlan(linear, 'o/a', [a, b, c]), kjorPlan(linear, 'o/a', [a, b, c])])
  await kjorPlan(linear, 'o/b', [d])
  const [samlesak, annetRepo] = linear.alle()
  assert.equal(linear.alle().length, 2)
  assert.equal(samlesak.tittel, 'Major-oppdateringer: o/a')
  assert.equal(samlesak.tilstandType, 'backlog')
  assert.ok(samlesak.beskrivelse.includes(a.html_url))
  assert.ok(samlesak.beskrivelse.includes(b.html_url))
  assert.ok(!samlesak.beskrivelse.includes(c.html_url))
  assert.equal(annetRepo.tittel, 'Major-oppdateringer: o/b')
  await kjorPlan(linear, 'o/a', [b, c])
  assert.ok(!samlesak.beskrivelse.includes(a.html_url))
  await kjorPlan(linear, 'o/a', [c])
  assert.equal(samlesak.tilstandType, 'completed')
  await kjorPlan(linear, 'o/a', [a, c])
  assert.equal(samlesak.tilstandType, 'backlog')
  assert.equal(linear.alle().length, 2)
})

// ---------- rene funksjoner ----------

test('sarbarhetsIder finner GHSA og CVE, normaliserer og fjerner duplikater', () => {
  const ider = sarbarhetsIder(`x ${GHSA.toUpperCase()} y ${GHSA} cve-2026-141514 GHSA-25mm-r35j-6hgm`)
  assert.deepEqual(ider, { ghsa: ['GHSA-25mm-r35j-6hgm', GHSA], cve: [CVE] })
  assert.equal(nokkel(ider), 'GHSA-25mm-r35j-6hgm')
  assert.equal(nokkel({ ghsa: [], cve: [CVE] }), CVE)
  assert.equal(nokkel(sarbarhetsIder('ingen id')), null)
})

test('sakId er deterministisk per team og sårbarhet, i UUID v4-format', () => {
  const a = sakId('FRA', GHSA)
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(a, sakId('fra', GHSA))
  assert.notEqual(a, sakId('GR', GHSA), 'eget team gir egen sak')
  assert.notEqual(a, sakId('FRA', 'GHSA-25mm-r35j-6hgm'))
})

test('pakkeInfo leser Renovates tabell og faller tilbake til tittelen', () => {
  assert.deepEqual(pakkeInfo(pr()), { pakke: 'minimatch', fra: '^11.0.1', til: '^11.0.10' })
  assert.deepEqual(pakkeInfo(pr({ pakke: '@sentry/nextjs', fra: '10.75.1', til: '10.75.2' })), { pakke: '@sentry/nextjs', fra: '10.75.1', til: '10.75.2' })
  assert.deepEqual(pakkeInfo({ title: 'fix(deps): update dependency next to v16.4.1 [security]', body: '' }), { pakke: 'next', fra: '?', til: 'v16.4.1' })
  assert.deepEqual(pakkeInfo({ title: 'x', body: '| [a|b](x) | [`1` → `2`](y) |' }).pakke, 'ukjent pakke')
})

test('a) trengerSak: grønn og under 48 t venter, 48 t eller rød CI gir sak, major og andre PR-er aldri', () => {
  assert.equal(trengerSak(pr({ timer: 10 }), { naa: NAA, ciRod: false }).sak, false)
  assert.equal(trengerSak(pr({ timer: VENT_TIMER - 0.1 }), { naa: NAA, ciRod: false }).sak, false)
  assert.deepEqual(trengerSak(pr({ timer: VENT_TIMER }), { naa: NAA, ciRod: false }), { sak: true, grunn: 'åpen i 48 timer' })
  assert.deepEqual(trengerSak(pr({ timer: 1 }), { naa: NAA, ciRod: true }), { sak: true, grunn: 'rød CI' })
  assert.equal(trengerSak(pr({ timer: 100, labels: ['security', 'major'] }), { naa: NAA, ciRod: true }).sak, false)
  assert.equal(trengerSak({ ...pr({ timer: 100 }), user: { login: 'frlund3' } }, { naa: NAA, ciRod: true }).sak, false)
})

test('beregnSak lager tittel i FRA-2691-formatet og renser verdier fra PR-en', () => {
  const v = (repo, nr, tilstand = 'åpen') => ({ url: `https://github.com/${repo}/pull/${nr}`, createdAt: `2026-12-18T0${nr}:00:00Z`, metadata: { dependencySak: 'sikkerhet', nokkel: GHSA, ider: [GHSA, CVE], repo, pr: nr, pakke: 'minimatch', fra: '^11.0.1', til: '^11.0.10', tilstand, grunn: 'rød CI' } })
  assert.equal(beregnSak([v('o/a', 1)]).tittel, `Sikkerhet: minimatch ^11.0.1 → ^11.0.10 (${GHSA}) i 1 repo`)
  const b = beregnSak([v('o/b', 2), v('o/a', 1), v('o/a', 3)])
  assert.equal(b.tittel, `Sikkerhet: minimatch ^11.0.1 → ^11.0.10 (${GHSA}) i 2 repoer`)
  assert.match(b.beskrivelse, new RegExp(`\\*\\*Sårbarhet:\\*\\* ${CVE}, ${GHSA}`))
  assert.equal(b.beskrivelse.split('\n').filter((l) => l.startsWith('| o/')).length, 3)
  const ond = { ...v('o/a', 1), url: 'javascript:alert(1)', metadata: { ...v('o/a', 1).metadata, pakke: 'x|y\n[z](http://e)', grunn: '| <img>' } }
  const r = beregnSak([ond])
  assert.ok(!r.beskrivelse.includes('javascript:'), 'ugyldig URL lenkes ikke')
  assert.ok(!/\n\| .*<img>/.test(r.beskrivelse) && !r.tittel.includes('|') && !r.tittel.includes('\n'))
  assert.equal(vurderLukking([v('o/a', 1, 'merget'), v('o/b', 2, 'åpen')]), 'apen')
  assert.equal(vurderLukking([v('o/a', 1, 'merget'), v('o/b', 2, 'lukket')]), 'lukk')
  assert.equal(vurderLukking([v('o/a', 1, 'lukket')]), 'venter')
})

// ---------- a) ingen sak ved opened, bare etter 48 t eller rød CI ----------

test('a) sikkerhets-PR uten major: opened og labeled lager ingen sak', async () => {
  const linear = fakeLinear()
  await kjorPr(linear, pr(), 'opened')
  await kjorPr(linear, pr(), 'labeled')
  assert.equal(linear.alle().length, 0)
})

test('a) major oppdaterer samlesaken og sikkerhets-major lager egen Triage-sak', async () => {
  const linear = fakeLinear()
  const a = pr({ nr: 1, labels: ['dependencies', 'major'] })
  const b = pr({ nr: 2, labels: ['major'] })
  const sikkerhet = { ...b, labels: ['security', 'major'] }
  await kjorPr(linear, a, 'opened')
  await kjorPr(linear, b, 'opened', { apne: [a, b] })
  assert.ok(linear.alle()[0].beskrivelse.includes(b.html_url))
  await kjorPr(linear, sikkerhet, 'labeled', { apne: [a, sikkerhet] })
  await kjorPr(linear, sikkerhet, 'labeled', { apne: [a, sikkerhet] })
  const [major, sikkerhetMajor] = linear.alle()
  assert.equal(linear.alle().length, 2)
  assert.equal(major.tilstandType, 'backlog')
  assert.equal(major.prioritet, 3)
  assert.ok(!major.beskrivelse.includes(b.html_url))
  assert.match(sikkerhetMajor.tittel, /^Sikkerhetsfiks: /)
  assert.equal(sikkerhetMajor.tilstandType, 'triage')
  assert.equal(sikkerhetMajor.prioritet, 2)
})

test('a) planlagt kjøring: grønn PR under 48 t gir ingen sak, 48 t gir sak, rød CI gir sak med en gang', async () => {
  const linear = fakeLinear()
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [pr({ timer: 20 })])
  assert.equal(linear.alle().length, 0)
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [pr({ timer: 49 })])
  assert.equal(linear.alle().length, 1)
  assert.equal(linear.alle()[0].tilstandType, 'triage')
  const rod = 'b'.repeat(40)
  const linear2 = fakeLinear()
  await kjorPlan(linear2, 'Framtidmedia-no/Norbruk', [pr({ repo: 'Framtidmedia-no/Norbruk', nr: 7, timer: 2, sha: rod })], { rod: new Set([rod]) })
  assert.equal(linear2.alle().length, 1)
  assert.match(linear2.alle()[0].beskrivelse, /rød CI/)
})

test('a) akseptanse: grønn sikkerhets-PR på patch/minor som merges innen 48 t gir aldri sak', async () => {
  const linear = fakeLinear()
  const p = pr({ timer: 1 })
  await kjorPr(linear, p, 'opened')
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [p])
  await kjorPr(linear, { ...p, merged: true, state: 'closed' }, 'closed')
  assert.equal(linear.alle().length, 0)
})

test('a) planlagt kjøring hopper over majors og PR-er som ikke er fra Renovate', async () => {
  const linear = fakeLinear()
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [pr({ timer: 99, labels: ['security', 'major'] }), { ...pr({ nr: 9, timer: 99 }), user: { login: 'frlund3' } }])
  assert.equal(linear.alle().length, 0)
})

// ---------- c) én sak per sårbarhet per team ----------

test('c) samme GHSA i tre repoer gir én sak med alle PR-ene som vedlegg', async () => {
  const linear = fakeLinear()
  for (const [repo, nr] of [['Framtidmedia-no/Elavit', 61], ['Framtidmedia-no/Norbruk', 222], ['Framtidmedia-no/Somify', 990]]) {
    await kjorPlan(linear, repo, [pr({ repo, nr, timer: 50 })])
    await kjorPlan(linear, repo, [pr({ repo, nr, timer: 74 })]) // neste dag: ingen nye saker eller vedlegg
  }
  const saker = linear.alle()
  assert.equal(saker.length, 1)
  const [sak] = saker
  assert.equal(sak.id, sakId('FRA', GHSA))
  assert.equal(sak.vedlegg.size, 3)
  assert.equal(sak.tittel, `Sikkerhet: minimatch ^11.0.1 → ^11.0.10 (${GHSA}) i 3 repoer`)
  assert.match(sak.beskrivelse, /Framtidmedia-no\/Norbruk \| \[#222\]\(https:\/\/github\.com\/Framtidmedia-no\/Norbruk\/pull\/222\)/)
})

test('c) dedupliseringen er per Linear-team', async () => {
  const linear = fakeLinear()
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [pr({ timer: 50 })], { teamKey: 'FRA' })
  await kjorPlan(linear, 'Gange-Rolv-AS/GangeRolv-Drift', [pr({ repo: 'Gange-Rolv-AS/GangeRolv-Drift', nr: 5, timer: 50 })], { teamKey: 'GR' })
  assert.deepEqual(linear.alle().map((s) => s.id).sort(), [sakId('FRA', GHSA), sakId('GR', GHSA)].sort())
  assert.ok(linear.alle().every((s) => s.tittel.endsWith('i 1 repo')))
})

test('c) uten GHSA dedupliseres det på CVE, uten noen ID lages sak per PR', async () => {
  const linear = fakeLinear()
  await kjorPlan(linear, 'o/a', [pr({ repo: 'o/a', nr: 1, timer: 50, ider: `[${CVE}](x)` })])
  await kjorPlan(linear, 'o/b', [pr({ repo: 'o/b', nr: 2, timer: 50, ider: `[${CVE}](x)` })])
  assert.equal(linear.alle().length, 1)
  assert.match(linear.alle()[0].tittel, new RegExp(`\\(${CVE}\\) i 2 repoer$`))
  const linear2 = fakeLinear()
  await kjorPlan(linear2, 'o/a', [pr({ repo: 'o/a', nr: 1, timer: 50, ider: 'ingen' })])
  await kjorPlan(linear2, 'o/a', [pr({ repo: 'o/a', nr: 1, timer: 70, ider: 'ingen' })])
  assert.equal(linear2.alle().length, 1)
  assert.match(linear2.alle()[0].tittel, /^Sikkerhetsfiks: /)
})

test('c) PR som allerede har en sak (f.eks. fra gammel dependency-sak) får ikke en sak til', async () => {
  const linear = fakeLinear()
  const p = pr({ timer: 50 })
  const gammel = await linear.lagSak({ teamId: 'team-FRA', title: 'Sikkerhetsfiks: gammel', description: '', priority: 2 })
  await linear.vedlegg(gammel.id, { url: p.html_url, title: 'PR #61', metadata: {} })
  await kjorPlan(linear, 'Framtidmedia-no/Elavit', [p])
  assert.equal(linear.alle().length, 1)
})

// ---------- b) lukking ved merge ----------

test('b) sårbarhetssaken lukkes når siste PR merges, med kommentar for hver', async () => {
  const linear = fakeLinear()
  const a = pr({ repo: 'o/a', nr: 1, timer: 50 })
  const b = pr({ repo: 'o/b', nr: 2, timer: 50 })
  await kjorPlan(linear, 'o/a', [a])
  await kjorPlan(linear, 'o/b', [b])
  await kjorPr(linear, { ...a, merged: true }, 'closed')
  let [sak] = linear.alle()
  assert.equal(sak.tilstandType, 'triage', 'o/b er fortsatt åpen')
  assert.equal(sak.vedlegg.get(a.html_url).metadata.tilstand, 'merget')
  await kjorPr(linear, { ...b, merged: true }, 'closed')
  ;[sak] = linear.alle()
  assert.equal(sak.tilstandType, 'completed')
  assert.equal(sak.kommentarer.length, 2)
  assert.match(sak.kommentarer[1], /o\/b: https:\/\/github\.com\/o\/b\/pull\/2 er merget/)
  assert.match(sak.beskrivelse, /\| merget \|/)
})

test('b) PR lukket uten merge: kommentar, saken står åpen', async () => {
  const linear = fakeLinear()
  const a = pr({ repo: 'o/a', nr: 1, timer: 50 })
  await kjorPlan(linear, 'o/a', [a])
  await kjorPr(linear, { ...a, merged: false }, 'closed')
  const [sak] = linear.alle()
  assert.equal(sak.tilstandType, 'triage')
  assert.match(sak.kommentarer[0], /lukket uten merge/)
})

test('b) en eldre per-PR-sak for major lukkes fortsatt ved merge', async () => {
  const linear = fakeLinear()
  const m = pr({ nr: 3, labels: ['major'] })
  const gammel = await linear.lagSak({ teamId: 'team-FRA', title: 'Major-oppdatering: gammel', stateId: 'triage' })
  await linear.vedlegg(gammel.id, { url: m.html_url, title: 'PR #3', metadata: { dependencySak: 'pr' } })
  const meldtFeil = await linear.lagSak({ teamId: 'team-FRA', title: 'Meld feil', stateId: 'triage' })
  await linear.vedlegg(meldtFeil.id, { url: m.html_url, title: 'PR #3', metadata: {} })
  await kjorPr(linear, { ...m, merged: true }, 'closed')
  const [sak, manuell] = linear.alle()
  assert.equal(sak.tilstandType, 'completed')
  assert.match(sak.kommentarer[0], /merget/)
  assert.equal(manuell.tilstandType, 'triage')
  assert.deepEqual(manuell.kommentarer, [])
})

test('b) lukket sårbarhetssak gjenåpnes når en ny PR for samme sårbarhet havner der', async () => {
  const linear = fakeLinear()
  const a = pr({ repo: 'o/a', nr: 1, timer: 50 })
  await kjorPlan(linear, 'o/a', [a])
  await kjorPr(linear, { ...a, merged: true }, 'closed')
  assert.equal(linear.alle()[0].tilstandType, 'completed')
  await kjorPlan(linear, 'o/c', [pr({ repo: 'o/c', nr: 4, timer: 50 })])
  const [sak] = linear.alle()
  assert.equal(sak.tilstandType, 'triage')
  assert.match(sak.tittel, /i 2 repoer$/)
})

// ---------- d) samtidige kjøringer på tvers av repoer ----------

test('d) fem samtidige planlagte kjøringer i fem repoer gir én sak med fem vedlegg', async () => {
  const linear = fakeLinear()
  const repoer = ['o/a', 'o/b', 'o/c', 'o/d', 'o/e']
  await Promise.all(repoer.map((repo, i) => kjorPlan(linear, repo, [pr({ repo, nr: i + 1, timer: 50 })])))
  const saker = linear.alle()
  assert.equal(saker.length, 1, `forventet én sak, fikk ${saker.map((s) => s.tittel).join(' / ')}`)
  assert.equal(saker[0].vedlegg.size, 5)
  assert.equal(saker[0].tittel, `Sikkerhet: minimatch ^11.0.1 → ^11.0.10 (${GHSA}) i 5 repoer`)
})

test('d) uten den deterministiske ID-en ville kappløpet gitt doble saker (testen fanger det)', async () => {
  // Kontroll av testoppsettet: en Linear som ignorerer klientens ID (slik en naiv «søk, så opprett» ville oppført seg)
  // gir flere saker ved samtidige kjøringer. Beviser at testen over faktisk utøver kappløpet.
  const linear = fakeLinear()
  const lag = linear.lagSak
  const sak = linear.sak
  const alias = new Map()
  let n = 0
  linear.lagSak = (input) => {
    const ekte = `${input.id}-${++n}`
    alias.set(input.id, ekte)
    return lag({ ...input, id: ekte })
  }
  linear.sak = (id) => sak(alias.get(id) ?? id)
  const vedlegg = linear.vedlegg
  linear.vedlegg = (id, v) => vedlegg(alias.get(id) ?? id, v)
  const oppdater = linear.oppdaterSak
  linear.oppdaterSak = (id, i) => oppdater(alias.get(id) ?? id, i)
  await Promise.all(['o/a', 'o/b', 'o/c'].map((repo, i) => kjorPlan(linear, repo, [pr({ repo, nr: i + 1, timer: 50 })])))
  assert.ok(linear.alle().length > 1, 'kappløpet ble ikke utøvd')
})

test('d) samtidige merge-hendelser lukker saken nøyaktig én gang', async () => {
  const linear = fakeLinear()
  const prer = ['o/a', 'o/b', 'o/c'].map((repo, i) => pr({ repo, nr: i + 1, timer: 50 }))
  for (const p of prer) await kjorPlan(linear, p.html_url.split('/').slice(3, 5).join('/'), [p])
  await Promise.all(prer.map((p) => kjorPr(linear, { ...p, merged: true }, 'closed')))
  const [sak] = linear.alle()
  assert.equal(linear.alle().length, 1)
  assert.equal(sak.tilstandType, 'completed')
  assert.ok([...sak.vedlegg.values()].every((v) => v.metadata.tilstand === 'merget'))
})

// ---------- Linear-klienten ----------

test('linearKlient: ukjent sak gir null, ID sendes til issueCreate, data går bare som variabler', async () => {
  const kall = []
  const hent = async (_url, { body }) => {
    const { query, variables } = JSON.parse(body)
    kall.push({ query, variables })
    if (query.includes('issue(id:')) return { ok: true, json: async () => ({ data: { issue: null }, errors: [{ message: 'Entity not found: Issue' }] }) }
    if (query.includes('issueCreate')) return { ok: true, json: async () => ({ data: { issueCreate: { success: true, issue: { id: variables.i.id, identifier: 'FRA-1' } } } }) }
    return { ok: true, json: async () => ({ data: null, errors: [{ message: 'Rate limited' }] }) }
  }
  const l = linearKlient('nokkel', hent)
  assert.equal(await l.sak('x'), null)
  const id = sakId('FRA', GHSA)
  assert.deepEqual(await l.lagSak({ id, teamId: 't', title: 'a"b', description: '${{ x }}', priority: 2 }), { id, identifier: 'FRA-1' })
  assert.ok(kall.every((k) => !k.query.includes('a"b') && !k.query.includes('${{')))
  await assert.rejects(l.kommenter('x', 'y'), /Rate limited/)
})

// ---------- workflowet ----------

test('workflowet kjører samlesynk i samme kø per repo for alle hendelser', () => {
  const wf = readFileSync(new URL('../.github/workflows/dependency-sak.yml', import.meta.url), 'utf8')
  assert.match(wf, /group: cw-dependency-sak-\$\{\{ github\.repository \}\}-\$\{\{ matrix\.modus == 'samlesak' && 'samlesak' \|\| github\.event\.pull_request\.number \|\| github\.event_name \}\}\n\s+cancel-in-progress: false/)
  assert.match(wf, /MODUS: \$\{\{ matrix\.modus \}\}/)
})

test('workflowet: ubetrodd PR-data aldri i ${{ }} i run:, minste rettigheter, egne engangs-VM-er bak fork- og eiervakt', () => {
  const wf = readFileSync(new URL('../.github/workflows/dependency-sak.yml', import.meta.url), 'utf8')
  // PR-tittel og -tekst leses fra hendelsesfila i skriptet, aldri via uttrykk i workflowet.
  assert.doesNotMatch(wf, /\$\{\{[^}]*pull_request\.(title|body)/)
  for (const blokk of wf.split(/\n\s+run: \|/).slice(1)) {
    const kode = blokk.split(/\n\s{0,8}- (name|uses):/)[0]
    assert.doesNotMatch(kode, /\$\{\{/, `run:-blokk med \${{ }}:\n${kode.slice(0, 200)}`)
  }
  assert.match(wf, /^permissions:\n  contents: read\n/m)
  assert.doesNotMatch(wf, /:\s*write\b/, 'ingen skrive-rettigheter til GitHub')
  assert.match(wf, /runs-on: \$\{\{ \(vars\.CI_NODOVERLOP == 'true' \|\| \(github\.repository_owner != 'Framtidmedia-no' && github\.repository_owner != 'Framtid-Tech-Helge' && github\.repository_owner != 'Framtid-Tech-Frank'\) \|\| \(github\.event\.pull_request\.number/)
  assert.match(wf, /types: \[opened, reopened, labeled, closed\]/)
  assert.match(wf, /schedule:/)
  assert.match(wf, /workflow_call:/)
})
