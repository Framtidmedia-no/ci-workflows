#!/usr/bin/env bash
# Henter workflow-filene en PR har lagt til eller endret (FRA-2580), uten å sjekke ut PR-kode på runneren.
# Listen kommer fra PR-API-et (diff mot base), innholdet fra head-commiten via contents-API-et (head-repoet, også for fork).
# Filene skrives under $UT med samme sti som i repoet, og stiene listes i $UT/.liste. Innholdet er bare data.
# Env: GH_TOKEN, REPO (eier/repo), PR_NUMMER, HEAD_REPO (eier/repo), HEAD_SHA, UT (mappe).
set -euo pipefail
: "${GH_TOKEN:?}" "${REPO:?}" "${PR_NUMMER:?}" "${HEAD_REPO:?}" "${HEAD_SHA:?}" "${UT:?}"
mkdir -p "$UT"
# Midlertidige API-feil skal ikke gjøre en påkrevd sjekk rød: tre forsøk.
gh_retry() { local i; for i in 1 2 3; do gh "$@" && return 0; sleep $((i * 2)); done; return 1; }
: > "$UT/.liste"
# Bare filer direkte i .github/workflows med trygt navn; alt annet (undermapper, «..», rare tegn) ignoreres.
gh_retry api --paginate "repos/$REPO/pulls/$PR_NUMMER/files?per_page=100" \
  --jq '.[] | select(.status != "removed") | .filename | select(test("^\\.github/workflows/[A-Za-z0-9._-]+\\.ya?ml$"))' > "$UT/.kandidater"
antall=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in *..*) continue ;; esac
  mkdir -p "$UT/$(dirname "$f")"
  gh_retry api -H "Accept: application/vnd.github.raw" "repos/$HEAD_REPO/contents/$f?ref=$HEAD_SHA" > "$UT/$f"
  printf '%s\n' "$f" >> "$UT/.liste"
  antall=$((antall + 1))
done < "$UT/.kandidater"
echo "runner-vakt: $antall endrede workflow-filer hentet fra $HEAD_REPO@${HEAD_SHA:0:7}"
