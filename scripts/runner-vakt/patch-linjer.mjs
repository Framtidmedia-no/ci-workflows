#!/usr/bin/env node
// Leser en unified-diff-patch (feltet `patch` fra pulls/<n>/files) på stdin og skriver linjenumrene i den nye filen
// som er lagt til (+-linjer), kommaseparert. Rene ref-oppdateringer av et eksisterende workflow-kall teller ikke.
import { readFileSync } from 'node:fs';

const WORKFLOW_KALL = /^(\s+uses:\s*)(['"]?)([\w.-]+\/[\w.-]+\/\.github\/workflows\/[\w.-]+\.ya?ml)@([a-f0-9]{40})\2(?:\s+#.*)?\s*$/i;

function bareRefEndret(gammel, ny) {
  const fra = gammel.match(WORKFLOW_KALL);
  const til = ny.match(WORKFLOW_KALL);
  return fra && til && fra[1] === til[1] && fra[3] === til[3] && fra[4] !== til[4] && !/#\s*hostet:\s*\S/i.test(gammel);
}

function innrykk(linje) {
  return linje.length - linje.trimStart().length;
}

// Bruk hele head-fila for å finne jobben, også når diffen har flere hunks i samme jobb.
function jobbGrenser(linjer, kall) {
  const kallInnrykk = innrykk(linjer[kall - 1]);
  const erGrense = (linje) => /^\s*[^\s#]/.test(linje) && innrykk(linje) < kallInnrykk;
  let start = kall - 1;
  while (start > 0 && !erGrense(linjer[start - 1])) start--;
  let neste = kall + 1;
  while (neste <= linjer.length && !erGrense(linjer[neste - 1])) neste++;
  return { start, neste };
}

export function leggTilteLinjer(patch, tekst) {
  const lagtTil = [];
  const slettet = [];
  let ny = 0;
  const linjer = patch.split('\n');
  for (const linje of linjer) {
    const h = linje.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    // I en hunk uten nye linjer peker start på linja før den slettede blokka.
    if (h) { ny = Number(h[1]) + (h[2] === '0' ? 1 : 0); continue; }
    if (ny === 0) continue;
    if (linje.startsWith('+')) {
      lagtTil.push({ nummer: ny++, tekst: linje.slice(1) });
    } else if (linje.startsWith('-')) {
      slettet.push({ nummer: ny, tekst: linje.slice(1) });
    } else if (linje.startsWith(' ')) ny++;
  }

  const head = tekst.split(/\r?\n/);
  if (head.at(-1) === '') head.pop();
  return lagtTil.filter((linje) => {
    const gammel = slettet.find((rad) => rad.nummer === linje.nummer && bareRefEndret(rad.tekst, linje.tekst));
    if (!gammel || head[linje.nummer - 1] !== linje.tekst) return true;
    const { start, neste } = jobbGrenser(head, linje.nummer);
    if (start === 0) return true;
    const annenLagtTil = lagtTil.some((rad) => rad !== linje && rad.nummer >= start && rad.nummer < neste);
    const annenSletting = slettet.some((rad) => rad !== gammel && rad.nummer > start && rad.nummer < neste);
    // En sletting på neste jobbnøkkel hører til denne jobben hvis den begynner inni den.
    const slettingVedSlutt = slettet.find((rad) => rad.nummer === neste && rad.tekst.trim());
    return annenLagtTil || annenSletting ||
      (slettingVedSlutt && innrykk(slettingVedSlutt.tekst) > innrykk(head[start - 1]));
  }).map((linje) => linje.nummer);
}

if (process.argv[1]?.endsWith('patch-linjer.mjs')) {
  process.stdout.write(leggTilteLinjer(readFileSync(0, 'utf8'), readFileSync(process.argv[2], 'utf8')).join(',') + '\n');
}
