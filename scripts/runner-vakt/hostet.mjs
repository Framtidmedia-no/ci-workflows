#!/usr/bin/env node
// Runner-vakt (FRA-2580): feiler når en endret workflow-fil har en jobb med bar hostet `runs-on`.
//
// Bruk: node hostet.mjs <workflow-fil>[:<linjer>]...   (stier relative til arbeidsmappen; «:3,7» = bare disse linjene er endret)
// Filene er bare data: de leses som tekst og kjøres aldri. Ingen YAML-bibliotek, bare en linjeskanner som
// holder seg til `jobs:`-seksjonen og jobbenes egen `runs-on` (ikke `inputs:` eller `with:`).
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

// Returnerer [{ linje, verdi }] for jobber som bryter regelen.
// `tillatt` (Set av linjenumre, 1-basert) begrenser til runs-on-linjer som PR-en har lagt til eller endret (i blokkform
// teller en endret listelinje). null = hele fila.
export function sjekkTekst(tekst, tillatt = null) {
  const linjer = tekst.split(/\r?\n/);
  const funn = [];
  let iJobs = false;
  let jobbInnrykk = null; // innrykket til jobbnøklene under jobs:
  let barnInnrykk = null; // innrykket til nøklene inni en jobb (der runs-on står)
  let forventBarn = false;
  for (let i = 0; i < linjer.length; i++) {
    const linje = linjer[i];
    if (erTom(linje)) continue;
    const ind = innrykk(linje);
    if (ind === 0) {
      iJobs = /^jobs:\s*(?:#.*)?$/.test(linje);
      jobbInnrykk = null; barnInnrykk = null; forventBarn = false;
      continue;
    }
    if (!iJobs) continue;
    if (jobbInnrykk === null) { jobbInnrykk = ind; }
    if (ind === jobbInnrykk) { barnInnrykk = null; forventBarn = true; continue; }
    if (forventBarn && ind > jobbInnrykk) { barnInnrykk = ind; forventBarn = false; }
    if (ind !== barnInnrykk) continue;
    const m = linje.match(/^\s*runs-on:\s*(.*)$/);
    if (!m) continue;
    const verdi = utenKommentar(m[1]);
    let tekstVerdi = verdi;
    let slutt = i; // siste linje som hører til verdien (blokkform går over flere)
    if (verdi === '') {
      // Blokkform: les listen eller mappingen under.
      const deler = [];
      for (let j = i + 1; j < linjer.length; j++) {
        if (erTom(linjer[j])) continue;
        if (innrykk(linjer[j]) <= ind) break;
        deler.push(utenKommentar(linjer[j]));
        slutt = j;
      }
      tekstVerdi = deler.join(' ');
    }
    // En pen etikett i liste- eller sitatform: strip [ ] , og anførselstegn før sammenligning.
    const etiketter = hostetEtiketter(tekstVerdi);
    const renEtikett = tekstVerdi
      .replace(/^\[|\]$/g, '').split(',')
      .map((s) => s.trim().replace(/^-\s*/, '').replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    const erRen = renEtikett.length > 0 && renEtikett.some((e) => HOSTET.test(e));
    const erUttrykk = tekstVerdi.includes('${{');
    const brukerValg = GYLDIG_UTTRYKK.some((re) => re.test(tekstVerdi));
    if (!(erRen || (erUttrykk && etiketter.length > 0)) || (erUttrykk && brukerValg)) continue;
    if (tillatt) {
      let berort = false;
      for (let n = i + 1; n <= slutt + 1; n++) if (tillatt.has(n)) berort = true;
      if (!berort) continue;
    }
    const kommentar = (s) => HOSTET_KOMMENTAR.test(s);
    const sammeLinje = kommentar(linje.slice(linje.indexOf('runs-on')));
    const linjeOver = i > 0 && /^\s*#/.test(linjer[i - 1]) && kommentar(linjer[i - 1]);
    if (sammeLinje || linjeOver) continue;
    funn.push({ linje: i + 1, verdi: tekstVerdi });
  }
  return funn;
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
