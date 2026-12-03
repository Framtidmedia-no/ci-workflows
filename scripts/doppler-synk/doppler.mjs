// Doppler-klient for synk-motoren. `fetch` sendes inn som første parameter (ingen global
// fetch), så testene kjører uten nett. Secret-verdier og token skal aldri inn i feilmeldinger.
import { createHash } from 'node:crypto'

import { parseDopplerRef } from './register.mjs'

const DOPPLER_API = 'https://api.doppler.com'

/**
 * Henter den beregnede (computed) verdien til én Doppler-secret.
 * @param {typeof fetch} fetchFn
 * @param {string} token  Doppler-token (sendes bare i Authorization-headeren)
 * @param {string} ref    'prosjekt/config/NAVN'
 * @returns {Promise<string>}
 */
export async function hentVerdi(fetchFn, token, ref) {
  const { prosjekt, config, navn } = parseDopplerRef(ref)
  const url = new URL('/v3/configs/config/secret', DOPPLER_API)
  url.searchParams.set('project', prosjekt)
  url.searchParams.set('config', config)
  url.searchParams.set('name', navn)

  let res
  try {
    res = await fetchFn(url.toString(), {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    })
  } catch {
    // Feilen fra fetch kan sitere URL/headers (token), så den kastes ikke videre (heller ikke som cause).
    throw new Error(`Doppler-kall feilet for ${ref}`)
  }
  // Svarteksten leses ikke inn i meldingen: den kan ekko token eller verdi.
  if (!res.ok) throw new Error(`Doppler svarte ${res.status} for ${ref}`)

  // Ugyldig JSON: SyntaxError kan sitere svarteksten (og dermed verdien), så den kastes ikke videre.
  let body
  try {
    body = await res.json()
  } catch {
    throw new Error(`Doppler-svaret var ikke gyldig JSON for ${ref}`)
  }
  // Doppler svarer { success, name, value: { raw, computed, … } }: verdien ligger på toppnivå, ikke under `secret`.
  const verdi = body?.value?.computed
  if (typeof verdi !== 'string') throw new Error(`Doppler-svaret mangler computed-verdi for ${ref}`)
  return verdi
}

/** Første 8 hex-tegn av sha256: det eneste av en verdi som får vises i logg og rapport. */
export function prefiks(verdi) {
  return createHash('sha256').update(verdi).digest('hex').slice(0, 8)
}
