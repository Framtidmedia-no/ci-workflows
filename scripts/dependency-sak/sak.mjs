// Linear-saker for Renovate-PR-er (FRA-2767). Kalles fra .github/workflows/dependency-sak.yml.
//
// Regler:
//   - Major uten sikkerhetslabel: én samlesak i Backlog per repo, oppdatert fra åpne Renovate-PR-er.
//   - Sikkerhets-major: én sak per PR i Triage når PR-en åpnes eller får label.
//   - security uten major: ingen sak når PR-en åpnes. Den planlagte kjøringen lager sak når PR-en fortsatt er
//     åpen etter VENT_TIMER timer, eller når CI på PR-en er rød. Grønne fikser som merges innen da gir ingen sak.
//   - Én sak per sårbarhet (GHSA, ellers CVE) per Linear-team. Saken får en deterministisk ID avledet av team og
//     sårbarhets-ID (IssueCreateInput.id), så samtidige kjøringer i flere repoer treffer samme sak: samme ID kan ikke
//     bli to saker, og den som taper kappløpet om å opprette den, leser den og legger seg til som vedlegg. Vedleggene er sannheten; tittel og beskrivelse regnes ut fra dem.
//   - Når en PR merges, oppdateres vedlegget, og saken lukkes når alle PR-ene er merget eller lukket (minst én merget).
//     Per-PR-saker lukkes når PR-en merges. Samlesaken lukkes når ingen vanlige major-PR-er er åpne.
//
// Ubetrodd data (PR-tittel, PR-tekst, labels) leses fra hendelsesfila og GitHub-API-et her, aldri via ${{ }} i run:.
//
// CLI (i workflowet): node scripts/dependency-sak/sak.mjs
//   env: LINEAR_API_KEY, GH_TOKEN, REPO, TEAM_KEY, MODUS, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH
import { createHash } from 'node:crypto'
import { readFileSync, appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const VENT_TIMER = 48
export const RENOVATE = 'renovate[bot]'
export const SAK_TYPE = 'sikkerhet' // metadata.dependencySak på vedlegg i sårbarhetssaker
const FERDIG = new Set(['completed', 'canceled'])

const GHSA_RE = /\bGHSA(?:-[0-9a-z]{4}){3}\b/gi
const CVE_RE = /\bCVE-\d{4}-\d{4,7}\b/gi
const PAKKE_RE = /^[@a-zA-Z0-9][\w@./-]{0,99}$/
const VERSJON_RE = /^[\w.^~<>=*+ -]{1,40}$/
const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/
const PR_URL_RE = /^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/\d{1,10}$/

/** Én linje, uten tegn som kan lage markdown-tabeller eller lenker, maks n tegn. */
export function rens(tekst, n = 120) {
  return String(tekst ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[|<>[\]`]/g, '')
    .trim()
    .slice(0, n)
}

/** GHSA- og CVE-ID-er i teksten, normalisert (GHSA-xxxx-xxxx-xxxx med små bokstaver, CVE med store), sortert og unike. */
export function sarbarhetsIder(tekst) {
  const t = String(tekst ?? '')
  const ghsa = [...new Set((t.match(GHSA_RE) ?? []).map((id) => `GHSA-${id.slice(5).toLowerCase()}`))].sort()
  const cve = [...new Set((t.match(CVE_RE) ?? []).map((id) => id.toUpperCase()))].sort()
  return { ghsa, cve }
}

/** Nøkkelen saken dedupliseres på: første GHSA, ellers første CVE, ellers null. */
export function nokkel({ ghsa, cve }) {
  return ghsa[0] ?? cve[0] ?? null
}

/**
 * Deterministisk saks-ID (UUID v4-format) for team + sårbarhet. Samme team og sårbarhet gir alltid samme ID, så
 * Linear avviser den andre av to samtidige opprettelser i stedet for å lage en dobbel sak.
 */
export function sakId(teamKey, nkl) {
  const h = createHash('sha256').update(`dependency-sak/v1/${String(teamKey).toUpperCase()}/${nkl}`).digest('hex')
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Pakke og versjoner fra Renovates tabell i PR-teksten, ellers fra tittelen («update dependency x to y»). */
export function pakkeInfo(pr) {
  const body = String(pr?.body ?? '')
  const rad = body.match(/^\|\s*\[([^\]\n]{1,100})\]\([^)\n]*\)\s*\|\s*\[?`([^`\n]{1,40})`\s*(?:→|->)\s*`([^`\n]{1,40})`/m)
  let pakke, fra, til
  if (rad) [, pakke, fra, til] = rad
  else {
    const t = String(pr?.title ?? '').match(/update (?:dependency )?(\S{1,100}) to (\S{1,40})/i)
    if (t) [, pakke, til] = t
  }
  return {
    pakke: PAKKE_RE.test(pakke ?? '') ? pakke : 'ukjent pakke',
    fra: VERSJON_RE.test(fra ?? '') ? fra : '?',
    til: VERSJON_RE.test(til ?? '') ? til : '?',
  }
}

export const labelNavn = (pr) => (pr?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
export const erRenovate = (pr) => pr?.user?.login === RENOVATE
export const erMajor = (pr) => labelNavn(pr).includes('major')
export const erSikkerhet = (pr) => labelNavn(pr).includes('security')

/** Skal den planlagte kjøringen lage sak for denne åpne PR-en? (security uten major, åpen ≥ 48 t eller rød CI) */
export function trengerSak(pr, { naa, ciRod }) {
  if (!erRenovate(pr) || !erSikkerhet(pr) || erMajor(pr)) return { sak: false, grunn: 'ikke en sikkerhets-PR uten major' }
  if (pr.state && pr.state !== 'open') return { sak: false, grunn: 'ikke åpen' }
  if (ciRod) return { sak: true, grunn: 'rød CI' }
  const timer = (naa - Date.parse(pr.created_at)) / 3_600_000
  if (timer >= VENT_TIMER) return { sak: true, grunn: `åpen i ${Math.floor(timer)} timer` }
  return { sak: false, grunn: `venter (${Math.floor(timer)} av ${VENT_TIMER} timer, CI ikke rød)` }
}

/** Repoet et vedlegg gjelder: metadata.repo, ellers fra GitHub-URL-en. */
function vedleggRepo(v) {
  if (REPO_RE.test(v?.metadata?.repo ?? '')) return v.metadata.repo
  const m = String(v?.url ?? '').match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/)
  return m ? m[1] : null
}

const sorterVedlegg = (vedlegg) =>
  [...(vedlegg ?? [])].filter((v) => v?.metadata?.dependencySak === SAK_TYPE).sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))

/** Tittel og beskrivelse for en sårbarhetssak, regnet ut fra vedleggene. */
export function beregnSak(vedlegg) {
  const liste = sorterVedlegg(vedlegg)
  const forste = liste[0]?.metadata ?? {}
  const repoer = [...new Set(liste.map(vedleggRepo).filter(Boolean))]
  const ider = [...new Set(liste.flatMap((v) => v.metadata?.ider ?? []))].filter((id) => /^(GHSA(-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,7})$/.test(id)).sort()
  const n = repoer.length
  const nkl = rens(forste.nokkel, 40) || 'ukjent sårbarhet'
  const tittel = `Sikkerhet: ${rens(forste.pakke, 100)} ${rens(forste.fra, 40)} → ${rens(forste.til, 40)} (${nkl}) i ${n} ${n === 1 ? 'repo' : 'repoer'}`
  const rader = liste.map((v) => {
    const m = v.metadata ?? {}
    const pr = PR_URL_RE.test(v.url ?? '') ? `[#${rens(m.pr, 10)}](${v.url})` : `#${rens(m.pr, 10)}`
    return `| ${rens(vedleggRepo(v) ?? '?', 210)} | ${pr} | ${rens(m.fra, 40)} → ${rens(m.til, 40)} | ${rens(m.tilstand, 20)} | ${rens(m.grunn, 60)} |`
  })
  const beskrivelse = [
    'Én sak per sårbarhet og Linear-team (FRA-2767). Lages av «Dependency-sak i Linear» når en Renovate-sikkerhets-PR',
    `(patch/minor) fortsatt er åpen etter ${VENT_TIMER} timer eller har rød CI. Lukkes automatisk når alle PR-ene er merget.`,
    'Beskrivelse og tittel skrives om fra vedleggene ved hver kjøring: skriv notater som kommentarer.',
    '',
    `**Sårbarhet:** ${ider.join(', ') || nkl}`,
    '',
    '| Repo | PR | Endring | Status | Grunn |',
    '|---|---|---|---|---|',
    ...rader,
  ].join('\n')
  return { tittel, beskrivelse, antallRepoer: n }
}

/** «lukk» når alle PR-er er ferdige og minst én er merget, «apen» når noen er åpne, ellers «venter». */
export function vurderLukking(vedlegg) {
  const liste = sorterVedlegg(vedlegg)
  if (liste.length === 0) return 'apen'
  if (liste.some((v) => v.metadata?.tilstand === 'åpen')) return 'apen'
  if (liste.some((v) => v.metadata?.tilstand === 'merget')) return 'lukk'
  return 'venter'
}

/** Regn ut tittel, beskrivelse og status på nytt til saken er stabil (samtidige kjøringer kan legge til vedlegg imens). */
async function synk(linear, team, id, { kanGjenapne = false } = {}) {
  let sak
  for (let runde = 0; runde < 4; runde++) {
    sak = await linear.sak(id)
    if (!sak) throw new Error(`Fant ikke sak ${id} etter oppretting`)
    const { tittel, beskrivelse } = beregnSak(sak.vedlegg)
    const endring = {}
    if (tittel !== sak.tittel) endring.title = tittel
    if (beskrivelse !== sak.beskrivelse) endring.description = beskrivelse
    const status = vurderLukking(sak.vedlegg)
    const ferdig = FERDIG.has(sak.tilstandType)
    if (status === 'lukk' && !ferdig && team.ferdigState) endring.stateId = team.ferdigState
    if (status === 'apen' && ferdig && kanGjenapne && team.triageState) endring.stateId = team.triageState
    if (Object.keys(endring).length === 0) return sak
    await linear.oppdaterSak(id, endring)
    kanGjenapne = false
  }
  return sak
}

/** Samlesaken følger de åpne PR-ene. Samme ID brukes igjen når neste major dukker opp. */
async function synkMajors({ linear, repo, team, logg }, prer) {
  const id = sakId(team.key, `major/${repo.toLowerCase()}`)
  const majors = prer
    .filter((pr) => erRenovate(pr) && erMajor(pr) && !erSikkerhet(pr) && PR_URL_RE.test(pr.html_url))
    .sort((a, b) => a.number - b.number)
  const title = `Major-oppdateringer: ${repo}`
  const description = [
    'Åpne major-oppdateringer fra Renovate. Listen oppdateres automatisk. Bruk kommentarer til arbeidsnotater.',
    '',
    ...majors.map((pr) => `- [#${pr.number}](${pr.html_url}) ${rens(pr.title, 200)}`),
    ...(majors.length === 0 ? ['Ingen åpne major-oppdateringer.'] : []),
  ].join('\n')
  let sak = await linear.sak(id)
  if (!sak) {
    if (majors.length === 0) return
    if (!team.backlogState) throw new Error(`Fant ingen Backlog-status for ${team.key}`)
    try {
      const ny = await linear.lagSak({ id, teamId: team.id, title, description, priority: 3, stateId: team.backlogState })
      return logg(`Opprettet samlesak ${ny.identifier} for ${repo}`)
    } catch (e) {
      sak = await linear.sak(id)
      if (!sak) throw e
    }
  }
  const endring = {}
  if (sak.tittel !== title) endring.title = title
  if (sak.beskrivelse !== description) endring.description = description
  if (majors.length === 0 && !FERDIG.has(sak.tilstandType) && team.ferdigState) endring.stateId = team.ferdigState
  if (majors.length > 0 && FERDIG.has(sak.tilstandType) && team.backlogState) endring.stateId = team.backlogState
  if (Object.keys(endring).length > 0) await linear.oppdaterSak(id, endring)
}

/** Sikkerhets-major eller sikkerhets-PR uten GHSA/CVE. Hopper over hvis PR-en allerede er vedlegg. */
async function perPrSak(ctx, pr) {
  const { linear, repo, team, logg } = ctx
  const finnes = await linear.sakerForUrl(pr.html_url)
  if (finnes.length > 0) return logg(`Sak finnes allerede for ${pr.html_url}: ${finnes.map((s) => s.identifier).join(', ')}`)
  const ny = await linear.lagSak({
    teamId: team.id,
    title: `Sikkerhetsfiks: ${rens(pr.title, 200)} (${repo})`,
    description: `Sikkerhetsfiks i ${repo}.\n\nPR: ${pr.html_url}\n\nRenovate-PR-en lukkes eller merges av Renovate/GitHub. Saken lages automatisk av workflowet «Dependency-sak i Linear», og lukkes når PR-en merges.`,
    priority: 2,
    stateId: team.triageState ?? undefined,
  })
  await linear.vedlegg(ny.id, { url: pr.html_url, title: `PR #${pr.number}`, metadata: { dependencySak: 'pr', repo } })
  logg(`Opprettet sak ${ny.identifier ?? ny.id} for ${pr.html_url}`)
}

/** Legg PR-en til sårbarhetssaken for teamet, og lag saken hvis den ikke finnes. */
export async function sikkerhetssak(ctx, pr, grunn) {
  const { linear, repo, team, logg } = ctx
  const ider = sarbarhetsIder(`${pr.title ?? ''}\n${pr.body ?? ''}`)
  const nkl = nokkel(ider)
  if (!nkl) {
    logg(`Fant ingen GHSA/CVE i ${pr.html_url}, lager sak per PR`)
    return perPrSak(ctx, pr)
  }
  const id = sakId(team.key, nkl)
  const andre = (await linear.sakerForUrl(pr.html_url)).filter((s) => s.id !== id)
  if (andre.length > 0) return logg(`PR-en har allerede sak ${andre.map((s) => s.identifier).join(', ')}, lager ingen ny`)

  const { pakke, fra, til } = pakkeInfo(pr)
  const metadata = { dependencySak: SAK_TYPE, nokkel: nkl, ider: [...ider.ghsa, ...ider.cve], repo, pr: pr.number, pakke, fra, til, tilstand: 'åpen', grunn }
  let sak = await linear.sak(id)
  if (!sak) {
    const { tittel, beskrivelse } = beregnSak([{ url: pr.html_url, metadata, createdAt: '' }])
    try {
      await linear.lagSak({ id, teamId: team.id, title: tittel, description: beskrivelse, priority: 2, stateId: team.triageState ?? undefined })
      logg(`Opprettet sårbarhetssak for ${nkl} i ${team.key}`)
    } catch (e) {
      // Tapte kappløpet mot en samtidig kjøring i et annet repo: saken finnes nå.
      if (!(await linear.sak(id))) throw e
      logg(`Sårbarhetssak for ${nkl} ble opprettet samtidig av en annen kjøring, bruker den`)
    }
    sak = await linear.sak(id)
    if (!sak) throw new Error(`Fant ikke sårbarhetssak ${id} for ${nkl}`)
  }
  const nytt = !sak.vedlegg.some((v) => v.url === pr.html_url)
  await linear.vedlegg(id, { url: pr.html_url, title: `${repo} #${pr.number}`, subtitle: `åpen · ${grunn}`, metadata })
  const ferdig = await synk(linear, team, id, { kanGjenapne: nytt })
  logg(`${ferdig.identifier ?? id}: ${ferdig.tittel ?? ''} (${nytt ? 'nytt vedlegg' : 'vedlegg oppdatert'})`)
  return ferdig
}

/** PR-en er lukket: oppdater vedlegg og lukk saker der alt er ferdig. */
async function prLukket(ctx, pr) {
  const { linear, team, repo, logg } = ctx
  const merget = pr.merged === true
  const saker = await linear.sakerForUrl(pr.html_url)
  if (saker.length === 0) return logg(`Ingen Linear-sak for ${pr.html_url}. Ingenting å lukke.`)
  for (const s of saker) {
    if (s.metadata?.dependencySak === SAK_TYPE) {
      const full = await linear.sak(s.id)
      const gammelt = full?.vedlegg.find((v) => v.url === pr.html_url)
      const tilstand = merget ? 'merget' : 'lukket'
      await linear.vedlegg(s.id, {
        url: pr.html_url,
        title: gammelt?.title ?? `${repo} #${pr.number}`,
        subtitle: tilstand,
        metadata: { ...(gammelt?.metadata ?? {}), dependencySak: SAK_TYPE, tilstand },
      })
      const ny = await synk(linear, team, s.id)
      await linear.kommenter(s.id, `${repo}: ${pr.html_url} er ${merget ? 'merget' : 'lukket uten merge'}.`)
      logg(`${s.identifier}: ${tilstand}, status ${vurderLukking(ny.vedlegg)}`)
    } else if (s.metadata?.dependencySak === 'pr') {
      await linear.kommenter(s.id, `PR-en ${pr.html_url} er ${merget ? 'merget. Saken lukkes automatisk' : 'lukket uten merge'}.`)
      if (merget && !FERDIG.has(s.tilstandType) && team.ferdigState) await linear.oppdaterSak(s.id, { stateId: team.ferdigState })
      logg(`${s.identifier}: ${merget ? 'lukket' : 'kommentert'}`)
    }
  }
}

/** Hovedlogikk, uavhengig av Linear- og GitHub-klientene (de injiseres i testene). */
export async function kjor({ modus, hendelse, event, repo, teamKey, linear, github, naa = Date.now(), logg = console.log }) {
  if (modus !== 'samlesak' && modus !== 'enkeltsaker') throw new Error('Ugyldig MODUS')
  if (!REPO_RE.test(repo ?? '')) throw new Error('Ugyldig REPO')
  if (!/^[A-Za-z0-9]{1,10}$/.test(teamKey ?? '')) throw new Error('Ugyldig team-nøkkel')
  const team = await linear.team(teamKey)
  if (!team) throw new Error(`Fant ikke Linear-team ${teamKey}`)
  const ctx = { linear, github, repo, team, logg }

  // Bare jobber med repoets felles lås får lese og synke listen. PR-hendelsen kan være eldre enn listen.
  if (modus === 'samlesak') return synkMajors(ctx, await github.apnePrer(repo))

  if (hendelse === 'pull_request') {
    const pr = event?.pull_request
    if (!erRenovate(pr)) return logg('Ikke en Renovate-PR')
    if (event.action === 'closed') return prLukket(ctx, pr)
    if (erMajor(pr) && erSikkerhet(pr)) return perPrSak(ctx, pr)
    if (erSikkerhet(pr)) return logg(`Sikkerhets-PR uten major: sak lages bare ved rød CI eller etter ${VENT_TIMER} timer (planlagt kjøring)`)
    return logg('Verken major eller security')
  }

  if (hendelse === 'schedule' || hendelse === 'workflow_dispatch') {
    const apne = await github.apnePrer(repo)
    const prer = apne.filter((p) => erRenovate(p) && erSikkerhet(p) && !erMajor(p))
    logg(`${prer.length} åpne sikkerhets-PR-er uten major i ${repo}`)
    for (const pr of prer) {
      const vurdering = trengerSak(pr, { naa, ciRod: await github.ciRod(repo, pr.head?.sha) })
      logg(`#${pr.number}: ${vurdering.grunn}`)
      if (vurdering.sak) await sikkerhetssak(ctx, pr, vurdering.grunn)
    }
    return
  }
  logg(`Hendelsen ${hendelse} håndteres ikke`)
}

// ---------- Klienter mot Linear og GitHub ----------

export function linearKlient(nokkelVerdi, hent = fetch) {
  async function gql(query, variables) {
    const svar = await hent('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { Authorization: nokkelVerdi, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    })
    const json = await svar.json().catch(() => ({}))
    return { data: json.data ?? null, errors: json.errors ?? (svar.ok ? null : [{ message: `HTTP ${svar.status}` }]) }
  }
  const krev = ({ data, errors }, felt) => {
    if (errors || !data?.[felt]) throw new Error(`Linear ${felt}: ${(errors ?? []).map((e) => e.message).join('; ') || 'tomt svar'}`)
    return data[felt]
  }
  return {
    async team(key) {
      const t = krev(await gql('query($k:String!){teams(filter:{key:{eq:$k}}){nodes{id key states{nodes{id type position}}}}}', { k: key }), 'teams').nodes[0]
      if (!t) return null
      const tilstander = [...t.states.nodes].sort((a, b) => a.position - b.position)
      return {
        id: t.id,
        key: t.key,
        ferdigState: tilstander.find((s) => s.type === 'completed')?.id ?? null,
        backlogState: tilstander.find((s) => s.type === 'backlog')?.id ?? null,
        triageState: tilstander.find((s) => s.type === 'triage')?.id ?? null,
      }
    },
    async sak(id) {
      const svar = await gql(
        'query($i:String!){issue(id:$i){id identifier title description state{type} attachments(first:250){nodes{url title metadata createdAt}}}}',
        { i: id },
      )
      if (!svar.data?.issue) {
        if (!svar.errors || svar.errors.some((e) => /not found|could not find/i.test(e.message ?? ''))) return null
        throw new Error(`Linear issue: ${svar.errors.map((e) => e.message).join('; ')}`)
      }
      const i = svar.data.issue
      return { id: i.id, identifier: i.identifier, tittel: i.title, beskrivelse: i.description ?? '', tilstandType: i.state?.type, vedlegg: i.attachments.nodes }
    },
    async lagSak(input) {
      const r = krev(await gql('mutation($i:IssueCreateInput!){issueCreate(input:$i){success issue{id identifier}}}', { i: input }), 'issueCreate')
      if (!r.success || !r.issue) throw new Error('Linear issueCreate feilet')
      return r.issue
    },
    async oppdaterSak(id, input) {
      krev(await gql('mutation($id:String!,$i:IssueUpdateInput!){issueUpdate(id:$id,input:$i){success}}', { id, i: input }), 'issueUpdate')
    },
    async vedlegg(issueId, { url, title, subtitle, metadata }) {
      // attachmentCreate oppdaterer vedlegget hvis samme URL allerede finnes på saken.
      krev(await gql('mutation($i:AttachmentCreateInput!){attachmentCreate(input:$i){success}}', { i: { issueId, url, title, subtitle, metadata } }), 'attachmentCreate')
    },
    async sakerForUrl(url) {
      const noder = krev(await gql('query($u:String!){attachmentsForURL(url:$u){nodes{metadata issue{id identifier state{type}}}}}', { u: url }), 'attachmentsForURL').nodes
      const ut = new Map()
      for (const n of noder) if (n.issue && !ut.has(n.issue.id)) ut.set(n.issue.id, { id: n.issue.id, identifier: n.issue.identifier, tilstandType: n.issue.state?.type, metadata: n.metadata ?? {} })
      return [...ut.values()]
    },
    async kommenter(issueId, body) {
      krev(await gql('mutation($i:CommentCreateInput!){commentCreate(input:$i){success}}', { i: { issueId, body } }), 'commentCreate')
    },
  }
}

export function githubKlient(token, hent = fetch) {
  async function api(sti) {
    const svar = await hent(`https://api.github.com/${sti}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!svar.ok) throw new Error(`GitHub ${sti}: HTTP ${svar.status}`)
    return svar.json()
  }
  return {
    async apnePrer(repo) {
      const prer = []
      for (let side = 1; ; side++) {
        const svar = await api(`repos/${repo}/pulls?state=open&per_page=100&page=${side}`)
        prer.push(...svar)
        if (svar.length < 100) return prer
      }
    },
    async ciRod(repo, sha) {
      if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return false
      const [kjoringer, status] = await Promise.all([api(`repos/${repo}/commits/${sha}/check-runs?per_page=100`), api(`repos/${repo}/commits/${sha}/status`)])
      const rodKjoring = (kjoringer.check_runs ?? []).some((k) => ['failure', 'timed_out', 'startup_failure'].includes(k.conclusion))
      const rodStatus = (status.statuses ?? []).some((s) => ['failure', 'error'].includes(s.state))
      return rodKjoring || rodStatus
    },
  }
}

async function main() {
  const env = process.env
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {}
  const linjer = []
  const logg = (t) => {
    console.log(t)
    linjer.push(`- ${rens(t, 300)}`)
  }
  try {
    await kjor({
      modus: env.MODUS,
      hendelse: env.GITHUB_EVENT_NAME,
      event,
      repo: env.REPO,
      teamKey: env.TEAM_KEY,
      linear: linearKlient(env.LINEAR_API_KEY),
      github: githubKlient(env.GH_TOKEN),
      logg,
    })
  } finally {
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `### Dependency-sak\n${linjer.join('\n')}\n`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`::error::${rens(e.message, 300)}`)
    process.exit(1)
  })
}
