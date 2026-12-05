#!/usr/bin/env bash
# Selvtest for steget «Lockfiler henter bare fra npm-registeret» i .github/workflows/sikkerhet.yml.
# Trekker skriptet ut av workflowen (mellom «>>> lockfil-register» og «<<< lockfil-register») og kjører det mot
# git-repoer bygd av fixturene i tests/fixtures/lockfil-register/ (lagret som *.fixture.json/yaml).
#   bash tests/lockfil-register.test.sh
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
WF="$RAD/.github/workflows/sikkerhet.yml"
FIX="$RAD/tests/fixtures/lockfil-register"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

awk '$0 ~ ">>> lockfil-register"{f=1;next} $0 ~ "<<< lockfil-register"{f=0} f' "$WF" | sed 's/^          //' > "$TMP/sjekk.sh"
[ -s "$TMP/sjekk.sh" ] || { echo "FEILET: fant ikke lockfil-register-skriptet i workflowen"; exit 1; }

ok=0; feil() { echo "FEILET: $*" >&2; exit 1; }
UT="$TMP/ut.txt"
# kjor navn forventet-exit repo-mappe [env...]: kjører sjekken i repoet og lagrer utskriften i $UT.
kjor() {
  local navn="$1" forventet="$2" repo="$3"; shift 3
  local rc; ( cd "$repo" && env "$@" bash "$TMP/sjekk.sh" ) > "$UT" 2>&1; rc=$?
  if [ "$rc" != "$forventet" ]; then tail -20 "$UT" >&2; feil "$navn: exit $rc, forventet $forventet"; fi
  echo "  ok ($rc): $navn"; ok=$((ok+1))
}
har() { grep -qF -- "$1" "$UT" || { cat "$UT" >&2; feil "utskriften mangler: $1"; }; }
mangler() { ! grep -qF -- "$1" "$UT" || { cat "$UT" >&2; feil "utskriften skulle ikke inneholde: $1"; }; }

# repo navn fixture-mappe... : nytt git-repo med fixturenes filer (relativ sti beholdes), alt lagt til i indeksen.
repo() {
  local r="$TMP/repo-$1"; shift
  mkdir -p "$r"; git -C "$r" init -q
  for m in "$@"; do cp -R "$FIX/$m/." "$r/"; done
  # Fixturene heter *.fixture.* i ci-workflows, ellers ville repoets egen krav-sikkerhet sjekket (og stoppet på) dem.
  [ -f "$r/package-lock.fixture.json" ] && mv "$r/package-lock.fixture.json" "$r/package-lock.json"
  [ -f "$r/pnpm-lock.fixture.yaml" ] && mv "$r/pnpm-lock.fixture.yaml" "$r/pnpm-lock.yaml"
  git -C "$r" add -A >/dev/null 2>&1
  echo "$r"
}

echo "== npm (package-lock.json)"
R=$(repo ren ren)
kjor "ren lockfil (registry, workspace-link, file:, ingen resolved)" 0 "$R"
har "1 lockfil(er) sjekket"

R=$(repo fremmed fremmed)
kjor "fremmed URL stopper PR-en" 1 "$R"
har "node_modules/ondsinnet"
har "https://evil.example.com/ondsinnet-1.0.0.tgz"
har "node_modules/fra-git"
har "node_modules/klartekst"
har "http://registry.npmjs.org/klartekst/-/klartekst-1.0.0.tgz"
har "package-lock.json"
mangler "node_modules/zod"
har "henter pakker fra andre steder enn npm-registeret"

R=$(repo hvitelistet hvitelistet)
kjor "cdn.sheetjs.com er hvitelistet som standard, men intern vert er ikke" 1 "$R"
mangler "node_modules/xlsx"
har "node_modules/intern"
mkdir -p "$R/.github"
printf '# Interne pakker\nhttps://npm.intern.example.no/\n\n' > "$R/.github/lockfile-allowed-hosts.txt"
git -C "$R" add -A
kjor "repoets egen hviteliste (.github/lockfile-allowed-hosts.txt) slipper gjennom intern vert" 0 "$R"
har "https://npm.intern.example.no/"

printf 'https://npm.intern.example.no\n' > "$R/.github/lockfile-allowed-hosts.txt"
kjor "hvitelistelinje uten / etter verten avvises (ellers ville npm.intern.example.no.evil.com slippe gjennom)" 1 "$R"
har "lockfile-allowed-hosts.txt"
printf 'http://npm.intern.example.no/\n' > "$R/.github/lockfile-allowed-hosts.txt"
kjor "hvitelistelinje med http:// avvises" 1 "$R"
printf '*\n' > "$R/.github/lockfile-allowed-hosts.txt"
kjor "jokertegn i hvitelisten avvises" 1 "$R"

R=$(repo lurt lurt-prefiks)
kjor "lurte prefikser (registry.npmjs.org.evil…, @evil, link som streng) stopper PR-en" 1 "$R"
har "node_modules/lur1"; har "node_modules/lur2"; har "node_modules/lur3"; har "node_modules/lur5"
mangler "node_modules/lur4"

R=$(repo v1 v1-fremmed)
kjor "lockfileVersion 1: nestede dependencies sjekkes også" 1 "$R"
har "nostet"
har "https://evil.example.com/nostet-1.0.0.tgz"

R=$(repo undermappe ren)
mkdir -p "$R/apps/web" "$R/node_modules/x"
cp "$FIX/fremmed/package-lock.fixture.json" "$R/apps/web/package-lock.json"
cp "$FIX/fremmed/package-lock.fixture.json" "$R/node_modules/x/package-lock.json"
git -C "$R" add -f -A
kjor "lockfil i undermappe sjekkes, node_modules hoppes over" 1 "$R"
har "apps/web/package-lock.json"
mangler "node_modules/x/package-lock.json"

R=$(repo ugyldig ren)
echo '{ "packages": ' > "$R/package-lock.json"; git -C "$R" add -A
kjor "ugyldig JSON gir rødt (en ødelagt lockfil skal ikke se ut som en ren)" 1 "$R"
har "kunne ikke leses"

R="$TMP/repo-tom"; mkdir -p "$R"; git -C "$R" init -q; echo x > "$R/a.md"; git -C "$R" add -A
kjor "ingen lockfiler: grønt" 0 "$R"

echo "== pnpm (pnpm-lock.yaml)"
R=$(repo pnpm-ren pnpm-ren)
kjor "pnpm: registry, cdn.sheetjs.com og file: er OK" 0 "$R"
R=$(repo pnpm-fremmed pnpm-fremmed)
kjor "pnpm: fremmed tarball (inline og flerlinje) stopper PR-en" 1 "$R"
har "https://evil.example.com/ondsinnet-1.0.0.tgz"
har "https://annen.example.com/flerlinje-1.0.0.tgz"
har "pnpm-lock.yaml"

echo "Alle $ok tester grønne."
