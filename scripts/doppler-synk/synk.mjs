// Orkestrering for Doppler-synk-motoren: henter hver Doppler-verdi i registeret, sammenligner og
// skriver til Supabase Vault/Auth, verifiserer med et ekte kall og varsler ved feil.
//
// Porter mot prod (det som avgjør om noe skrives):
// - `paakoblet: false` eller modus `bare_verifiser`: aldri vaultSkriv eller authSkriv.
// - Vault skrives bare når verdien er ulik eller mangler.
// - Auth skrives bare når kjøringen er utløst av en Doppler-endring (`utlostAvEndring`).
// - Alle Vault-mål kjøres før alle Auth-mål.
// - Captcha-secret verifiseres mot Turnstile FØR den skrives, og skrives ikke hvis det feiler.
//   Porten er knyttet til feltet (security_captcha_secret), ikke til verifiser-typen i registeret.
// - Totalbudsjett (standard 15 min): mål som ikke rekker å starte innen budsjettet får FEIL uten å kjøres.
//
// Sikkerhet: utdata (linjer, Slack, feilmeldinger) bygges av id, ref, mål, steg, status og faste
// tekster. Verdier og token vaskes i tillegg bort fra hver detalj som et siste vern.
// Alle utgående kall går gjennom `medVern` (tidsavbrudd + ingen omdirigering), satt på én gang i main.
//
// CLI: node scripts/doppler-synk/synk.mjs --register <fil> --modus synk|bare_verifiser
//        [--filter <id|ref>] [--utlost-av-endring] [--bare-id]
// --bare-id (settes av skriv_auth i workflowen): filteret må være en mål-id i registeret, aldri en ref.
// Env: DOPPLER_TOKEN, SUPABASE_BOT_TOKEN, SLACK_WEBHOOK_URL, KUMA_PUSH_URL.
// Valgfritt (alle eller ingen): SUPABASE_OAUTH_CLIENT_ID, SUPABASE_OAUTH_CLIENT_SECRET, SUPABASE_OAUTH_REFRESH_TOKEN
// og SYNK_ROTERING_DOPPLER_REF ('prosjekt/config/NAVN'). Da skrives Auth med et access token fra
// OAuth-appen (scope bare Auth), hentet bare når et Auth-mål faktisk skal skrives. Roterer Supabase
// refresh tokenet, lagres det nye i Doppler med DOPPLER_SKRIV_TOKEN før noe Auth skrives.
// Hashlager (SYNK_HASH_DOPPLER_REF + DOPPLER_SKRIV_TOKEN): sha256 av sist skrevne verdi per Auth-mål.
// --endringssjekk (hvert 15. min): bare Auth-mål med endret hash kjøres; ingen endring = ingen refresh,
// ingen skriving, ingen e-post og ingen Kuma. Webhook-kjøringer (--utlost-av-endring uten --bare-id) hopper
// også over Auth-mål med uendret hash. Etter skrevet og verifisert Auth-mål lagres den nye hashen.
// SUPABASE_BOT_TOKEN er instansens scopede org-token (ett per Supabase-organisasjon). Det får 403 på
// GET /v1/projects, så refs hentes fra GET /v1/organizations/{slug}/projects for instansens organisasjon.
import { readFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { validerRegister, INSTANSER, ORGANISASJONER } from './register.mjs'
import { hentVerdi } from './doppler.mjs'
import { vaultLik, vaultSkriv } from './vault.mjs'
import { authSkriv } from './auth.mjs'
import { hentOAuthToken, lagreIDoppler } from './oauth.mjs'
import { lesHashlager, lagreHasher, verdiHash } from './hashlager.mjs'
import { verifiser } from './verifiser.mjs'
import { varsle, varsleAvbrudd } from './varsle.mjs'

export const MODUSER = ['synk', 'bare_verifiser']
const STANDARD_TIMEOUT_MS = 30_000
const STANDARD_TOTAL_MS = 15 * 60_000
const SUPABASE_API = 'https://api.supabase.com'
const SIDE_STORRELSE = 100
const MAKS_SIDER = 50
const GYLDIG_REF = /^[a-z]{20}$/

/**
 * Pakker inn fetch slik at hvert kall får tidsavbrudd og `redirect: 'error'`. En omdirigering
 * kunne ellers sendt Authorization-headeren (token eller verdi) videre til en annen vert.
 * Feil fra fetch erstattes med fast tekst med bare vertsnavnet: originalen kan sitere URL og headers.
 */
export function medVern(fetchFn, { timeoutMs = STANDARD_TIMEOUT_MS } = {}) {
  return async (url, init = {}) => {
    const tid = AbortSignal.timeout(timeoutMs)
    const signal = init.signal ? AbortSignal.any([init.signal, tid]) : tid
    let vert
    try {
      vert = new URL(url).host
    } catch {
      vert = 'ugyldig URL'
    }
    try {
      return await fetchFn(url, { ...init, signal, redirect: 'error' })
    } catch {
      if (tid.aborted) throw new Error(`Kall mot ${vert} avbrutt (tidsavbrudd ${timeoutMs} ms)`)
      throw new Error(`Kall mot ${vert} feilet (nettverk eller omdirigering)`)
    }
  }
}

/** Erstatter hver kjent hemmelighet i teksten. Siste vern, i tillegg til at modulene aldri tar dem med. */
function vask(tekst, hemmelige) {
  let ut = String(tekst)
  for (const h of hemmelige) {
    if (typeof h === 'string' && h.length > 0) ut = ut.replaceAll(h, '[skjult]')
  }
  return ut
}

const feilTekst = (e) => (e instanceof Error ? e.message : 'ukjent feil')

const malNavn = (m) => `${m.mal?.type}:${m.mal?.type === 'auth' ? m.mal?.felt : m.mal?.navn}`

/** Sant når målet er med i kjøringen gitt filteret (id, eller ref når bareId ikke er satt). */
function valgtAvFilter(m, { filter, bareId }) {
  return !filter || m.id === filter || (bareId !== true && m.mal?.ref === filter)
}

/** Hvorfor et mål ikke skal skrives i denne kjøringen, eller null hvis det kan skrives. */
function hindring(m, { modus, utlostAvEndring }) {
  if (m.paakoblet !== true) return 'ikke påkoblet'
  if (modus !== 'synk') return 'bare_verifiser'
  if (m.mal?.type === 'auth' && utlostAvEndring !== true) return 'ikke utløst av endring'
  return null
}

/**
 * Kjører synken for registeret.
 * @param {typeof fetch} fetchFn
 * @param {{ instans: string, mal: object[] }} reg  Validert register
 * @param {{ modus: 'synk'|'bare_verifiser', filter?: string, utlostAvEndring: boolean,
 *           tokens: { doppler: string, supabase: string },
 *           totalMs?: number, naa?: () => number, bareId?: boolean }} opts  bareId: filteret treffer bare id  totalMs: tidsbudsjett for hele kjøringen
 *           (standard 15 min); naa: klokke i ms (standard Date.now, settes i tester)
 * @returns {Promise<Array<{ id: string, ref: string, mal: string, steg: 'hent'|'sammenlign'|'skriv'|'verifiser',
 *           status: 'lik'|'skrev'|'verifisert'|'FEIL', detalj: string }>>}
 */
export async function kjorSynk(fetchFn, reg, opts) {
  const { modus, filter, tokens, bareId } = opts ?? {}
  if (!MODUSER.includes(modus)) throw new Error(`Ukjent modus (tillatt: ${MODUSER.join(', ')})`)
  if (typeof tokens?.doppler !== 'string' || tokens.doppler === '' || typeof tokens?.supabase !== 'string' || tokens.supabase === '') {
    throw new Error('Doppler- og Supabase-token må være satt')
  }
  const valgt = reg.mal.filter((m) => valgtAvFilter(m, { filter, bareId }))
  // Vault først, så Auth (Auth-feil kan stenge innlogging, så den kjøres sist).
  const rekkefolge = [...valgt.filter((m) => m.mal?.type === 'vault'), ...valgt.filter((m) => m.mal?.type === 'auth')]

  const naa = typeof opts.naa === 'function' ? opts.naa : Date.now
  const totalMs = Number.isFinite(opts.totalMs) && opts.totalMs > 0 ? opts.totalMs : STANDARD_TOTAL_MS
  const start = naa()

  const resultater = []
  // Sekvensielt: Auth skal ikke starte før Vault er ferdig, og prod-skrivinger skal ikke gå i parallell.
  for (const m of rekkefolge) {
    // Et mål som er startet fullføres (medVern begrenser hvert kall); nye mål startes ikke etter budsjettet.
    if (naa() - start >= totalMs) {
      resultater.push({ id: m.id, ref: m.mal?.ref, mal: malNavn(m), steg: 'hent', status: 'FEIL', detalj: 'tidsbudsjett brukt opp, ikke kjørt' })
      continue
    }
    resultater.push(await kjorMal(fetchFn, m, opts))
  }
  return resultater
}

async function kjorMal(fetchFn, m, opts) {
  const { tokens } = opts
  const r = { id: m.id, ref: m.mal?.ref, mal: malNavn(m) }
  let steg = 'hent'
  let verdi
  try {
    verdi = await hentVerdi(fetchFn, tokens.doppler, m.doppler)
    // supabaseToken: brukes bare til opprydding av testrader (verifiser.rydd) i auth-epost.
    const ctx = { verdi, dopplerToken: tokens.doppler, supabaseToken: tokens.supabase }
    const grunn = hindring(m, opts)
    const ferdig = m.mal.type === 'vault' ? await kjorVault(fetchFn, m, verdi, ctx, grunn, tokens, (s) => (steg = s)) : await kjorAuth(fetchFn, m, verdi, ctx, grunn, tokens, (s) => (steg = s))
    const ut = { ...r, ...ferdig, detalj: vask(ferdig.detalj, [verdi, tokens.doppler, tokens.supabase, tokens.auth]) }
    // Hashen (aldri verdien) av det som faktisk ble skrevet, for hashlageret. Skrives ikke ut.
    if (m.mal.type === 'auth' && ut.status === 'skrev') ut.verdiHash = verdiHash(verdi)
    return ut
  } catch (e) {
    // Ett mål som kaster stopper ikke de andre.
    return { ...r, steg, status: 'FEIL', detalj: vask(feilTekst(e), [verdi, tokens.doppler, tokens.supabase, tokens.auth]) }
  }
}

async function kjorVault(fetchFn, m, verdi, ctx, grunn, tokens, settSteg) {
  const { ref, navn } = m.mal
  settSteg('sammenlign')
  const sammen = await vaultLik(fetchFn, tokens.supabase, ref, navn, verdi)
  const skriv = sammen !== 'lik' && grunn === null
  let tekst = { lik: 'lik Doppler', ulik: 'ulik Doppler', mangler: 'mangler i Vault' }[sammen]
  if (skriv) {
    settSteg('skriv')
    await vaultSkriv(fetchFn, tokens.supabase, ref, navn, verdi)
    tekst += ', skrevet'
  } else if (sammen !== 'lik') {
    tekst += `, ikke skrevet (${grunn})`
  }
  settSteg('verifiser')
  const v = await verifiser(fetchFn, m, ctx)
  // Et påkoblet mål som avviker fra Doppler uten å bli skrevet (f.eks. manuell bare_verifiser)
  // er et avvik i prod, og skal aldri kunne gi Kuma «up». Ikke påkoblede mål er bare observert.
  const avvikUtenSkriving = sammen !== 'lik' && !skriv && m.paakoblet === true
  if (avvikUtenSkriving) return { steg: 'sammenlign', status: 'FEIL', detalj: `${tekst}, ${v.detalj}` }
  const status = !v.ok ? 'FEIL' : skriv ? 'skrev' : sammen === 'lik' ? 'lik' : 'verifisert'
  return { steg: 'verifiser', status, detalj: `${tekst}, ${v.detalj}` }
}

async function kjorAuth(fetchFn, m, verdi, ctx, grunn, tokens, settSteg) {
  const { ref, felt } = m.mal
  const skriv = grunn === null

  // Captcha: feil secret stenger innlogging, så den bevises mot Turnstile før den skrives.
  // Alltid captcha-verifisering her, uansett hva registeret sier (forsvar i dybden).
  if (skriv && felt === 'security_captcha_secret') {
    settSteg('verifiser')
    const v = await verifiser(fetchFn, { ...m, verifiser: { type: 'captcha' } }, ctx)
    if (!v.ok) return { steg: 'verifiser', status: 'FEIL', detalj: `${v.detalj}; ikke skrevet` }
    settSteg('skriv')
    await authSkriv(fetchFn, tokens.auth ?? tokens.supabase, ref, felt, verdi)
    return { steg: 'skriv', status: 'skrev', detalj: `${v.detalj}, skrevet` }
  }

  if (skriv) {
    settSteg('skriv')
    await authSkriv(fetchFn, tokens.auth ?? tokens.supabase, ref, felt, verdi)
  }
  settSteg('verifiser')
  const v = await verifiser(fetchFn, m, ctx)
  const status = !v.ok ? 'FEIL' : skriv ? 'skrev' : 'verifisert'
  return { steg: 'verifiser', status, detalj: `${skriv ? 'skrevet' : `ikke skrevet (${grunn})`}, ${v.detalj}` }
}

/** Én logglinje per resultat, f.eks. «lik crm-edge zxcrps… vault:edge_service_key [verifiser]: lik Doppler, verifisert 200». */
export function formaterLinje(r) {
  const kortRef = typeof r.ref === 'string' ? `${r.ref.slice(0, 6)}…` : '?'
  return `${r.status} ${r.id} ${kortRef} ${r.mal} [${r.steg}]: ${r.detalj}`
}

/**
 * Refs i Supabase-organisasjonen (GET /v1/organizations/{slug}/projects, paginert med limit/offset
 * til pagination.count er nådd). Eneste kilde til refs for validerRegister. Branch-prosjekter tas med:
 * persistente dev-brancher er gyldige mål. Feilmeldinger har stien uten query, aldri token.
 * Vern mot uendelig løkke: tom side før count er nådd, eller flere enn MAKS_SIDER sider, gir feil.
 */
export async function hentRefs(fetchFn, supabaseToken, organisasjon) {
  if (typeof organisasjon !== 'string' || organisasjon === '') throw new Error('Supabase-organisasjon mangler')
  const sti = `/v1/organizations/${encodeURIComponent(organisasjon)}/projects`
  const refs = new Set()
  let offset = 0
  for (let side = 0; ; side++) {
    if (side >= MAKS_SIDER) throw new Error(`Supabase-svaret for ${sti} hadde flere enn ${MAKS_SIDER} sider`)
    const res = await fetchFn(`${SUPABASE_API}${sti}?limit=${SIDE_STORRELSE}&offset=${offset}`, {
      headers: { Authorization: `Bearer ${supabaseToken}`, Accept: 'application/json' },
    })
    if (!res.ok) throw new Error(`Supabase svarte ${res.status} for ${sti}`)
    let svar
    try {
      svar = await res.json()
    } catch {
      throw new Error(`Supabase-svaret for ${sti} var ikke gyldig JSON`)
    }
    const liste = svar?.projects
    if (!Array.isArray(liste)) throw new Error(`Supabase-svaret for ${sti} hadde ingen prosjektliste`)
    const count = svar?.pagination?.count
    if (!Number.isInteger(count) || count < 0) throw new Error(`Supabase-svaret for ${sti} manglet gyldig pagination.count`)
    for (const p of liste) {
      const ref = p?.ref
      if (typeof ref === 'string' && GYLDIG_REF.test(ref)) refs.add(ref)
    }
    offset += liste.length
    if (offset >= count) return refs
    if (liste.length === 0) throw new Error(`Supabase-svaret for ${sti} ga tom side før alle ${count} prosjekter var hentet`)
  }
}

const BRUK = 'Bruk: synk.mjs --register <fil> --modus synk|bare_verifiser [--filter <id|ref>] [--utlost-av-endring] [--bare-id]'

/**
 * CLI-inngang. Avhengigheter sendes inn for testing. Returnerer exit-koden.
 * @returns {Promise<number>}
 */
export async function main(argv, deps = {}) {
  const {
    env = process.env,
    fetch: fetchFn = globalThis.fetch,
    lesFil = (sti) => readFile(sti, 'utf8'),
    ut = (s) => console.log(s),
    feil = (s) => console.error(s),
  } = deps
  const OAUTH_ENV = ['SUPABASE_OAUTH_CLIENT_ID', 'SUPABASE_OAUTH_CLIENT_SECRET', 'SUPABASE_OAUTH_REFRESH_TOKEN', 'SYNK_ROTERING_DOPPLER_REF']
  const hemmelige = [
    env.DOPPLER_TOKEN,
    env.SUPABASE_BOT_TOKEN,
    env.SLACK_WEBHOOK_URL,
    env.KUMA_PUSH_URL,
    env.SUPABASE_OAUTH_CLIENT_SECRET,
    env.SUPABASE_OAUTH_REFRESH_TOKEN,
    env.DOPPLER_SKRIV_TOKEN,
  ]
  const skrivUt = (s) => ut(vask(s, hemmelige))
  const skrivFeil = (s) => feil(vask(s, hemmelige))

  let args
  try {
    args = parseArgs({
      args: argv,
      options: {
        register: { type: 'string' },
        modus: { type: 'string' },
        filter: { type: 'string' },
        'utlost-av-endring': { type: 'boolean', default: false },
        'bare-id': { type: 'boolean', default: false },
        endringssjekk: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }).values
  } catch {
    skrivFeil(BRUK)
    return 1
  }
  if (!args.register || !MODUSER.includes(args.modus)) {
    skrivFeil(BRUK)
    return 1
  }
  if (!env.DOPPLER_TOKEN || !env.SUPABASE_BOT_TOKEN) {
    skrivFeil('DOPPLER_TOKEN og SUPABASE_BOT_TOKEN må være satt')
    return 1
  }
  const oauthSatt = OAUTH_ENV.filter((n) => typeof env[n] === 'string' && env[n] !== '')
  if (oauthSatt.length > 0 && oauthSatt.length < OAUTH_ENV.length) {
    skrivFeil('OAuth for Auth-skriving er halvveis satt opp: client id, client secret, refresh token og Doppler-ref må alle være satt, eller ingen')
    return 1
  }
  const brukOAuth = oauthSatt.length === OAUTH_ENV.length
  const hashRef = env.SYNK_HASH_DOPPLER_REF && env.DOPPLER_SKRIV_TOKEN ? env.SYNK_HASH_DOPPLER_REF : null
  if (args.endringssjekk && hashRef === null) {
    skrivFeil('--endringssjekk krever hashlager: SYNK_HASH_DOPPLER_REF og DOPPLER_SKRIV_TOKEN')
    return 1
  }

  // Ett vern for alle utgående kall: Doppler, Supabase, Resend, Cloudflare, Slack og Kuma.
  const vernet = medVern(fetchFn)

  // Stopp før noen mål er kjørt: varsle Slack og Kuma down med bare stegnavnet (fast tekst),
  // så en natt uten synk (f.eks. utløpt bot-token) ikke blir stille. Exit er alltid 1.
  const avbryt = async (steg) => {
    try {
      await varsleAvbrudd(vernet, steg, { slackUrl: env.SLACK_WEBHOOK_URL, kumaPushUrl: env.KUMA_PUSH_URL })
    } catch (e) {
      skrivFeil(feilTekst(e))
    }
    return 1
  }

  let steg = 'les register'
  try {
    let reg
    try {
      reg = JSON.parse(await lesFil(args.register))
    } catch {
      skrivFeil(`Kunne ikke lese registeret ${args.register}`)
      return await avbryt(steg)
    }

    // Instansen avgjør organisasjonen og dermed hvilke refs som hentes. Ukjent eller manglende
    // instans stopper her, før noe kall til Supabase. Bare egne nøkler i INSTANSER (aldri prototypen).
    steg = 'valider register'
    const instans = reg !== null && typeof reg === 'object' ? reg.instans : undefined
    if (!INSTANSER.includes(instans) || !Object.hasOwn(ORGANISASJONER, instans)) {
      skrivFeil(`Registeret har ukjent eller manglende instans (tillatt: ${INSTANSER.join(', ')}), ingenting kjøres`)
      return await avbryt(steg)
    }

    steg = 'hent refs'
    const refs = await hentRefs(vernet, env.SUPABASE_BOT_TOKEN, ORGANISASJONER[instans])
    steg = 'valider register'
    const validering = validerRegister(reg, refs)
    if (!validering.ok) {
      skrivFeil('Registeret er ugyldig, ingenting kjøres:')
      for (const f of validering.feil) skrivFeil(`- ${f}`)
      return await avbryt(steg)
    }
    // Manuell Auth-skriving (skriv_auth) skal treffe nøyaktig ett navngitt mål, aldri alle mål på en ref.
    if (args['bare-id'] && !reg.mal.some((m) => m.id === args.filter)) {
      skrivFeil('--bare-id krever et filter som er en mål-id i registeret')
      return 1
    }
    const synkValg = {
      modus: args.modus,
      filter: args.filter,
      utlostAvEndring: args['utlost-av-endring'] || args.endringssjekk,
      bareId: args['bare-id'],
    }
    const tokens = { doppler: env.DOPPLER_TOKEN, supabase: env.SUPABASE_BOT_TOKEN }
    const filterTraff = reg.mal.some((m) => valgtAvFilter(m, synkValg))

    // Hashporten: Auth skrives bare når Doppler-verdien er endret siden sist skrevne (ikke ved manuell skriv_auth).
    let kjorReg = reg
    const hashPort = hashRef !== null && args.modus === 'synk' && (args.endringssjekk || (args['utlost-av-endring'] && !args['bare-id']))
    if (hashPort) {
      steg = 'les hashlager'
      const lager = await lesHashlager(vernet, env.DOPPLER_SKRIV_TOKEN, hashRef)
      steg = 'sammenlign hasher'
      const uendret = new Set()
      for (const m of reg.mal) {
        if (m.mal?.type !== 'auth' || m.paakoblet !== true || !valgtAvFilter(m, synkValg)) continue
        let v
        try {
          v = await hentVerdi(vernet, env.DOPPLER_TOKEN, m.doppler)
        } catch {
          continue // målet kjøres og får FEIL i hent-steget
        }
        hemmelige.push(v)
        if (lager[m.id] === verdiHash(v)) uendret.add(m.id)
      }
      kjorReg = {
        ...reg,
        mal: reg.mal.filter(
          (m) => !uendret.has(m.id) && (!args.endringssjekk || (m.mal?.type === 'auth' && m.paakoblet === true)),
        ),
      }
      for (const id of uendret) skrivUt(`uendret ${id}: lik sist skrevne hash, ikke skrevet`)
    }

    // OAuth-tokenet fornyes bare når minst ett Auth-mål faktisk skal skrives (ikke nattlig verifisering).
    const authSkalSkrives = kjorReg.mal.some(
      (m) => m.mal?.type === 'auth' && valgtAvFilter(m, synkValg) && hindring(m, synkValg) === null,
    )
    if (brukOAuth && authSkalSkrives) {
      steg = 'hent OAuth-token'
      const { accessToken, nyttRefreshToken } = await hentOAuthToken(vernet, {
        clientId: env.SUPABASE_OAUTH_CLIENT_ID,
        clientSecret: env.SUPABASE_OAUTH_CLIENT_SECRET,
        refreshToken: env.SUPABASE_OAUTH_REFRESH_TOKEN,
      })
      hemmelige.push(accessToken)
      if (nyttRefreshToken !== null) {
        hemmelige.push(nyttRefreshToken)
        // Det gamle refresh tokenet kan være brukt opp nå: det nye må lagres før noe annet skjer.
        steg = 'lagre rotert refresh token'
        if (!env.DOPPLER_SKRIV_TOKEN) throw new Error('Supabase roterte refresh token, men DOPPLER_SKRIV_TOKEN mangler; nytt samtykke kan trenges')
        try {
          await lagreIDoppler(vernet, env.DOPPLER_SKRIV_TOKEN, env.SYNK_ROTERING_DOPPLER_REF, nyttRefreshToken)
        } catch (e) {
          throw new Error(`Rotert refresh token ble ikke lagret i Doppler (${feilTekst(e)}); nytt samtykke kan trenges`)
        }
      }
      tokens.auth = accessToken
    }
    steg = 'kjør mål'

    const resultater = await kjorSynk(vernet, kjorReg, { ...synkValg, tokens })
    if (args.filter && !filterTraff) {
      skrivFeil(`Filteret «${args.filter}» traff ingen mål`)
      return 1
    }

    if (args.endringssjekk && resultater.length === 0) {
      skrivUt(`Doppler-synk ${reg.instans} (endringssjekk): ingen endring`)
      return 0
    }

    for (const r of resultater) skrivUt(formaterLinje(r))
    const antallFeil = resultater.filter((r) => r.status === 'FEIL').length
    skrivUt(`Doppler-synk ${reg.instans} (${args.endringssjekk ? 'endringssjekk' : args.modus}): ${resultater.length} mål, ${antallFeil} FEIL`)

    // Hash for hvert Auth-mål som ble skrevet og verifisert, så neste endringssjekk ikke skriver på nytt.
    let hashFeilet = false
    const nyeHasher = Object.fromEntries(resultater.filter((r) => typeof r.verdiHash === 'string').map((r) => [r.id, r.verdiHash]))
    if (hashRef !== null && Object.keys(nyeHasher).length > 0) {
      try {
        await lagreHasher(vernet, env.DOPPLER_SKRIV_TOKEN, hashRef, nyeHasher)
        skrivUt(`hashlager oppdatert for ${Object.keys(nyeHasher).length} mål`)
      } catch (e) {
        skrivFeil(`Hashlageret ble ikke oppdatert: ${feilTekst(e)}`)
        hashFeilet = true
      }
    }

    // En filtrert kjøring eller en endringssjekk dekker ikke hele registeret, så den får ikke melde Kuma «up».
    const kumaPushUrl = args.endringssjekk || (args.filter && antallFeil === 0) ? undefined : env.KUMA_PUSH_URL
    let varslingFeilet = hashFeilet
    // Uten Kuma-URL kan en ufiltrert kjøring aldri bevise at den har kjørt: det er en feil.
    if (!env.KUMA_PUSH_URL && !args.endringssjekk) {
      skrivFeil('KUMA_PUSH_URL mangler: Kuma ble ikke varslet')
      if (!args.filter) varslingFeilet = true
    }
    steg = 'varsle'
    try {
      await varsle(vernet, resultater, { slackUrl: env.SLACK_WEBHOOK_URL, kumaPushUrl, instans: reg.instans })
    } catch (e) {
      skrivFeil(feilTekst(e))
      varslingFeilet = true
    }
    return antallFeil > 0 || varslingFeilet ? 1 : 0
  } catch (e) {
    skrivFeil(`Doppler-synk stoppet i steg «${steg}»: ${feilTekst(e)}`)
    return await avbryt(steg)
  }
}

function erHovedmodul() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (erHovedmodul()) process.exitCode = await main(process.argv.slice(2))
