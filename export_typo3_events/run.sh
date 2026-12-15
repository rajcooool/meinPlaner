#!/usr/bin/env bash
# ============================================================
# run.sh  –  Events als JSON exportieren
# Verwendung: ./run.sh [--profile _remote] [--output datei.json]
# ============================================================
set -euo pipefail

DIR="$(dirname "$0")"
SQL_FILE="$DIR/export.sql"
OUTPUT="$DIR/typo3_events.json"
PROFILE=""

# Argumente parsen
while [[ $# -gt 0 ]]; do
    case "$1" in
        --profile|-p) PROFILE="$2"; shift 2 ;;
        --output|-o)  OUTPUT="$2";  shift 2 ;;
        *) echo "Unbekanntes Argument: $1" >&2; exit 1 ;;
    esac
done

if [[ ! -f "$SQL_FILE" ]]; then
    echo "FEHLER: export.sql nicht gefunden: $SQL_FILE" >&2
    exit 1
fi

echo "=== Event-Export ==="
[[ -n "$PROFILE" ]] && echo "Verbindungsprofil: [client${PROFILE}]"

# MariaDB-Kommando als Bash-Array zusammenbauen
MARIADB_ARGS=()

# CRITICAL: Das Suffix MUSS das allererste Argument sein!
[[ -n "$PROFILE" ]] && MARIADB_ARGS+=("--defaults-group-suffix=$PROFILE")

# Die restlichen Argumente hinten anfügen
MARIADB_ARGS+=("--batch" "--raw" "--skip-column-names")

# Export ausführen und JSON formatieren
# "${MARIADB_ARGS[@]}" sorgt für das korrekte Entpacken des Arrays
mariadb "${MARIADB_ARGS[@]}" t3sbc < "$SQL_FILE" \
    | python3 -m json.tool \
    > "$OUTPUT"

EVENT_COUNT=$(python3 -c "import json; print(len(json.load(open('$OUTPUT'))['events']))")
echo "Fertig: $OUTPUT ($EVENT_COUNT Events)"
