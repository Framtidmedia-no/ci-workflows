// Verifiseringer for synk-motoren: beviser med et ekte kall at en Doppler-verdi virker.
// `fetch` sendes inn som første parameter, og tid/søvn via ctx (naa/sov), så testene kjører
// uten nett og uten å vente.
// Sikkerhet: `detalj` inneholder bare status, ref, id-er og faste tekster. Aldri verdien,
// service role-nøkkelen, Resend-nøkkelen, e-postinnhold eller token. Svartekster leses aldri
// inn i meldinger, og feil fra fetch/JSON kastes ikke videre (heller ikke som cause).
import { hentVerdi } from './doppler.mjs'
import { gyldigRydd } from './register.mjs'

const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const RESEND_EMAILS_URL = 'https://api.resend.com/emails?limit=100'
// Bruker-id fra Supabase er en UUID; bare den formen godtas (havner i URL og detalj).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STANDARD_VENTE_MS = 120_000
const STANDARD_INTERVALL_MS = 5_000

// Bare endelige, positive tall godtas; alt annet (NaN, Infinity, 0, tekst) gir standardverdien,
// så pollingen alltid har en frist og et intervall og aldri går i evig løkke.
const positivtTall = (x, standard) => (Number.isFinite(x) && x > 0 ? x : standard)

// Cloudflares offisielle test-secrets for Turnstile (1x0000…, 2x0000…, 3x0000…) skal aldri i prod.
const CF_TEST_SECRET = /^[123]x0000/

// Resend-hendelser som betyr at e-posten ikke kom fram. Alt annet enn `delivered` og disse
// (queued, sent, scheduled …) betyr «vent litt til».
const RESEND_FEIL = new Set(['bounced', 'delayed', 'complained', 'failed', 'suppressed', 'canceled'])

// Bare enkle kodeord fra eksterne svar får vises (Resend-hendelse, Turnstile-feilkoder).
const kodeord = (s) => (typeof s === 'string' && /^[a-z][a-z_-]{0,40}$/.test(s) ? s : 'ukjent')

const standardSov = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Verifiserer målets Doppler-verdi med typen i `mal.verifiser`.
 * @param {typeof fetch} fetchFn
 * @param {object} mal  Mal fra registeret
 * @param {{ verdi: string, dopplerToken: string, venteMs?: number, intervallMs?: number,
 *           naa?: () => number, sov?: (ms: number) => Promise<void> }} ctx
 * @returns {Promise<{ ok: boolean, detalj: string }>}
 */
export async function verifiser(fetchFn, mal, ctx) {
  const v = mal?.verifiser
  switch (v?.type) {
    case 'http':
      return verifiserHttp(fetchFn, v, ctx)
    case 'auth-epost':
      return verifiserAuthEpost(fetchFn, mal, v, ctx)
    case 'captcha':
      return verifiserCaptcha(fetchFn, ctx)
    default:
      return { ok: false, detalj: 'ukjent verifiser-type' }
  }
}

async function verifiserHttp(fetchFn, v, ctx) {
  const headers = { Accept: '*/*' }
  if (v.bearer_fra_vault === true) headers.Authorization = `Bearer ${ctx.verdi}`
  let res
  try {
    res = await fetchFn(v.url, { method: 'GET', headers })
  } catch {
    return { ok: false, detalj: 'HTTP-kallet feilet (nettverk)' }
  }
  // 401 betyr feil nøkkel, uansett hva registeret sier.
  if (res.status === 401) return { ok: false, detalj: 'HTTP 401 (avvist nøkkel)' }
  if (!Array.isArray(v.forvent)) return { ok: false, detalj: `HTTP ${res.status}, forvent mangler i registeret` }
  const ok = v.forvent.includes(res.status)
  return { ok, detalj: ok ? `verifisert ${res.status}` : `HTTP ${res.status}, forventet ${v.forvent.join('/')}` }
}

async function verifiserCaptcha(fetchFn, ctx) {
  if (typeof ctx.verdi === 'string' && CF_TEST_SECRET.test(ctx.verdi)) {
    return { ok: false, detalj: 'Cloudflare test-secret' }
  }
  const body = new URLSearchParams({ secret: ctx.verdi, response: 'ugyldig' })
  let res
  try {
    res = await fetchFn(TURNSTILE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })
  } catch {
    return { ok: false, detalj: 'Turnstile-kallet feilet (nettverk)' }
  }
  if (!res.ok) return { ok: false, detalj: `Turnstile svarte ${res.status}` }
  let svar
  try {
    svar = await res.json()
  } catch {
    return { ok: false, detalj: 'Turnstile-svaret var ikke gyldig JSON' }
  }
  const koder = Array.isArray(svar?.['error-codes']) ? svar['error-codes'] : []
  const vist = koder.map(kodeord).join(',') || 'ingen'
  // Gyldig secret: Cloudflare godtar nøkkelen, men avviser det falske svaret.
  const ok = koder.includes('invalid-input-response') && !koder.includes('invalid-input-secret')
  return { ok, detalj: ok ? 'captcha-secret godtatt av Turnstile' : `Turnstile error-codes: ${vist}` }
}

