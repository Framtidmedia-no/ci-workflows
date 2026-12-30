#!/usr/bin/env node
// Runner-vakt (FRA-2580): feiler når en endret workflow-fil har en jobb med bar hostet `runs-on`.
//
// Bruk: node hostet.mjs <workflow-fil>[:<linjer>]...   (stier relative til arbeidsmappen; «:3,7» = bare disse linjene er endret)
// Filene er bare data: de leses som tekst og kjøres aldri. Ingen YAML-bibliotek, bare en linjeskanner som
// holder seg til `jobs:`-seksjonen og jobbenes egen `runs-on` (ikke `inputs:` eller `with:`).
//
// FRA-3259, samme regel for hostet runner som kommer inn bakveien:
//   - `with: runs-on:` på en jobb med `uses:` (bar etikett)
//   - kall av ci-workflows sikkerhet.yml eller supabase-live-drift.yml uten `with: runs-on` (eldre pinner har
//     ubuntu-latest som standardverdi)
//   - `default:` på workflow_call-inputen `runs-on`
//
// Feil (exit 1) når verdien er en ren hostet etikett (ubuntu-*, windows-*, macos-*, også i liste) eller et
// uttrykk som inneholder en slik etikett uten å bruke velg-runner-valget, og linja mangler `# hostet: <grunn>`.
// Gyldig: needs.*.outputs.etiketter, vars.CI_RUNS_ON, inputs.runs-on, eller `# hostet: <grunn>` på samme linje
// eller linja rett over. Jobber med `uses:` har ingen `runs-on` og hoppes over.
import { readFileSync } from 'node:fs';

const HOSTET = /^(?:ubuntu|windows|macos)-[A-Za-z0-9._-]+$/i;
const HOSTET_I_TEKST = /(?:^|[^A-Za-z0-9._-])((?:ubuntu|windows|macos)-[A-Za-z0-9._-]+)/gi;
const GYLDIG_UTTRYKK = [/needs\.[A-Za-z0-9_-]+\.outputs\.etiketter/, /vars\.CI_RUNS_ON/, /inputs\.runs-on/];
const HOSTET_KOMMENTAR = /#\s*hostet:\s*\S/i;
const KREVER_RUNS_ON = /^Framtidmedia-no\/ci-workflows\/\.github\/workflows\/(?:sikkerhet|supabase-live-drift)\.ya?ml@/;

function innrykk(linje) {
  return linje.length - linje.trimStart().length;
}

function erTom(linje) {
  const t = linje.trim();
  return t === '' || t.startsWith('#');
}

// Fjerner ` # kommentar` på slutten av en verdi, men ikke # inni anførselstegn.
function utenKommentar(tekst) {
  let sitat = '';
  for (let i = 0; i < tekst.length; i++) {
    const c = tekst[i];
    if (sitat) {
      if (c === sitat) sitat = '';
    } else if (c === '"' || c === "'") {
      sitat = c;
    } else if (c === '#' && (i === 0 || /\s/.test(tekst[i - 1]))) {
      return tekst.slice(0, i).trim();
    }
  }
  return tekst.trim();
}

function hostetEtiketter(verdi) {
  const treff = [];
  for (const m of verdi.matchAll(HOSTET_I_TEKST)) treff.push(m[1]);
  return treff;
}

