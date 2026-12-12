// Register og validering for Doppler-synk-motoren: ett register per instans (framtid | gr) som
// sier hvilken Doppler-secret som skal inn i hvilken Supabase Vault-/Auth-verdi, og hvordan det
// verifiseres. Valideringen er sperren mot at Framtid og Gange-Rolv blandes: hvert Doppler-ledd
// må ligge i instansens egen `doppler_prosjekter`, og hver Supabase-ref må være en ref i
// instansens Supabase-organisasjon (sendes inn som `refs`, hentet med instansens scopede org-token).
// Ingen secret-verdier leses her, bare navn og referanser.

export const INSTANSER = ['framtid', 'gr']
// Supabase-organisasjonen (slug) til hver instans. Organisasjonen avledes av `reg.instans`, så
// registeret har ikke eget felt for den. Scopede bot-tokens er bundet til én organisasjon og får 403
// på GET /v1/projects, så refs hentes fra GET /v1/organizations/{slug}/projects.
export const ORGANISASJONER = Object.freeze({ framtid: 'ikhnlupggzjicdnoswfa', gr: 'mwftelwachyidiajjnib' })
export const AUTH_FELT = ['smtp_pass', 'security_captcha_secret']
export const MAL_TYPER = ['vault', 'auth']
export const VERIFISER_TYPER = ['http', 'auth-epost', 'captcha']
// Doppler-prosjekter til Gange-Rolv har dette prefikset; det skiller instansene i tillegg til listen.
export const GR_PREFIKS = 'gange-rolv-'
const GYLDIG_ID = /^[a-z0-9-]+$/
// verifiser.rydd: rader som triggerne lager når auth-epost oppretter testbrukeren, og som ikke
// forsvinner med brukeren (ingen FK mot auth.users). Identifikatorene settes inn i SQL, så bare
// public-tabeller og enkle navn med små bokstaver slippes gjennom. Brukes også i verifiser.mjs.
export const RYDD_TABELL = /^public\.[a-z_][a-z0-9_]{0,62}$/
export const RYDD_KOLONNE = /^[a-z_][a-z0-9_]{0,62}$/
export const MAKS_RYDD = 5

/** Sant hvis rydd er en gyldig liste med 1–MAKS_RYDD { tabell, kolonne } uten andre nøkler. */
export function gyldigRydd(rydd) {
  if (!Array.isArray(rydd) || rydd.length === 0 || rydd.length > MAKS_RYDD) return false
  return rydd.every(
    (r) =>
      r !== null &&
      typeof r === 'object' &&
      !Array.isArray(r) &&
      Object.keys(r).length === 2 &&
      typeof r.tabell === 'string' &&
      RYDD_TABELL.test(r.tabell) &&
      typeof r.kolonne === 'string' &&
      RYDD_KOLONNE.test(r.kolonne),
  )
}
// Hvilken verifisering hvert Auth-felt må ha. Captcha-secreten må bevises mot Turnstile før den
// skrives, så den kan ikke få en annen (svakere) verifisering via registeret.
const AUTH_VERIFISERING = { smtp_pass: 'auth-epost', security_captcha_secret: 'captcha' }
// Hvilke mål-typer hver verifisering er lov på.
const VERIFISERING_MAL = { http: 'vault', 'auth-epost': 'auth', captcha: 'auth' }

// Secrets som appen selv har i miljøet og kan bekrefte på eget domene. Hver oppføring binder én
// eksakt Doppler-ref til én eksakt URL (origin + sti, uten query/fragment): ingen annen secret, config
// eller rute kan få verdien som Bearer.
const APP_VERIFISERINGER = [
  { doppler: 'framtidmedia-no/prd/KONTAKTSKJEMA_DB_NOKKEL', url: 'https://framtidmedia.no/api/synk-helse' },
]