async function verifiserAuthEpost(fetchFn, mal, v, ctx) {
  const ref = mal.mal?.ref
  const naa = ctx.naa ?? Date.now
  const sov = ctx.sov ?? standardSov
  const venteMs = positivtTall(ctx.venteMs, STANDARD_VENTE_MS)
  const intervallMs = positivtTall(ctx.intervallMs, STANDARD_INTERVALL_MS)

  let serviceRole
  let resendNokkel
  try {
    serviceRole = await hentVerdi(fetchFn, ctx.dopplerToken, v.service_role)
    resendNokkel = await hentVerdi(fetchFn, ctx.dopplerToken, v.resend)
  } catch (e) {
    // hentVerdi kaster bare egne meldinger med status og ref (fetch-feil pakkes inn i doppler.mjs).
    return { ok: false, detalj: `henting av verifiseringsnøkler feilet: ${e.message}` }
  }

  const base = `https://${ref}.supabase.co`
  const supaHeaders = {
    apikey: serviceRole,
    Authorization: `Bearer ${serviceRole}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  }
  // Små bokstaver: Supabase lagrer e-post i små bokstaver, og Resend-treffet skal ikke avhenge av det.
  const adresse = `delivered+synk-${mal.id}-${naa()}@resend.dev`.toLowerCase()
  // Adressen er ikke hemmelig; den vises når brukeren kan ha blitt opprettet uten at vi fikk id.
  const gjenglemt = `mulig gjenglemt testbruker ${adresse}`

  let brukerId
  let resultat
  try {
    resultat = await (async () => {
      let res
      try {
        res = await fetchFn(`${base}/auth/v1/invite`, {
          method: 'POST',
          headers: supaHeaders,
          body: JSON.stringify({ email: adresse }),
        })
      } catch {
        return { ok: false, detalj: `invite-kallet feilet (nettverk) for ${ref}; ${gjenglemt}` }
      }
      // Id hentes også ved feilstatus, så en eventuelt opprettet bruker blir slettet.
      try {
        const svar = await res.json()
        if (typeof svar?.id === 'string' && UUID.test(svar.id)) brukerId = svar.id
      } catch {
        // Ugyldig JSON: ingen id, og ingen svartekst i meldingen.
      }
      if (!res.ok) {
        // 5xx uten id: brukeren kan ha blitt opprettet før feilen, og blir da ikke slettet.
        const kanVaereOpprettet = res.status >= 500 && !brukerId
        return { ok: false, detalj: `invite svarte ${res.status} for ${ref}${kanVaereOpprettet ? `; ${gjenglemt}` : ''}` }
      }
      if (!brukerId) return { ok: false, detalj: `invite-svaret manglet bruker-id for ${ref}; ${gjenglemt}` }
      return ventPaaLevering(fetchFn, resendNokkel, adresse, { naa, sov, venteMs, intervallMs })
    })()
  } finally {
    if (brukerId) {
      const slettet = await slettBruker(fetchFn, base, supaHeaders, brukerId)
      if (!slettet.ok) resultat = { ok: false, detalj: `${resultat?.detalj ?? 'avbrutt'}; ${slettet.detalj}` }
      // Rader triggerne laget for testbrukeren, og som ikke forsvant med den. Kjøres etter
      // brukerslettingen, så rader med FK mot brukeren allerede er borte.
      if (v.rydd !== undefined) {
        const ryddet = await ryddTestrader(fetchFn, ctx.supabaseToken, ref, v.rydd, adresse)
        resultat = ryddet.ok
          ? { ok: resultat?.ok === true, detalj: `${resultat?.detalj ?? 'avbrutt'}; ${ryddet.detalj}` }
          : { ok: false, detalj: `${resultat?.detalj ?? 'avbrutt'}; ${ryddet.detalj}` }
      }
    }
  }
  return resultat
}

/**
 * Sletter radene i hver `rydd`-tabell der kolonnen er testadressen. Adressen sendes som parameter $1,
 * aldri i SQL-teksten. Treffer mer enn én rad, slettes ingenting i den tabellen (én spørring: tellingen
 * og slettingen ser samme snapshot), og målet feiler. Svartekst leses aldri inn i detalj.
 */
async function ryddTestrader(fetchFn, supabaseToken, ref, rydd, adresse) {
  // Forsvar i dybden: registeret er validert, men identifikatorene går inn i SQL.
  if (!gyldigRydd(rydd)) return { ok: false, detalj: 'opprydding avvist: ugyldig verifiser.rydd' }
  if (typeof supabaseToken !== 'string' || supabaseToken === '') {
    return { ok: false, detalj: `opprydding ikke kjørt for ${ref}: Supabase-token mangler; mulig gjenglemt testrad ${adresse}` }
  }
  const url = `https://api.supabase.com/v1/projects/${encodeURIComponent(ref)}/database/query`
  const deler = []
  for (const { tabell, kolonne } of rydd) {
    const [skjema, navn] = tabell.split('.')
    const kilde = `${skjema}."${navn}"`
    const sql =
      `with t as (select count(*)::int as totalt from ${kilde} where lower("${kolonne}") = $1::text), ` +
      `d as (delete from ${kilde} where lower("${kolonne}") = $1::text and (select totalt from t) <= 1 returning 1) ` +
      `select (select totalt from t) as totalt, (select count(*)::int from d) as slettet`
    let res
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${supabaseToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: sql, parameters: [adresse] }),
      })
    } catch {
      return { ok: false, detalj: `opprydding i ${tabell} feilet (nettverk); mulig gjenglemt testrad ${adresse}` }
    }
    if (!res.ok) return { ok: false, detalj: `opprydding i ${tabell} feilet (${res.status}); mulig gjenglemt testrad ${adresse}` }
    let rader
    try {
      rader = await res.json()
    } catch {
      rader = null
    }
    const rad = Array.isArray(rader) && rader.length === 1 ? rader[0] : null
    const totalt = rad?.totalt
    const slettet = rad?.slettet
    if (!Number.isInteger(totalt) || !Number.isInteger(slettet)) {
      return { ok: false, detalj: `opprydding i ${tabell}: ugyldig svar; mulig gjenglemt testrad ${adresse}` }
    }
    if (totalt > 1) return { ok: false, detalj: `opprydding i ${tabell}: ${totalt} rader traff, ingenting slettet` }
    if (slettet !== totalt) return { ok: false, detalj: `opprydding i ${tabell}: slettet ${slettet} av ${totalt}` }
    deler.push(`${tabell}: ${slettet}`)
  }
  return { ok: true, detalj: `ryddet ${deler.join(', ')}` }
}

