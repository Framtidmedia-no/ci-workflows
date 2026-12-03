// Auth-mål for synk-motoren: skriver ett hemmelig Auth-felt via Management API
// (PATCH /v1/projects/{ref}/config/auth). `fetch` sendes inn som første parameter.
// Auth-config kan ikke leses tilbake, så det finnes ingen sammenligning her: når verdien skal
// skrives avgjøres av kalleren (Task 6).
// Feilmeldinger inneholder bare status, ref og feltnavn: aldri svartekst, verdi eller token.
// Svaret (hele Auth-configen) leses aldri.

const SUPABASE_API = 'https://api.supabase.com'
const TILLATTE_FELT = new Set(['smtp_pass', 'security_captcha_secret'])

/**
 * Skriver `verdi` til Auth-feltet `felt` i prosjektet `ref`. Bare det ene feltet sendes.
 * @returns {Promise<void>}
 */
export async function authSkriv(fetchFn, token, ref, felt, verdi) {
  if (typeof felt !== 'string' || !TILLATTE_FELT.has(felt)) {
    throw new Error('Auth-felt ikke tillatt: bare smtp_pass og security_captcha_secret kan skrives')
  }
  if (typeof verdi !== 'string' || verdi === '') throw new Error(`Tom verdi avvist for Auth ${felt}`)

  const url = `${SUPABASE_API}/v1/projects/${encodeURIComponent(ref)}/config/auth`
  let res
  try {
    res = await fetchFn(url, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ [felt]: verdi }),
    })
  } catch {
    // Feilen fra fetch kan sitere URL/headers, så den kastes ikke videre (heller ikke som cause).
    throw new Error(`Kallet mot Supabase feilet for Auth ${ref}/${felt}`)
  }
  if (!res.ok) throw new Error(`Supabase svarte ${res.status} for Auth ${ref}/${felt}`)
}