/** Sant hvis url og Doppler-ref sammen er en oppføring i APP_VERIFISERINGER (https, standardport, uten brukerinfo). */
function erAppUrl(url, dopplerRef) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') {
    return false
  }
  return APP_VERIFISERINGER.some((a) => a.doppler === dopplerRef && a.url === u.origin + u.pathname)
}

/** Sant hvis url er https mot nøyaktig <ref>.supabase.co (standardport, uten brukerinfo). */
function erSupabaseUrl(url, ref) {
  let u
  try {
    u = new URL(url)
  } catch {
    return false
  }
  return u.protocol === 'https:' && u.hostname === `${ref}.supabase.co` && u.port === '' && u.username === '' && u.password === ''
}

/** Leser 'prosjekt/config/NAVN'. Kaster hvis formatet ikke er nøyaktig tre ikke-tomme ledd. */
export function parseDopplerRef(s) {
  if (typeof s !== 'string') throw new Error(`Doppler-ref må være tekst på formen prosjekt/config/NAVN, fikk ${typeof s}`)
  const deler = s.split('/')
  if (deler.length !== 3 || deler.some((d) => d.trim() === '')) {
    throw new Error(`Ugyldig Doppler-ref «${s}»: forventet prosjekt/config/NAVN`)
  }
  const [prosjekt, config, navn] = deler
  return { prosjekt, config, navn }
}

function erTekst(v) {
  return typeof v === 'string' && v.trim() !== ''
}

/**
 * Validerer et register mot instansens regler.
 * @param {object} reg  { instans, doppler_prosjekter, mal }
 * @param {Set<string>} refs  Supabase-refer i instansens organisasjon (fra hentRefs med ORGANISASJONER[instans])
 * @returns {{ ok: boolean, feil: string[] }}
 */
