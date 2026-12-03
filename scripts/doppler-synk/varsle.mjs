// Varsling for synk-motoren: én Slack-melding per mål med FEIL, og Kuma push-monitoren får
// «up» bare når hele kjøringen er grønn (ellers «down» med antall feil). `fetch` sendes inn.
// Slack- og Kuma-URL-ene er hemmeligheter: de havner aldri i en feilmelding eller logglinje.
// Meldingene bygges bare av id, ref, mål, steg, status og detalj (som allerede er uten verdier).

/** Slack-tekst for ett feilet mål. */
export function slackTekst(r, instans) {
  const hvem = instans ? `Doppler-synk ${instans}` : 'Doppler-synk'
  return `${hvem}: FEIL i ${r.id} (${r.ref} ${r.mal}), steg ${r.steg}: ${r.detalj}`
}

/**
 * Sender varsler for en kjøring. Prøver alle leveranser før den eventuelt kaster, så en
 * Slack-feil ikke hindrer Kuma-pushen. Kaster med fast tekst (uten URL) hvis noe ikke kom fram.
 * @param {typeof fetch} fetchFn
 * @param {Array<{id: string, ref: string, mal: string, steg: string, status: string, detalj: string}>} resultater
 * @param {{ slackUrl?: string, kumaPushUrl?: string, instans?: string }} opts
 * @returns {Promise<void>}
 */
export async function varsle(fetchFn, resultater, { slackUrl, kumaPushUrl, instans } = {}) {
  const feil = resultater.filter((r) => r.status === 'FEIL')
  const mislykket = []

  if (slackUrl) {
    for (const r of feil) {
      try {
        const res = await fetchFn(slackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: slackTekst(r, instans) }),
        })
        if (!res.ok) mislykket.push(`Slack svarte ${res.status} for ${r.id}`)
      } catch {
        // Feilen fra fetch kan sitere URL-en, så den kastes ikke videre.
        mislykket.push(`Slack-kallet feilet for ${r.id}`)
      }
    }
  } else if (feil.length > 0) {
    mislykket.push('Slack-URL mangler, feil ble ikke varslet')
  }

  if (kumaPushUrl) {
    let url
    try {
      url = new URL(kumaPushUrl)
    } catch {
      url = null
      mislykket.push('Kuma-URL er ugyldig')
    }
    if (url) {
      url.searchParams.set('status', feil.length === 0 ? 'up' : 'down')
      url.searchParams.set('msg', feil.length === 0 ? 'OK' : `${feil.length} feil`)
      try {
        const res = await fetchFn(url.toString(), { method: 'GET' })
        if (!res.ok) mislykket.push(`Kuma svarte ${res.status}`)
      } catch {
        mislykket.push('Kuma-kallet feilet')
      }
    }
  }

  if (mislykket.length > 0) throw new Error(`Varsling feilet: ${mislykket.join('; ')}`)
}
