#!/usr/bin/env bash
# Selvtest for Aikido Safe Chain i lint-gate.yml og sentry-agent.yml.
#
#   bash tests/safe-chain.test.sh            statisk sjekk + isolert installasjon og blokkering (Linux)
#   bash tests/safe-chain.test.sh statisk    bare den statiske sjekken (går overalt, også lokalt på Mac)
#   bash tests/safe-chain.test.sh steg       kjører Safe Chain-steget fra lint-gate.yml mot ekte $GITHUB_PATH
#   bash tests/safe-chain.test.sh blokkerer  i et senere steg: npm/pnpm er shimsene, og safe-chain-test stoppes
#
# safe-chain-test er Aikidos offisielle testpakke. Den ligger på malware-lista og skal alltid stoppes.
set -uo pipefail
RAD="$(cd "$(dirname "$0")/.." && pwd)"
LG="$RAD/.github/workflows/lint-gate.yml"
SA="$RAD/.github/workflows/sentry-agent.yml"
MODUS="${1:-alle}"

ok=0; feil() { echo "FEILET: $*" >&2; exit 1; }
bra() { echo "  ok: $*"; ok=$((ok+1)); }

# Henter n-te safe-chain-blokk (1-basert) fra en workflow, uten innrykk.
trekk() { awk -v n="$2" '/# >>> safe-chain/{i++; if(i==n){f=1;next}} /# <<< safe-chain/{f=0} f' "$1" | sed 's/^          //'; }
verdi() { grep -E "^[[:space:]]+$2:" "$1" | head -1 | sed -E "s/^[[:space:]]+$2:[[:space:]]*'?([^' ]+)'?.*/\1/"; }
eksporter_verdier() {
  SAFECHAIN_VERSION="$(verdi "$LG" SAFECHAIN_VERSION)"; export SAFECHAIN_VERSION
  SAFECHAIN_INSTALLER_SHA256="$(verdi "$LG" SAFECHAIN_INSTALLER_SHA256)"; export SAFECHAIN_INSTALLER_SHA256
}
# Linjenummer for første linje som matcher et mønster etter en gitt linje.
linje_etter() { awk -v fra="$2" -v m="$3" 'NR>fra && index($0,m){print NR; exit}' "$1"; }

