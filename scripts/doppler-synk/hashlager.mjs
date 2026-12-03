// Hashlager for Auth-mål: sha256 av sist skrevne Doppler-verdi per mål-id, lagret som én JSON-secret i
// instansens egen Doppler-config (aldri selve verdiene). Brukes til å skrive Auth bare når verdien er endret,
// slik at OAuth refresh tokenet bare fornyes ved faktisk endring. `fetch` sendes inn som første parameter.
// Feilmeldinger har bare status og faste tekster.
import { createHash } from 'node:crypto'

import { parseDopplerRef } from './register.mjs'
import { lagreIDoppler } from './oauth.mjs'

const DOPPLER_API = 'https://api.doppler.com'

/** Full sha256 (hex) av verdien. */
export function verdiHash(verdi) {
  return createHash('sha256').update(verdi).digest('hex')
}

/**
 * Leser hashlageret. Secret som ikke finnes (404) gir tomt lager: alle mål regnes da som endret.
 * @returns {Promise<Record<string, string>>}
 */
export async function lesHashlager(fetchFn, token, ref) {
  let deler
  try {
    deler = parseDopplerRef(ref)
  } catch {
    throw new Error('Ugyldig Doppler-ref for hashlageret')
  }
  const url = new URL('/v3/configs/config/secret', DOPPLER_API)
  url.searchParams.set('project', deler.prosjekt)
  url.searchParams.set('config', deler.config)
  url.searchParams.set('name', deler.navn)
  let res
  try {
    res = await fetchFn(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  } catch {
    throw new Error('Doppler-kall feilet ved lesing av hashlageret')
  }
  if (res.status === 404) return {}
  if (!res.ok) throw new Error(`Doppler svarte ${res.status} ved lesing av hashlageret`)
  let lager
  try {
    lager = JSON.parse((await res.json())?.value?.computed ?? '{}')
  } catch {
    throw new Error('Hashlageret er ikke gyldig JSON')
  }
  if (lager === null || typeof lager !== 'object' || Array.isArray(lager)) throw new Error('Hashlageret er ikke et objekt')
  const ut = {}
  for (const [id, h] of Object.entries(lager)) if (typeof h === 'string') ut[id] = h
  return ut
}

/** Fletter `nye` (id -> hash) inn i lageret slik det er nå, og lagrer. Andre måls hasher beholdes. */
export async function lagreHasher(fetchFn, token, ref, nye) {
  if (Object.keys(nye).length === 0) return
  const lager = await lesHashlager(fetchFn, token, ref)
  await lagreIDoppler(fetchFn, token, ref, JSON.stringify({ ...lager, ...nye }))
}