export function validerRegister(reg, refs) {
  const feil = []
  if (reg === null || typeof reg !== 'object') return { ok: false, feil: ['Registeret må være et objekt'] }

  if (!INSTANSER.includes(reg.instans)) feil.push(`Ukjent instans «${reg.instans}» (tillatt: ${INSTANSER.join(', ')})`)

  const prosjekter = Array.isArray(reg.doppler_prosjekter) ? reg.doppler_prosjekter : null
  if (!prosjekter || !prosjekter.every(erTekst)) feil.push('doppler_prosjekter må være en liste med tekst')
  const tillatt = new Set(prosjekter ?? [])
  // Framtid og Gange-Rolv blandes aldri: gr har bare gange-rolv-prosjekter, framtid ingen.
  for (const p of (prosjekter ?? []).filter(erTekst)) {
    const erGr = p.startsWith(GR_PREFIKS)
    if (reg.instans === 'gr' && !erGr) feil.push(`Doppler-prosjektet «${p}» starter ikke med ${GR_PREFIKS} og hører ikke til instansen gr`)
    if (reg.instans === 'framtid' && erGr) feil.push(`Doppler-prosjektet «${p}» starter med ${GR_PREFIKS} og hører ikke til instansen framtid`)
  }

  if (!Array.isArray(reg.mal)) {
    feil.push('mal må være en liste')
    return { ok: false, feil }
  }

  // Sjekker én Doppler-ref og at prosjektet hører til instansen. Gir null ved feil.
  const sjekkDoppler = (ref, hvor) => {
    let p
    try {
      p = parseDopplerRef(ref)
    } catch (e) {
      feil.push(`${hvor}: ${e.message}`)
      return
    }
    if (!tillatt.has(p.prosjekt)) feil.push(`${hvor}: Doppler-prosjektet «${p.prosjekt}» er ikke i doppler_prosjekter for instansen «${reg.instans}»`)
  }

  const sett = new Set()
  for (const [i, m] of reg.mal.entries()) {
    const navn = typeof m?.id === 'string' && GYLDIG_ID.test(m.id) ? m.id : `mal[${i}]`
    if (m === null || typeof m !== 'object') {
      feil.push(`${navn}: må være et objekt`)
      continue
    }

    if (!erTekst(m.id)) feil.push(`${navn}: mangler id`)
    else if (!GYLDIG_ID.test(m.id)) feil.push(`mal[${i}]: id kan bare ha a-z, 0-9 og bindestrek`)
    else if (sett.has(m.id)) feil.push(`Duplikat id «${m.id}»`)
    else sett.add(m.id)

    if (typeof m.paakoblet !== 'boolean') feil.push(`${navn}: paakoblet må være true eller false`)

    sjekkDoppler(m.doppler, `${navn}.doppler`)

    const mal = m.mal
    if (mal === null || typeof mal !== 'object') {
      feil.push(`${navn}: mangler mal`)
    } else {
      if (!MAL_TYPER.includes(mal.type)) feil.push(`${navn}: ukjent mal-type «${mal.type}» (tillatt: ${MAL_TYPER.join(', ')})`)
      if (!erTekst(mal.ref)) feil.push(`${navn}: mal.ref mangler`)
      else if (!refs.has(mal.ref)) feil.push(`${navn}: Supabase-ref «${mal.ref}» finnes ikke i instansens organisasjon`)
      if (mal.type === 'vault' && !erTekst(mal.navn)) feil.push(`${navn}: vault-mål mangler navn`)
      if (mal.type === 'auth' && !AUTH_FELT.includes(mal.felt)) feil.push(`${navn}: ukjent auth-felt «${mal.felt}» (tillatt: ${AUTH_FELT.join(', ')})`)
    }

    const v = m.verifiser
    if (v === null || typeof v !== 'object') {
      feil.push(`${navn}: mangler verifiser`)
    } else if (!VERIFISER_TYPER.includes(v.type)) {
      feil.push(`${navn}: ukjent verifiser-type «${v.type}» (tillatt: ${VERIFISER_TYPER.join(', ')})`)
    } else {
      if (MAL_TYPER.includes(mal?.type) && VERIFISERING_MAL[v.type] !== mal.type) {
        feil.push(`${navn}: verifiser-type «${v.type}» er bare lov på ${VERIFISERING_MAL[v.type]}-mål`)
      }
      if (mal?.type === 'auth' && AUTH_FELT.includes(mal.felt) && AUTH_VERIFISERING[mal.felt] !== v.type) {
        feil.push(`${navn}: auth-feltet ${mal.felt} krever verifiser-type «${AUTH_VERIFISERING[mal.felt]}»`)
      }
    }
    if (v?.type === 'http') {
      // Verdien kan sendes som Bearer, så kallet må gå til målets eget Supabase-prosjekt
      // eller til appen som selv eier secreten (APP_VERIFISERINGSVERTER).
      if (!erTekst(v.url)) feil.push(`${navn}: verifiser.url mangler`)
      else if (!(erTekst(mal?.ref) && erSupabaseUrl(v.url, mal.ref)) && !erAppUrl(v.url, m.doppler)) {
        feil.push(`${navn}: verifiser.url må være https mot <mal.ref>.supabase.co eller en godkjent appverifisering`)
      }
      if (!Array.isArray(v.forvent) || v.forvent.length === 0 || !v.forvent.every(Number.isInteger)) {
        feil.push(`${navn}: verifiser.forvent må være en liste med statuskoder`)
      }
    } else if (v?.type === 'auth-epost') {
      sjekkDoppler(v.service_role, `${navn}.verifiser.service_role`)
      sjekkDoppler(v.resend, `${navn}.verifiser.resend`)
    }
    if (v !== null && typeof v === 'object' && v.rydd !== undefined) {
      if (v.type !== 'auth-epost') feil.push(`${navn}: verifiser.rydd er bare lov på auth-epost`)
      else if (!gyldigRydd(v.rydd)) {
        feil.push(`${navn}: verifiser.rydd må være en liste med 1–${MAKS_RYDD} { tabell: public.<navn>, kolonne: <navn> } (små bokstaver, tall og _)`)
      }
    }
  }

  return { ok: feil.length === 0, feil }
}
