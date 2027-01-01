#!/usr/bin/env node
// Leser en unified diff fra pulls/<n>/files og skriver de tilføyde linjenumrene, kommaseparert.
// Linjene utelates bare når hele diffen erstatter SHA-er i ellers identiske workflow-kall.
import { readFileSync } from 'node:fs';

const WORKFLOW_KALL = /^(\s+uses:\s*(['"]?)[\w.-]+\/[\w.-]+\/\.github\/workflows\/[\w.-]+\.ya?ml@)([a-f0-9]{40})(\2(?:\s+#.*)?\s*)$/i;

function bareShaEndret(fra, til) {
  const gammel = fra.tekst.match(WORKFLOW_KALL);
  const ny = til.tekst.match(WORKFLOW_KALL);
  return fra.nummer === til.nummer && gammel && ny &&
    gammel[1] === ny[1] && gammel[3] !== ny[3] && gammel[4] === ny[4];
}

export function leggTilteLinjer(patch) {
  const lagtTil = [];
  const slettet = [];
  let gammel = 0;
  let ny = 0;
  let iHunk = false;
  let harLinjesluttmerknad = false;
  for (const linje of patch.split('\n')) {
    const h = linje.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (h) {
      gammel = Number(h[1]);
      ny = Number(h[2]);
      iHunk = true;
      continue;
    }
    if (!iHunk) continue;
    if (linje.startsWith('+')) {
      lagtTil.push({ nummer: ny++, tekst: linje.slice(1) });
    } else if (linje.startsWith('-')) {
      slettet.push({ nummer: gammel++, tekst: linje.slice(1) });
    } else if (linje.startsWith(' ')) {
      gammel++;
      ny++;
    } else if (linje.startsWith('\\')) {
      harLinjesluttmerknad = true;
    }
  }

  const reneShaBytter = !harLinjesluttmerknad && slettet.length === lagtTil.length &&
    slettet.every((linje, i) => bareShaEndret(linje, lagtTil[i]));
  return reneShaBytter ? [] : lagtTil.map((linje) => linje.nummer);
}

if (process.argv[1]?.endsWith('patch-linjer.mjs')) {
  process.stdout.write(leggTilteLinjer(readFileSync(0, 'utf8')).join(',') + '\n');
}