async function slettBruker(fetchFn, base, headers, brukerId) {
  try {
    const res = await fetchFn(`${base}/auth/v1/admin/users/${encodeURIComponent(brukerId)}`, {
      method: 'DELETE',
      headers,
    })
    if (res.ok) return { ok: true }
    return { ok: false, detalj: `testbruker ${brukerId} ikke slettet (${res.status})` }
  } catch {
    return { ok: false, detalj: `testbruker ${brukerId} ikke slettet (nettverk)` }
  }
}

async function ventPaaLevering(fetchFn, resendNokkel, adresse, { naa, sov, venteMs, intervallMs }) {
  const start = naa()
  for (;;) {
    let res
    try {
      res = await fetchFn(RESEND_EMAILS_URL, {
        headers: { Authorization: `Bearer ${resendNokkel}`, Accept: 'application/json' },
      })
    } catch {
      res = null // Nettverksfeil: prøv igjen til fristen går ut.
    }
    if (res && (res.status === 401 || res.status === 403)) {
      return { ok: false, detalj: `Resend svarte ${res.status}` }
    }
    if (res?.ok) {
      let svar
      try {
        svar = await res.json()
      } catch {
        svar = null
      }
      const liste = Array.isArray(svar?.data) ? svar.data : []
      const epost = liste.find((e) => (Array.isArray(e?.to) ? e.to : [e?.to]).some((t) => typeof t === 'string' && t.toLowerCase() === adresse))
      if (epost) {
        if (epost.last_event === 'delivered') return { ok: true, detalj: 'invite-e-post levert (delivered)' }
        if (RESEND_FEIL.has(epost.last_event)) {
          return { ok: false, detalj: `invite-e-post ikke levert: ${kodeord(epost.last_event)}` }
        }
      }
    }
    if (naa() - start >= venteMs) {
      return { ok: false, detalj: `invite-e-post ikke levert innen ${venteMs} ms` }
    }
    await sov(intervallMs)
  }
}
