#!/usr/bin/env node
// Leser en unified-diff-patch (feltet `patch` fra pulls/<n>/files) på stdin og skriver linjenumrene i den nye filen
// som er lagt til (+-linjer), kommaseparert. Ingen + -linjer gir tom utskrift. Kontekst- og slettede linjer teller ikke.
import { readFileSync } from 'node:fs';

export function leggTilteLinjer(patch) {
  const ut = [];
  let ny = 0;
  for (const linje of patch.split('\n')) {
    const h = linje.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { ny = Number(h[1]); continue; }
    if (ny === 0) continue;
    if (linje.startsWith('+')) { ut.push(ny); ny++; }
    else if (linje.startsWith('-') || linje.startsWith('\\')) continue;
    else ny++;
  }
  return ut;
}

if (process.argv[1]?.endsWith('patch-linjer.mjs')) {
  process.stdout.write(leggTilteLinjer(readFileSync(0, 'utf8')).join(',') + '\n');
}
