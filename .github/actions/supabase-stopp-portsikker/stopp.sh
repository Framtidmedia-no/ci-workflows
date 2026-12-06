#!/usr/bin/env bash
# Kilden for opprydding (FRA-2339). Kjøres av action.yml via $GITHUB_ACTION_PATH, og er innlinet i
# .github/workflows/supabase-test.yml (tests/supabase-porter.test.sh sjekker at de er identiske).
set -uo pipefail
[ -n "${SB_PROJECT_ID:-}" ] || { echo "Ingen Supabase startet, ingenting å rydde"; exit 0; }
supabase stop --no-backup --project-id "$SB_PROJECT_ID" || true
# Sikkerhetsnett: bare ressurser merket med DENNE kjøringens prosjekt-id. Aldri docker prune på delt daemon.
merke="com.supabase.cli.project=$SB_PROJECT_ID"
ids="$(docker ps -aq --filter "label=$merke" || true)"
[ -z "$ids" ] || printf "%s\n" "$ids" | xargs docker rm -f -v || true
nett="$(docker network ls -q --filter "label=$merke" || true)"
[ -z "$nett" ] || printf "%s\n" "$nett" | xargs docker network rm || true
vol="$(docker volume ls -q --filter "label=$merke" || true)"
[ -z "$vol" ] || printf "%s\n" "$vol" | xargs docker volume rm -f || true
# Gjenopprett config.toml (arbeidskopien er ellers bare overskrevet i denne jobben).
if [ -n "${SB_CONFIG_ORIG:-}" ] && [ -f "$SB_CONFIG_ORIG" ]; then cp "$SB_CONFIG_ORIG" "$SB_CONFIG"; rm -f "$SB_CONFIG_ORIG"; fi
echo "Ryddet prosjekt $SB_PROJECT_ID"
