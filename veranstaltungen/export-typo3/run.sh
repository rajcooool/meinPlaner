#!/usr/bin/env bash
# ============================================================
# run.sh  –  TYPO3-Events exportieren und an den Worker senden
# Verwendung: ./run.sh [--profile _remote] [--output datei.json] [--no-upload]
# Einstellungen: config.env neben dem Skript (Vorlage: config.env.example),
#                anderer Ort per CONFIG_FILE=/pfad/config.env ./run.sh
# ============================================================
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
SQL_FILE="$DIR/export.sql"
OUTPUT="$DIR/typo3_events.json"
CONFIG_FILE="${CONFIG_FILE:-$DIR/config.env}"
PROFILE=""
UPLOAD=1

while [[ $# -gt 0 ]]; do
    case "$1" in
        --profile|-p) PROFILE="$2"; shift 2 ;;
        --output|-o)  OUTPUT="$2";  shift 2 ;;
        --no-upload)  UPLOAD=0;     shift ;;
        *) echo "Unbekanntes Argument: $1" >&2; exit 1 ;;
    esac
done

echo "=== TYPO3-Export $(date '+%Y-%m-%d %H:%M:%S') ==="

if [[ ! -f "$SQL_FILE" ]]; then
    echo "FEHLER: export.sql nicht gefunden: $SQL_FILE" >&2
    exit 1
fi

if [[ "$UPLOAD" == 1 ]]; then
    if [[ ! -f "$CONFIG_FILE" ]]; then
        echo "FEHLER: $CONFIG_FILE nicht gefunden (Vorlage: $DIR/config.env.example)." >&2
        exit 1
    fi
    # shellcheck source=/dev/null
    source "$CONFIG_FILE"
    if [[ -z "${UPLOAD_URL:-}" || -z "${UPLOAD_TOKEN:-}" ]]; then
        echo "FEHLER: UPLOAD_URL und UPLOAD_TOKEN müssen in $CONFIG_FILE gesetzt sein." >&2
        exit 1
    fi
fi

TMP_FILE="$(mktemp)"
RESPONSE_FILE="$(mktemp)"
trap 'rm -f "$TMP_FILE" "$RESPONSE_FILE"' EXIT

# --- Export in eine Zwischendatei -----------------------------
MARIADB_ARGS=()
# Das Suffix MUSS das allererste Argument sein
[[ -n "$PROFILE" ]] && MARIADB_ARGS+=("--defaults-group-suffix=$PROFILE")
MARIADB_ARGS+=("--batch" "--raw" "--skip-column-names")

mariadb "${MARIADB_ARGS[@]}" t3sbc < "$SQL_FILE" | python3 -m json.tool > "$TMP_FILE"

EVENT_COUNT=$(python3 - "$TMP_FILE" <<'EOF'
import json, sys
events = json.load(open(sys.argv[1], encoding="utf-8")).get("events")
if not isinstance(events, list):
    sys.exit("FEHLER: JSON enthält kein Array 'events'")
print(len(events))
EOF
)

if [[ "$EVENT_COUNT" -eq 0 ]]; then
    echo "FEHLER: Export enthält keine Events – nichts geändert." >&2
    exit 1
fi

# Erst jetzt die bisherige Datei ersetzen
mv "$TMP_FILE" "$OUTPUT"
echo "Export: $OUTPUT ($EVENT_COUNT Events)"

# --- Upload zum Worker ----------------------------------------
if [[ "$UPLOAD" == 0 ]]; then
    echo "Upload übersprungen (--no-upload)."
    exit 0
fi

# Der Worker ordnet neue Events per KI in Kategorien ein -> großzügiges Timeout
HTTP_CODE=$(curl -sS --max-time 300 -X PUT \
    -w "%{http_code}" \
    -o "$RESPONSE_FILE" \
    -H "Authorization: Bearer $UPLOAD_TOKEN" \
    -H "Content-Type: application/json; charset=utf-8" \
    --data-binary "@$OUTPUT" \
    "${UPLOAD_URL%/}/upload/typo3")

if [[ "$HTTP_CODE" != "200" ]]; then
    echo "FEHLER: Upload lieferte HTTP $HTTP_CODE:" >&2
    cat "$RESPONSE_FILE" >&2
    echo >&2
    exit 1
fi

echo "Upload ok: $(cat "$RESPONSE_FILE")"