// Er verdien en hostet etikett uten velg-runner-valget?
function bryter(tekstVerdi) {
  // En pen etikett i liste- eller sitatform: strip [ ] , og anførselstegn før sammenligning.
  const etiketter = hostetEtiketter(tekstVerdi);
  const renEtikett = tekstVerdi
    .replace(/^['"]|['"]$/g, '').replace(/^\[|\]$/g, '').split(',')
    .map((s) => s.trim().replace(/^-\s*/, '').replace(/^['"]+|['"]+$/g, ''))
    .filter(Boolean);
  const erRen = renEtikett.length > 0 && renEtikett.some((e) => HOSTET.test(e));
  const erUttrykk = tekstVerdi.includes('${{');
  const brukerValg = GYLDIG_UTTRYKK.some((re) => re.test(tekstVerdi));
  if (erUttrykk && brukerValg) return false;
  return erRen || (erUttrykk && etiketter.length > 0);
}

// `# hostet: <grunn>` på samme linje (etter nøkkelen) eller linja rett over.
function harGrunn(linjer, i, nokkel) {
  const linje = linjer[i];
  if (HOSTET_KOMMENTAR.test(linje.slice(linje.indexOf(nokkel)))) return true;
  return i > 0 && /^\s*#/.test(linjer[i - 1]) && HOSTET_KOMMENTAR.test(linjer[i - 1]);
}

// Verdien etter «nøkkel:» på linje i, også i blokkform. `slutt` er siste linje som hører til.
function lesVerdi(linjer, i, raa) {
  const verdi = utenKommentar(raa);
  if (verdi !== '' && !/^[>|][+-]?$/.test(verdi)) return { verdi, slutt: i };
  const ind = innrykk(linjer[i]);
  const deler = [];
  let slutt = i;
  for (let j = i + 1; j < linjer.length; j++) {
    if (erTom(linjer[j])) continue;
    if (innrykk(linjer[j]) <= ind) break;
    deler.push(utenKommentar(linjer[j]));
    slutt = j;
  }
  return { verdi: deler.join(' '), slutt };
}

// Returnerer [{ linje, verdi }] for jobber som bryter regelen.
// `tillatt` (Set av linjenumre, 1-basert) begrenser til runs-on-linjer som PR-en har lagt til eller endret (i blokkform
// teller en endret listelinje). null = hele fila.
export function sjekkTekst(tekst, tillatt = null) {
  const linjer = tekst.split(/\r?\n/);
  const funn = [];
  const berort = (fra, til) => {
    if (!tillatt) return true;
    for (let n = fra + 1; n <= til + 1; n++) if (tillatt.has(n)) return true;
    return false;
  };
  const meld = (i, slutt, nokkel, verdi) => {
    if (berort(i, slutt) && !harGrunn(linjer, i, nokkel)) funn.push({ linje: i + 1, verdi });
  };
  let seksjon = null; // toppnøkkelen vi står i (jobs, on)
  let jobbInnrykk = null; // innrykket til jobbnøklene under jobs:
  let barnInnrykk = null; // innrykket til nøklene inni en jobb (der runs-on står)
  let forventBarn = false;
  let kall = null; // { linje, uses, harRunsOn } for jobben vi står i
  let iWith = false;
  let inputInnrykk = null; // innrykket til inputen `runs-on` under on:
  const lukkJobb = () => {
    if (kall && KREVER_RUNS_ON.test(kall.uses) && !kall.harRunsOn) {
      meld(kall.linje, kall.linje, 'uses', `uses uten with.runs-on: ${kall.uses.split('@')[0].split('/').pop()}`);
    }
    kall = null;
    iWith = false;
  };
  for (let i = 0; i < linjer.length; i++) {
    const linje = linjer[i];
    if (erTom(linje)) continue;
    const ind = innrykk(linje);
    if (ind === 0) {
      lukkJobb();
      seksjon = linje.match(/^['"]?(jobs|on)['"]?:\s*(?:#.*)?$/)?.[1] ?? null;
      jobbInnrykk = null; barnInnrykk = null; forventBarn = false; inputInnrykk = null;
      continue;
    }
    if (seksjon === 'on') {
      if (inputInnrykk !== null && ind <= inputInnrykk) inputInnrykk = null;
      if (/^\s*runs-on:\s*(?:#.*)?$/.test(linje)) { inputInnrykk = ind; continue; }
      const d = inputInnrykk !== null && linje.match(/^\s*default:\s*(.*)$/);
      if (d) {
        const { verdi, slutt } = lesVerdi(linjer, i, d[1]);
        if (bryter(verdi)) meld(i, slutt, 'default', verdi);
      }
      continue;
    }
    if (seksjon !== 'jobs') continue;
    if (jobbInnrykk === null) { jobbInnrykk = ind; }
    if (ind === jobbInnrykk) { lukkJobb(); barnInnrykk = null; forventBarn = true; continue; }
    if (forventBarn && ind > jobbInnrykk) { barnInnrykk = ind; forventBarn = false; }
    if (ind > barnInnrykk && iWith) {
      const w = linje.match(/^\s*runs-on:\s*(.*)$/);
      if (!w) continue;
      if (kall) kall.harRunsOn = true;
      const { verdi, slutt } = lesVerdi(linjer, i, w[1]);
      if (bryter(verdi)) meld(i, slutt, 'runs-on', verdi);
      continue;
    }
    if (ind !== barnInnrykk) continue;
    iWith = /^\s*with:\s*(?:#.*)?$/.test(linje);
    const u = linje.match(/^\s*uses:\s*(.*)$/);
    if (u) {
      kall = { linje: i, uses: utenKommentar(u[1]).replace(/^['"]|['"]$/g, ''), harRunsOn: false };
      continue;
    }
    const m = linje.match(/^\s*runs-on:\s*(.*)$/);
    if (!m) continue;
    const { verdi, slutt } = lesVerdi(linjer, i, m[1]);
    if (bryter(verdi)) meld(i, slutt, 'runs-on', verdi);
  }
  lukkJobb();
  return funn.sort((a, b) => a.linje - b.linje);
}

const MELDING =
  'Bar hostet runs-on («%V») koster GitHub-minutter. Bruk velg-runner-mønsteret (egne runnere, fork-vakt og fallback): ' +
  'legg til jobben `runner: { uses: Framtidmedia-no/ci-workflows/.github/workflows/velg-runner.yml@<sha>, ' +
  'permissions: { actions: read, contents: read } }`, sett `needs: runner` og `if: ${{ !cancelled() }}` på jobben, og bruk ' +
  "`runs-on: ${{ (github.event.pull_request.number && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || " +
  "fromJSON(needs.runner.outputs.etiketter || '\"ubuntu-latest\"') }}`. Oppskrift: ci-workflows README, «Egne jobber som bruker velg-runner direkte». " +
  'Skal jobben med vilje være hostet, skriv `# hostet: <grunn>` på samme linje eller linja over.';

function hovedprogram(argv) {
  const filer = argv.slice(2);
  if (filer.length === 0) {
    console.log('runner-vakt: ingen endrede workflow-filer, ingenting å sjekke');
    return 0;
  }
  let antall = 0;
  for (const arg of filer) {
    // «sti» = hele fila, «sti:3,7» = bare disse linjene (fra hent-endrede.sh), «sti:» = ingen linjer.
    const m = arg.match(/^(.*):([0-9,]*)$/);
    const fil = m ? m[1] : arg;
    const tillatt = m ? new Set(m[2].split(',').filter(Boolean).map(Number)) : null;
    let tekst;
    try {
      tekst = readFileSync(fil, 'utf8');
    } catch (e) {
      console.log(`::warning file=${fil}::runner-vakt kunne ikke lese filen (${e.code ?? e.message}), hoppet over`);
      continue;
    }
    for (const f of sjekkTekst(tekst, tillatt)) {
      antall++;
      const melding = MELDING.replace('%V', f.verdi.replace(/[\r\n%]/g, ' ')).replace(/\n/g, ' ');
      console.log(`::error file=${fil},line=${f.linje},title=Bar hostet runs-on::${melding}`);
    }
  }
  if (antall > 0) {
    console.log(`runner-vakt: ${antall} feil i ${filer.length} endrede workflow-filer`);
    return 1;
  }
  console.log(`runner-vakt: ingen bare hostede runs-on i ${filer.length} endrede workflow-filer`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('hostet.mjs')) {
  process.exit(hovedprogram(process.argv));
}
