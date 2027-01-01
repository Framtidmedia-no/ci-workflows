#!/usr/bin/env bash
# Henter workflow-filene en PR har lagt til eller endret (FRA-2580), uten å sjekke ut PR-kode på runneren.
# Listen kommer fra PR-API-et (diff mot base), innholdet fra head-commiten via contents-API-et (head-repoet, også for fork).
# Filene skrives under $UT med samme sti som i repoet. $UT/.liste har én linje per fil:
#   «sti»          hele fila sjekkes (ny fil, eller PR-API-et ga ingen patch fordi diffen er stor)
#   «sti:3,7»      bare disse linjene (i head-filen) er lagt til eller endret i PR-en; «sti:» betyr ingen
# Slik blir en Renovate-pinn som bare endrer en `uses:`-linje aldri rød av en eldre `runs-on` i samme fil.
# Env: GH_TOKEN, REPO (eier/repo), PR_NUMMER, HEAD_REPO (eier/repo), HEAD_SHA, UT (mappe).
set -euo pipefail
: "${GH_TOKEN:?}" "${REPO:?}" "${PR_NUMMER:?}" "${HEAD_REPO:?}" "${HEAD_SHA:?}" "${UT:?}"
HER="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$UT"
# Midlertidige API-feil skal ikke gjøre en påkrevd sjekk rød: tre forsøk.
gh_retry() { local i; for i in 1 2 3; do gh "$@" && return 0; sleep $((i * 2)); done; return 1; }
: > "$UT/.liste"
# Bare filer direkte i .github/workflows og .github/paakrevd (kilden til påkrevde arbeidsflyter, FRA-3259) med trygt navn; alt annet (undermapper, «..», rare tegn) ignoreres.
# Én linje per fil: sti, status og patch (base64, fordi patchen har linjeskift; tom når API-et utelater den).
gh_retry api --paginate "repos/$REPO/pulls/$PR_NUMMER/files?per_page=100" \
  --jq '.[] | select(.status != "removed") | select(.filename | test("^\\.github/(workflows|paakrevd)/[A-Za-z0-9._-]+\\.ya?ml$")) | [.filename, .status, ((.patch // "") | @base64)] | @tsv' > "$UT/.kandidater"
antall=0
while IFS=$'\t' read -r f status patch64; do
  [ -n "$f" ] || continue
  case "$f" in *..*) continue ;; esac
  mkdir -p "$UT/$(dirname "$f")"
  gh_retry api -H "Accept: application/vnd.github.raw" "repos/$HEAD_REPO/contents/$f?ref=$HEAD_SHA" > "$UT/$f"
  if [ "$status" = "added" ] || [ -z "${patch64:-}" ]; then
    printf '%s\n' "$f" >> "$UT/.liste"
  else
    linjer="$(printf '%s' "$patch64" | base64 -d | node "$HER/patch-linjer.mjs" "$UT/$f")"
    printf '%s:%s\n' "$f" "$linjer" >> "$UT/.liste"
  fi
  antall=$((antall + 1))
done < "$UT/.kandidater"
echo "runner-vakt: $antall endrede workflow-filer hentet fra $HEAD_REPO@${HEAD_SHA:0:7}"
