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

# yaml/ini installeres av skriptet (låst versjon og integritet) første gang og gjenbrukes i resten av testene.
export LOCKFIL_DEPS="$TMP/verktoy"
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

R=$(repo pnpm-git pnpm-git)
kjor "pnpm: git-resolution (inline og blokk) stopper PR-en" 1 "$R"
har "https://github.com/eksempel/fra-git.git"
har "https://git.example.com/blokk-git.git"
mangler "zod@4.1.12"

R=$(repo pnpm-ugyldig pnpm-ugyldig)
kjor "pnpm: ugyldig YAML (uavsluttet flow-mapping) gir rødt (fail closed)" 1 "$R"
har "kunne ikke leses"

# pnpm-lockfil laget i testen: én pakke med gitt innhold (linjene etter pakkenøkkelen).
pnpm_med() { # repo-navn linjer...
  local r="$TMP/repo-$1"; shift
  mkdir -p "$r"; git -C "$r" init -q
  { printf "lockfileVersion: '9.0'\n\npackages:\n\n  pk@1.0.0:\n"; printf '%s\n' "$@"; } > "$r/pnpm-lock.yaml"
  git -C "$r" add -A; echo "$r"
}
kjor "pnpm: ukjent nøkkel i resolution gir rødt" 1 "$(pnpm_med uk1 '    resolution: {integrity: sha512-A, registry: https://evil.example.com/}')"
kjor "pnpm: pakke uten resolution gir rødt" 1 "$(pnpm_med uk2 '    version: 1.0.0')"
kjor "pnpm: resolution med dypere innrykk enn forventet gir rødt" 1 "$(pnpm_med uk3 '      resolution: {tarball: https://evil.example.com/x.tgz}')"
kjor "pnpm: YAML-alias i resolution gir rødt" 1 "$(pnpm_med uk4 '    resolution: *a')"
kjor "pnpm: merge-nøkkel i pakken gir rødt" 1 "$(pnpm_med uk5 '    <<: *a' '    resolution: {integrity: sha512-A}')"
kjor "pnpm: to resolution-nøkler gir rødt" 1 "$(pnpm_med uk6 '    resolution: {integrity: sha512-A}' "    'resolution': {tarball: https://evil.example.com/x.tgz}")"
kjor "pnpm: quoted tarball med komma kan ikke lure parseren (en naiv split ville sett sheetjs sist)" 1 "$(pnpm_med uk7 "    resolution: {tarball: 'https://evil.example.com/y.tgz, tarball: https://cdn.sheetjs.com/x.tgz'}")"
har "https://evil.example.com/y.tgz, tarball: https://cdn.sheetjs.com/x.tgz"
kjor "pnpm: directory-resolution med URL gir rødt" 1 "$(pnpm_med uk8 '    resolution: {directory: https://evil.example.com/x, type: directory}')"
kjor "pnpm: tab i innrykk gir rødt" 1 "$(pnpm_med uk9 "$(printf '\t  resolution: {integrity: sha512-A}')")"
kjor "pnpm: flerlinjet flow-mapping leses som YAML og fremmed tarball fanges" 1 "$(pnpm_med uk10 '    resolution: {integrity: sha512-A,' '      tarball: https://evil.example.com/z.tgz}')"
har "https://evil.example.com/z.tgz"
# Enslig CR er et linjeskift i YAML: «ren» linje + CR + skjult pakke må ikke kunne gli forbi.
R="$TMP/repo-cr"; mkdir -p "$R"; git -C "$R" init -q
printf "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\rpackages:\r  pk@1.0.0:\r    resolution: {tarball: https://evil.example.com/cr.tgz}\n" > "$R/pnpm-lock.yaml"; git -C "$R" add -A
kjor "pnpm: enslig CR (skjult packages-seksjon) gir rødt" 1 "$R"
har "enslig CR"
kjor "pnpm: anker i lockfilen gir rødt" 1 "$(pnpm_med uk11 '    resolution: &r {integrity: sha512-A}')"
kjor "pnpm: tag i lockfilen gir rødt" 1 "$(pnpm_med uk12 '    resolution: !ukjent {integrity: sha512-A}')"

echo "== Registerinnstillinger (.npmrc, .pnpmrc, package.json, pnpm-workspace.yaml)"
# reg navn fil innhold: repo med ren lockfil og én konfigurasjonsfil.
reg() {
  local r; r=$(repo "reg-$1" ren); mkdir -p "$r/$(dirname "$2")"
  printf '%s\n' "$3" > "$r/$2"; git -C "$r" add -A; echo "$r"
}
kjor ".npmrc med allow-remote=all og npm-registeret er OK" 0 "$(reg ok1 .npmrc "$(printf 'allow-remote=all\nregistry=https://registry.npmjs.org\nengine-strict=true')")"
kjor ".npmrc med replace-registry-host=never er OK" 0 "$(reg ok2 .npmrc 'replace-registry-host=never')"
kjor ".npmrc med fremmed registry gir rødt" 1 "$(reg npm1 .npmrc 'registry=https://evil.example.com/')"
har ".npmrc"; har "https://evil.example.com/"
kjor ".npmrc med fremmed @scope:registry gir rødt" 1 "$(reg npm2 apps/web/.npmrc '@firma:registry = "https://evil.example.com/npm/"')"
har "@firma:registry"
kjor ".npmrc med replace-registry-host til fremmed vert gir rødt" 1 "$(reg npm3 .npmrc 'replace-registry-host=evil.example.com')"
kjor ".npmrc med registry fra miljøvariabel gir rødt" 1 "$(reg npm4 .npmrc 'registry=${NPM_REGISTRY}')"
kjor ".npmrc med \"registry\" i anførselstegn gir rødt" 1 "$(reg npm6 .npmrc '"registry"=https://evil.example.com/')"
kjor ".npmrc med registry i en ini-seksjon gir rødt" 1 "$(reg npm7 .npmrc "$(printf '[seksjon]\nregistry=https://evil.example.com/')")"
kjor ".npmrc med ukjent registerinnstilling gir rødt" 1 "$(reg npm8 .npmrc 'registry-mirror=https://evil.example.com/')"
kjor ".npmrc med enslig CR gir rødt" 1 "$(reg npm9 .npmrc "$(printf 'engine-strict=true\rregistry=https://evil.example.com/')")"
kjor ".npmrc med auth-token-linje for npm-registeret er OK" 0 "$(reg npm10 .npmrc '//registry.npmjs.org/:_authToken=${NPM_TOKEN}')"
kjor ".npmrc med \${…} i nøkkelen (regi\${X}stry) gir rødt" 1 "$(reg npm11 .npmrc 'regi${X}stry=https://evil.example.com/')"
har 'regi${X}stry'
kjor ".npmrc med \${…} som scope-nøkkel (@s:\${R}) gir rødt" 1 "$(reg npm12 .npmrc '@s:${R}=https://evil.example.com/')"
kjor ".pnpmrc med \${…} i nøkkelen gir rødt" 1 "$(reg npm13 .pnpmrc '${NOKKEL}=https://registry.npmjs.org/')"
kjor ".npmrc med registry skjult bak skilletegn (re.gis-try) gir rødt" 1 "$(reg npm14 .npmrc 're.gis-try=https://evil.example.com/')"
kjor ".pnpmrc med fremmed registry gir rødt" 1 "$(reg npm5 .pnpmrc 'registry=https://evil.example.com/')"
kjor "package.json publishConfig.registry fremmed gir rødt" 1 "$(reg pj1 package.json '{"name":"x","publishConfig":{"registry":"https://evil.example.com/"}}')"
har "publishConfig.registry"
kjor "package.json pnpm.registry fremmed gir rødt" 1 "$(reg pj2 package.json '{"name":"x","pnpm":{"registry":"https://evil.example.com/"}}')"
kjor "package.json uten registerinnstillinger er OK" 0 "$(reg pj3 package.json '{"name":"x","pnpm":{"overrides":{"a":"1.0.0"}}}')"
kjor "package.json som ikke kan leses gir rødt" 1 "$(reg pj4 package.json '{ "name": ')"
kjor "pnpm-workspace.yaml med fremmed registry gir rødt" 1 "$(reg pw1 pnpm-workspace.yaml "$(printf "packages:\n  - apps/*\nregistry: https://evil.example.com/")")"
kjor "pnpm-workspace.yaml med fremmed scoped register (registries) gir rødt" 1 "$(reg pw2 pnpm-workspace.yaml "$(printf "registries:\n  '@firma': https://evil.example.com/")")"
kjor "pnpm-workspace.yaml med alias gir rødt" 1 "$(reg pw4 pnpm-workspace.yaml "$(printf "x: &a https://evil.example.com/\nregistry: *a")")"
kjor "pnpm-workspace.yaml med merge-nøkkel gir rødt" 1 "$(reg pw5 pnpm-workspace.yaml "$(printf "<<: {registry: https://evil.example.com/}\npackages:\n  - apps/*")")"
kjor "pnpm-workspace.yaml med escapet nøkkel i anførselstegn fanges" 1 "$(reg pw6 pnpm-workspace.yaml "$(printf '"regi\\u0073try": https://evil.example.com/')")"
kjor "pnpm-workspace.yaml med kompleks nøkkel (?) gir rødt" 1 "$(reg pw7 pnpm-workspace.yaml "$(printf "? registry\n: https://evil.example.com/")")"
kjor "pnpm-workspace.yaml med ukjent registerinnstilling gir rødt" 1 "$(reg pw8 pnpm-workspace.yaml 'registryMirror: https://evil.example.com/')"
kjor "pnpm-workspace.yaml med enslig CR gir rødt" 1 "$(reg pw9 pnpm-workspace.yaml "$(printf 'packages:\r  - apps/*\rregistry: https://evil.example.com/')")"
kjor "pnpm-workspace.yaml uten registerinnstillinger er OK" 0 "$(reg pw3 pnpm-workspace.yaml "$(printf "packages:\n  - apps/*\nonlyBuiltDependencies:\n  - esbuild")")"

echo "== Verktøyinstallasjon"
# Feil integritet for yaml: npm ci skal avvise tarballen, og steget skal bli rødt (aldri kjøre uten verifiserte parsere).
sed 's/"integrity": "sha512-3NxN[^"]*"/"integrity": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=="/' "$TMP/sjekk.sh" > "$TMP/sjekk-feil.sh"
grep -q 'sha512-AAAAAAAA' "$TMP/sjekk-feil.sh" || feil "klarte ikke å lage testskript med feil integritet"
R=$(repo integritet ren)
rc=0; ( cd "$R" && LOCKFIL_DEPS="$TMP/verktoy-feil" bash "$TMP/sjekk-feil.sh" ) > "$UT" 2>&1 || rc=$?
[ "$rc" != 0 ] || { cat "$UT" >&2; feil "feil integritet ga ikke rødt"; }
har "Kunne ikke installere yaml/ini"
echo "  ok ($rc): feil integritet på parseren stopper steget"; ok=$((ok+1))

echo "Alle $ok tester grønne."
