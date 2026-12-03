// OAuth for Auth-skriving: bytter instansens refresh token mot et kortlevd access token fra
// Supabase-OAuth-appen (scope bare Auth). Brukes bare til PATCH /config/auth; refs og Vault går
// fortsatt med SUPABASE_BOT_TOKEN. `fetch` sendes inn som første parameter.
// Roterer Supabase refresh tokenet, lagres det nye tilbake i Doppler med et eget skrivetoken
// (Doppler synker det videre til GitHub-miljøet).
// Feilmeldinger inneholder bare status og faste tekster: aldri svartekst, token, verdi eller Doppler-ref.
import { parseDopplerRef } from './register.mjs'

const TOKEN_URL = 'https://api.supabase.com/v1/oauth/token'
const DOPPLER_SECRETS_URL = 'https://api.doppler.com/v3/configs/config/secrets'

/**
 * @returns {Promise<{ accessToken: string, nyttRefreshToken: string | null }>}
 *   nyttRefreshToken er null når Supabase ikke roterte (samme eller ingen refresh token i svaret).
 */
export async function hentOAuthToken(fetchFn, { clientId, clientSecret, refreshToken }) {
  for (const [navn, v] of [['client_id', clientId], ['client_secret', clientSecret], ['refresh_token', refreshToken]]) {
    if (typeof v !== 'string' || v === '') throw new Error(`OAuth ${navn} mangler`)
  }
  let res
  try {
    res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString(),
    })
  } catch {
    throw new Error('Kallet mot Supabase OAuth feilet')
  }
  if (!res.ok) throw new Error(`Supabase OAuth svarte ${res.status} ved fornying av token`)
  let body
  try {
    body = await res.json()
  } catch {
    throw new Error('Supabase OAuth-svaret var ikke gyldig JSON')
  }
  const accessToken = body?.access_token
  if (typeof accessToken !== 'string' || accessToken === '') throw new Error('Supabase OAuth-svaret manglet access token')
  const ny = body?.refresh_token
  const nyttRefreshToken = typeof ny === 'string' && ny !== '' && ny !== refreshToken ? ny : null
  return { accessToken, nyttRefreshToken }
}

/**
 * Lagrer `verdi` i Doppler-secreten `ref` ('prosjekt/config/NAVN'). Verdien sendes bare i body.
 * @returns {Promise<void>}
 */
export async function lagreIDoppler(fetchFn, skrivToken, ref, verdi) {
  if (typeof skrivToken !== 'string' || skrivToken === '') throw new Error('Doppler-skrivetoken mangler')
  if (typeof verdi !== 'string' || verdi === '') throw new Error('Tom verdi avvist for refresh token')
  let deler
  try {
    deler = parseDopplerRef(ref)
  } catch {
    throw new Error('Ugyldig Doppler-ref for refresh token')
  }
  const { prosjekt, config, navn } = deler
  let res
  try {
    res = await fetchFn(DOPPLER_SECRETS_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${skrivToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ project: prosjekt, config, secrets: { [navn]: verdi } }),
    })
  } catch {
    throw new Error('Doppler-kall feilet ved lagring av refresh token')
  }
  if (!res.ok) throw new Error(`Doppler svarte ${res.status} ved lagring av refresh token`)
}
