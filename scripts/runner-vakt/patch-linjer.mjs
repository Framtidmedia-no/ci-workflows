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

export function leggTilteLinjer(patch) {
  const ut = [];
  let ny = 0;
  const linjer = patch.split('\n');
  for (const [i, linje] of linjer.entries()) {
    const h = linje.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) { ny = Number(h[1]); continue; }
    if (ny === 0) continue;
    if (linje.startsWith('+')) {
      const forrige = linjer[i - 1] ?? '';
      // Behold linja i sjekken hvis diffen også kan ha flyttet kallet eller endret runner-oppsettet.
      const enkeltBytte = forrige.startsWith('-') && !/^[+-]/.test(linjer[i - 2] ?? '') && !/^[+-]/.test(linjer[i + 1] ?? '');
      if (!enkeltBytte || !bareRefEndret(forrige.slice(1), linje.slice(1))) ut.push(ny);
      ny++;
    } else if (linje.startsWith('-') || linje.startsWith('\\')) continue;
    else ny++;
  }
  return ut;
}

if (process.argv[1]?.endsWith('patch-linjer.mjs')) {
  process.stdout.write(leggTilteLinjer(readFileSync(0, 'utf8')).join(',') + '\n');
}
