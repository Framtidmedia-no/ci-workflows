// Vault-mål for synk-motoren: sammenligner og skriver Supabase Vault-secrets via Management API
// (POST /v1/projects/{ref}/database/query). `fetch` sendes inn som første parameter.
// Sammenligningen skjer i SQL mot sha256 av verdien, så selve verdien sendes bare ved skriving.
// Feilmeldinger inneholder bare status, ref og navn: aldri svartekst, verdi eller token.
import { createHash, randomBytes } from 'node:crypto'

const SUPABASE_API = 'https://api.supabase.com'
const GYLDIG_NAVN = /^[a-z0-9_]+$/

/** Navnet interpoleres i SQL, så bare [a-z0-9_] slippes gjennom. */
function sjekkNavn(navn) {
  if (typeof navn !== 'string' || !GYLDIG_NAVN.test(navn)) {
    throw new Error('Ugyldig Vault-navn: bare a-z, 0-9 og _ er tillatt')
  }
}

/** Kjører én spørring og returnerer radene. Leser aldri svarteksten inn i en feilmelding. */
async function kjorSql(fetchFn, token, ref, navn, sql) {
  const url = `${SUPABASE_API}/v1/projects/${encodeURIComponent(ref)}/database/query`
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ query: sql }),
  })
  if (!res.ok) throw new Error(`Supabase svarte ${res.status} for Vault ${ref}/${navn}`)

  // Ugyldig JSON: SyntaxError kan sitere svarteksten, så den kastes ikke videre.
  let rader
  try {
    rader = await res.json()
  } catch {
    throw new Error(`Supabase-svaret var ikke gyldig JSON for Vault ${ref}/${navn}`)
  }
  if (!Array.isArray(rader)) throw new Error(`Supabase-svaret var ikke en radliste for Vault ${ref}/${navn}`)
  return rader
}

/**
 * Sammenligner Vault-verdien med `verdi` uten å sende verdien: bare sha256-hashen går over nett.
 * @returns {Promise<'lik'|'ulik'|'mangler'>}
 */
export async function vaultLik(fetchFn, token, ref, navn, verdi) {
  sjekkNavn(navn)
  if (typeof verdi !== 'string') throw new Error(`Verdien for Vault ${ref}/${navn} må være tekst`)
  const hash = createHash('sha256').update(verdi).digest('hex')
  const sql =
    `select encode(extensions.digest(decrypted_secret, 'sha256'), 'hex') = '${hash}' as lik ` +
    `from vault.decrypted_secrets where name = '${navn}'`
  const rader = await kjorSql(fetchFn, token, ref, navn, sql)
  if (rader.length === 0) return 'mangler'
  // NULL (tom Vault-verdi) regnes som ulik.
  return rader[0]?.lik === true ? 'lik' : 'ulik'
}

/**
 * Bygger skrive-SQL med verdien i en dollar-quote. Eksportert for test av tag-sperren.
 * Kaster hvis verdien er tom eller inneholder taggen (da kunne den bryte ut av strengen).
 */
export function byggSkriveSql(navn, verdi, finnes, tag) {
  sjekkNavn(navn)
  if (typeof verdi !== 'string' || verdi === '') throw new Error(`Tom verdi avvist for Vault ${navn}`)
  if (verdi.includes(tag)) throw new Error(`Verdien for Vault ${navn} inneholder dollar-quote-taggen, avvist`)
  const sitert = `${tag}${verdi}${tag}`
  return finnes
    ? `select vault.update_secret(id, ${sitert}) from vault.secrets where name = '${navn}'`
    : `select vault.create_secret(${sitert}, '${navn}')`
}

/**
 * Skriver `verdi` til Vault-secreten `navn`: create_secret hvis den mangler, ellers update_secret.
 * Ny tilfeldig dollar-quote-tag ($vs<12 hex>$) per kall.
 * @returns {Promise<void>}
 */
export async function vaultSkriv(fetchFn, token, ref, navn, verdi) {
  sjekkNavn(navn)
  const tag = `$vs${randomBytes(6).toString('hex')}$`
  // Valider verdien før noe kall går ut.
  byggSkriveSql(navn, verdi, false, tag)
  const finnes = (await kjorSql(fetchFn, token, ref, navn, `select id from vault.secrets where name = '${navn}'`)).length > 0
  await kjorSql(fetchFn, token, ref, navn, byggSkriveSql(navn, verdi, finnes, tag))
}
