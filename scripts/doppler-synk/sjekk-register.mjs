// Strukturell registersjekk uten nett, for selvtesten i CI: kjører validerRegister med refs hentet
// fra registeret selv (bare refs med Supabase-form). Fanger feil paring av felt og verifisering,
// URL-er utenfor målets prosjekt, instansblanding og ugyldige id-er før de når en ekte kjøring.
// Om refs faktisk hører til instansens organisasjon sjekkes bare i ekte kjøring (synk.mjs).
//
// CLI: node scripts/doppler-synk/sjekk-register.mjs <registerfil>
// Stien må være en .json-fil i arbeidsmappa (etter at symlenker er løst opp); alt annet avvises.
import { readFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { resolve, relative, isAbsolute, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

import { validerRegister } from './register.mjs'

const GYLDIG_REF = /^[a-z]{20}$/

/** @returns {{ ok: boolean, feil: string[] }} */
export function sjekkRegister(reg) {
  const mal = Array.isArray(reg?.mal) ? reg.mal : []
  const refs = new Set(mal.map((m) => m?.mal?.ref).filter((r) => typeof r === 'string' && GYLDIG_REF.test(r)))
  return validerRegister(reg, refs)
}

const STI_FEIL = 'Registerstien må være en .json-fil i arbeidsmappa'

/** Absolutt sti til registeret hvis det er en eksisterende .json-fil inne i `rot`, ellers null. */
export function trygRegisterSti(sti, rot = process.cwd()) {
  if (typeof sti !== 'string' || !sti.endsWith('.json')) return null
  let ekteRot
  let ekteSti
  try {
    ekteRot = realpathSync(rot)
    ekteSti = realpathSync(resolve(rot, sti))
  } catch {
    return null
  }
  const rel = relative(ekteRot, ekteSti)
  if (rel === '' || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return null
  if (!ekteSti.endsWith('.json')) return null
  return ekteSti
}

async function cli(argv) {
  const [sti] = argv
  if (!sti) {
    console.error('Bruk: sjekk-register.mjs <registerfil>')
    return 1
  }
  const trygg = trygRegisterSti(sti)
  if (trygg === null) {
    console.error(STI_FEIL)
    return 1
  }
  let reg
  try {
    reg = JSON.parse(await readFile(trygg, 'utf8'))
  } catch {
    console.error(`Kunne ikke lese registeret ${sti}`)
    return 1
  }
  const r = sjekkRegister(reg)
  if (!r.ok) {
    console.error(`Registeret ${sti} er ugyldig:`)
    for (const f of r.feil) console.error(`- ${f}`)
    return 1
  }
  console.log(`Registeret ${sti} er gyldig (${reg.mal.length} mål)`)
  return 0
}

function erHovedmodul() {
  if (!process.argv[1]) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    return false
  }
}

if (erHovedmodul()) process.exitCode = await cli(process.argv.slice(2))
