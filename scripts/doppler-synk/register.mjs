// Register og validering for Doppler-synk-motoren: ett register per instans (framtid | gr) som
// sier hvilken Doppler-secret som skal inn i hvilken Supabase Vault-/Auth-verdi, og hvordan det
// verifiseres. Valideringen er sperren mot at Framtid og Gange-Rolv blandes: hvert Doppler-ledd
// må ligge i instansens egen `doppler_prosjekter`, og hver Supabase-ref må være en ref
// bot-brukeren ser i instansens organisasjon (sendes inn som `refs`).
// Ingen secret-verdier leses her, bare navn og referanser.

export const INSTANSER = ['framtid', 'gr']
export const AUTH_FELT = ['smtp_pass', 'security_captcha_secret']
export const MAL_TYPER = ['vault', 'auth']
export const VERIFISER_TYPER = ['http', 'auth-epost', 'captcha']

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
 * @param {Set<string>} refs  Supabase-refer bot-brukeren ser i instansens organisasjon
 * @returns {{ ok: boolean, feil: string[] }}
 */
export function validerRegister(reg, refs) {
  const feil = []
  if (reg === null || typeof reg !== 'object') return { ok: false, feil: ['Registeret må være et objekt'] }

  if (!INSTANSER.includes(reg.instans)) feil.push(`Ukjent instans «${reg.instans}» (tillatt: ${INSTANSER.join(', ')})`)

  const prosjekter = Array.isArray(reg.doppler_prosjekter) ? reg.doppler_prosjekter : null
  if (!prosjekter || !prosjekter.every(erTekst)) feil.push('doppler_prosjekter må være en liste med tekst')
  const tillatt = new Set(prosjekter ?? [])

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
    const navn = erTekst(m?.id) ? m.id : `mal[${i}]`
    if (m === null || typeof m !== 'object') {
      feil.push(`${navn}: må være et objekt`)
      continue
    }

    if (!erTekst(m.id)) feil.push(`${navn}: mangler id`)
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
    } else if (v.type === 'http') {
      if (!erTekst(v.url)) feil.push(`${navn}: verifiser.url mangler`)
      if (!Array.isArray(v.forvent) || v.forvent.length === 0 || !v.forvent.every(Number.isInteger)) {
        feil.push(`${navn}: verifiser.forvent må være en liste med statuskoder`)
      }
    } else if (v.type === 'auth-epost') {
      sjekkDoppler(v.service_role, `${navn}.verifiser.service_role`)
      sjekkDoppler(v.resend, `${navn}.verifiser.resend`)
    }
  }

  return { ok: feil.length === 0, feil }
}