statisk() {
  echo "== Statisk"
  local a b c
  a="$(trekk "$LG" 1)"; b="$(trekk "$SA" 1)"; c="$(trekk "$SA" 2)"
  [ -n "$a" ] || feil "fant ingen safe-chain-blokk i lint-gate.yml"
  [ -n "$b" ] && [ -n "$c" ] || feil "sentry-agent.yml skal ha to safe-chain-blokker (fiks og bevis)"
  [ "$a" = "$b" ] && [ "$a" = "$c" ] || feil "safe-chain-blokkene er ikke like i lint-gate.yml og sentry-agent.yml"
  bra "samme installasjonsblokk i lint-gate (1) og sentry-agent (2)"

  for v in SAFECHAIN_VERSION SAFECHAIN_INSTALLER_SHA256; do
    [ -n "$(verdi "$LG" "$v")" ] || feil "$v mangler i lint-gate.yml"
    [ "$(verdi "$LG" "$v")" = "$(verdi "$SA" "$v")" ] || feil "$v er ulik i lint-gate.yml og sentry-agent.yml"
  done
  [[ "$(verdi "$LG" SAFECHAIN_VERSION)" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || feil "SAFECHAIN_VERSION må være en eksakt versjon"
  [[ "$(verdi "$LG" SAFECHAIN_INSTALLER_SHA256)" =~ ^[0-9a-f]{64}$ ]] || feil "SAFECHAIN_INSTALLER_SHA256 må være en sha256"
  bra "låst eksakt versjon og sjekksum, like i begge filene"

  # GITHUB_PATH legges foran PATH i rekkefølge: Safe Chain må komme ETTER alle oppsett av node/pnpm og FØR install.
  local sc inst siste
  sc="$(linje_etter "$LG" 0 'name: Aikido Safe Chain')"
  inst="$(linje_etter "$LG" 0 'name: Installer avhengigheter')"
  siste="$(grep -nE 'uses: (actions/setup-node|pnpm/action-setup)@' "$LG" | tail -1 | cut -d: -f1)"
  [ -n "$sc" ] && [ -n "$inst" ] && [ -n "$siste" ] || feil "fant ikke stegene i lint-gate.yml"
  [ "$siste" -lt "$sc" ] && [ "$sc" -lt "$inst" ] || feil "lint-gate.yml: Safe Chain må ligge etter setup-node/pnpm og før install"
  grep -q 'if: inputs.safe-chain$' "$LG" || feil "lint-gate.yml: Safe Chain-steget skal styres av inputs.safe-chain"
  bra "lint-gate.yml: rekkefølge setup-node/pnpm -> Safe Chain -> install, styrt av input"

  local fiks fsc finst bevis bsc bbevis
  fiks="$(linje_etter "$SA" 0 '  fiks:')"
  fsc="$(linje_etter "$SA" "$fiks" 'name: Aikido Safe Chain')"
  finst="$(linje_etter "$SA" "$fiks" 'name: Installer avhengigheter')"
  [ -n "$fsc" ] && [ -n "$finst" ] && [ "$fsc" -lt "$finst" ] || feil "sentry-agent.yml fiks: Safe Chain må ligge før install"
  bevis="$(linje_etter "$SA" 0 '  bevis:')"
  bsc="$(linje_etter "$SA" "$bevis" 'name: Aikido Safe Chain')"
  bbevis="$(linje_etter "$SA" "$bevis" 'name: Testbevis')"
  [ -n "$bsc" ] && [ -n "$bbevis" ] && [ "$bsc" -lt "$bbevis" ] || feil "sentry-agent.yml bevis: Safe Chain må ligge før testbeviset"
  bra "sentry-agent.yml: Safe Chain før install (fiks) og før testbeviset (bevis)"

  for f in "$LG" "$SA"; do
    awk '/^      safe-chain:/{f=1} f&&/default:/{print; exit}' "$f" | grep -q 'default: true' || feil "$(basename "$f"): input safe-chain skal ha default true"
  done
  bra "input safe-chain finnes med default true i begge"
  ! grep -qiE 'SAFE_CHAIN_(SKIP|MINIMUM_PACKAGE_AGE_HOURS=0)|prompt' <(trekk "$LG" 1) || feil "blokken skal ikke slå av sjekker eller slå på prompt"
  bra "ingen prompt-modus eller avslåtte sjekker i blokken"
}

# Kjører blokken fra lint-gate.yml i nåværende miljø (ekte GITHUB_PATH i CI).
kjor_steg() {
  eksporter_verdier
  [ -n "${GITHUB_PATH:-}" ] && [ -n "${RUNNER_TEMP:-}" ] || feil "steg-modus krever GITHUB_PATH og RUNNER_TEMP"
  bash <(trekk "$LG" 1)
}

blokkerer() {
  echo "== Blokkering (i et senere steg, PATH fra GITHUB_PATH)"
  local shims="$RUNNER_TEMP/safe-chain/shims" prosj ut rc
  [ "$(command -v npm)" = "$shims/npm" ] || feil "npm peker på $(command -v npm), ikke Safe Chain-shimen"
  bra "npm er Safe Chain-shimen ($shims/npm)"
  prosj="$(mktemp -d)"; ( cd "$prosj" && npm init -y >/dev/null )
  ut="$(cd "$prosj" && npm install safe-chain-test 2>&1)"; rc=$?
  echo "$ut" | tail -15
  [ "$rc" != 0 ] || feil "npm install safe-chain-test gikk gjennom"
  echo "$ut" | grep -qiE 'malware|malicious' || feil "npm feilet, men ikke på grunn av malware"
  [ ! -d "$prosj/node_modules/safe-chain-test" ] || feil "safe-chain-test ble installert"
  bra "npm install safe-chain-test blokkeres (exit $rc)"
}

isolert() {
  echo "== Isolert installasjon og blokkering"
  [ "$(uname -s)" = Linux ] || { echo "  (hopper over: bare Linux)"; return; }
  eksporter_verdier
  local TMP; TMP="$(mktemp -d)"
  export RUNNER_TEMP="$TMP/runner"; mkdir -p "$RUNNER_TEMP"
  export GITHUB_PATH="$TMP/github_path"; : > "$GITHUB_PATH"
  local blk="$TMP/blokk.sh"; trekk "$LG" 1 > "$blk"

  bash "$blk" || feil "installasjonen feilet med riktig sjekksum"
  bra "låst versjon med riktig sjekksum installeres og legger shims i GITHUB_PATH"
  local inst="$RUNNER_TEMP/safe-chain/bin/safe-chain"
  [ -x "$inst" ] || feil "fant ikke safe-chain-binæren"

  rm -rf "$RUNNER_TEMP/safe-chain"; : > "$GITHUB_PATH"
  if SAFECHAIN_INSTALLER_SHA256=0000000000000000000000000000000000000000000000000000000000000000 bash "$blk" >/dev/null 2>&1; then
    feil "feil sjekksum ble godtatt"
  fi
  [ ! -s "$GITHUB_PATH" ] || feil "feil sjekksum la likevel noe i GITHUB_PATH"
  bra "feil sjekksum stopper (aldri fail-open)"

  if SAFECHAIN_VERSION=0.0.0-finnes-ikke bash "$blk" >/dev/null 2>&1; then feil "nedlastingsfeil ga grønt"; fi
  bra "nedlastingsfeil gir rødt, ikke ubeskyttet install"

  bash "$blk" >/dev/null || feil "reinstallasjon feilet"
  local shims="$RUNNER_TEMP/safe-chain/shims"
  export PATH="$shims:$RUNNER_TEMP/safe-chain/bin:$PATH"

  # pnpm via corepack, med shimsene foran (samme rekkefølge som i workflowene).
  local cp="$TMP/corepack"; mkdir -p "$cp"
  corepack enable --install-directory "$cp" pnpm >/dev/null 2>&1 || feil "corepack enable feilet"
  export PATH="$shims:$RUNNER_TEMP/safe-chain/bin:$cp:$PATH"
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  [ "$(command -v pnpm)" = "$shims/pnpm" ] || feil "pnpm peker ikke på shimen"

  local p ut rc
  p="$TMP/npm"; mkdir -p "$p"; ( cd "$p" && npm init -y >/dev/null )
  ut="$(cd "$p" && npm install safe-chain-test 2>&1)"; rc=$?
  [ "$rc" != 0 ] && echo "$ut" | grep -qiE 'malware|malicious' || { echo "$ut" | tail -15; feil "npm: safe-chain-test ble ikke blokkert"; }
  bra "npm install safe-chain-test blokkeres"

  p="$TMP/pnpm"; mkdir -p "$p"; ( cd "$p" && npm init -y >/dev/null )
  ut="$(cd "$p" && pnpm add safe-chain-test 2>&1)"; rc=$?
  [ "$rc" != 0 ] && echo "$ut" | grep -qiE 'malware|malicious' || { echo "$ut" | tail -15; feil "pnpm: safe-chain-test ble ikke blokkert"; }
  bra "pnpm add safe-chain-test blokkeres"

  p="$TMP/ren"; mkdir -p "$p"; ( cd "$p" && npm init -y >/dev/null )
  ut="$(cd "$p" && npm install is-number@7.0.0 2>&1)" || { echo "$ut" | tail -15; feil "en vanlig, gammel pakke ble stoppet"; }
  [ -f "$p/node_modules/is-number/package.json" ] || feil "is-number ble ikke installert"
  bra "vanlig pakke (is-number@7.0.0) installeres som før"

  # sentry-agent: Claude kjører tester bak egress-sperre med shimsene i PATH. «npm run» skal ikke trenge nettet.
  if command -v unshare >/dev/null && sudo -n true 2>/dev/null; then
    p="$TMP/kjor"; mkdir -p "$p"
    printf '{"name":"k","version":"1.0.0","scripts":{"hei":"echo hei-fra-script"}}\n' > "$p/package.json"
    ut="$(cd "$p" && sudo -n unshare -n -- sudo -n -u "$(id -un)" env "PATH=$PATH" "HOME=$HOME" npm run hei 2>&1)" \
      || { echo "$ut" | tail -15; feil "npm run feilet uten nettverk"; }
    echo "$ut" | grep -q hei-fra-script || feil "npm run ga ikke scriptets utdata uten nettverk"
    bra "npm run virker uten nettverk gjennom shimen (egress-sperren i sentry-agent)"
  else
    echo "  (hopper over nettverksløs test: mangler unshare/sudo)"
  fi
  rm -rf "$TMP"
}

case "$MODUS" in
  statisk) statisk ;;
  steg) kjor_steg; exit $? ;;
  blokkerer) blokkerer ;;
  alle) statisk; isolert ;;
  *) feil "ukjent modus $MODUS" ;;
esac
echo "Alle $ok sjekker ok."
