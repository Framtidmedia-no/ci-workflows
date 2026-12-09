#!/usr/bin/env bash
# Kilden for opprydding (FRA-2339). Kjøres av action.yml via $GITHUB_ACTION_PATH, og er innlinet i
# .github/workflows/supabase-test.yml (tests/supabase-porter.test.sh sjekker at de er identiske).
set -uo pipefail
[ -n "${SB_PROJECT_ID:-}" ] || { echo "Ingen Supabase startet, ingenting å rydde"; exit 0; }
# Sikkerhetsnett: bare ressurser merket med DENNE jobbens prosjekt-id(er). Aldri docker prune på delt daemon.
rydd_stack() {
  # Felles opprydding for én stack (FRA-2463), identisk i start.sh og stopp.sh: CLI-stopp, deretter alt med label
  # com.supabase.cli.project=<id> (containere, nettverk, volumer). Aldri docker prune på den delte daemonen.
  local id="$1" merke ids nett vol
  supabase stop --no-backup --project-id "$id" || true
  merke="com.supabase.cli.project=$id"
  ids="$(docker ps -aq --filter "label=$merke" || true)"
  [ -z "$ids" ] || printf "%s\n" "$ids" | xargs docker rm -f -v || true
  nett="$(docker network ls -q --filter "label=$merke" || true)"
  [ -z "$nett" ] || printf "%s\n" "$nett" | xargs docker network rm || true
  vol="$(docker volume ls -q --filter "label=$merke" || true)"
  [ -z "$vol" ] || printf "%s\n" "$vol" | xargs docker volume rm -f || true
}
rydd_stack "$SB_PROJECT_ID"
# CLI-en kutter project_id til 40 tegn i label og navn (FRA-2463). En eldre start-action laget lengre id-er, så rydd også
# label-verdien kuttet til 40 tegn. For id-er på høyst 40 tegn er dette en no-op.
kort="${SB_PROJECT_ID:0:40}"
[ "$kort" = "$SB_PROJECT_ID" ] || rydd_stack "$kort"
# Alle andre stacker med jobbens prefiks (<repo>-<run_id>-<attempt>-) er rester av mislykkede forsøk i samme jobb.
prefiks="${SB_PROJECT_PREFIKS:-}"
if [ -n "$prefiks" ]; then
  etikett='{{.Label "com.supabase.cli.project"}}'
  rester="$( { docker ps -a --format "$etikett"; docker network ls --format "$etikett"; docker volume ls --format "$etikett"; } 2>/dev/null | sort -u || true)"
  while IFS= read -r annen; do
    case "$annen" in "$prefiks"?*) [ "$annen" = "$SB_PROJECT_ID" ] || rydd_stack "$annen" ;; esac
  done <<< "$rester"
fi
# Gjenopprett config.toml (arbeidskopien er ellers bare overskrevet i denne jobben).
if [ -n "${SB_CONFIG_ORIG:-}" ] && [ -f "$SB_CONFIG_ORIG" ]; then cp "$SB_CONFIG_ORIG" "$SB_CONFIG"; rm -f "$SB_CONFIG_ORIG"; fi
echo "Ryddet prosjekt $SB_PROJECT_ID"
