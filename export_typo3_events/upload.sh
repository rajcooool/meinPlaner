#!/usr/bin/env bash
# ============================================================
# upload.sh – Sichere Version für große typo3_events.json
# Lädt typo3_events.json per GitHub Contents API nach GitHub
# ============================================================

set -euo pipefail


# Absoluten Script-Pfad ermitteln, cron-tauglich
DIR="$(cd "$(dirname "$0")" && pwd)"
LOCAL_FILE="$DIR/typo3_events.json"

# --- GITHUB KONFIGURATION ---

ENV_FILE="${ENV_FILE:-$DIR/github.env}"

if [[ ! -f "$ENV_FILE" ]]; then
    echo "FEHLER: $ENV_FILE nicht gefunden (Vorlage: $DIR/github.env.example)."
    exit 1
fi

source "$ENV_FILE"

if [[ -z "${GH_TOKEN:-}" ]]; then
    echo "FEHLER: GH_TOKEN ist nicht gesetzt."
    exit 1
fi


GH_USER="rajcooool"
GH_REPO="meinPlaner"
GH_BRANCH="main"
GH_FILE="typo3_events.json"
# ----------------------------

echo "=== GitHub Upload ==="
echo "USER=$(whoami)"
echo "PWD=$(pwd)"
echo "SCRIPT_DIR=$DIR"
echo "PATH=$PATH"
echo "DATE=$(date)"
echo "Lese lokale Datei: $LOCAL_FILE"

if [[ ! -f "$LOCAL_FILE" ]]; then
    echo "FEHLER: Datei nicht gefunden: $LOCAL_FILE" >&2
    exit 1
fi

# Prüfen, ob Datei gültiges JSON ist
echo "Prüfe lokale JSON-Datei..."
python3 -m json.tool "$LOCAL_FILE" > /dev/null

# Datei-Info von GitHub holen
echo "Hole aktuelle Datei-Info (SHA) von GitHub..."

API_URL="https://api.github.com/repos/$GH_USER/$GH_REPO/contents/$GH_FILE?ref=$GH_BRANCH"
echo "API_URL=$API_URL"

SHA_RESPONSE_FILE="$(mktemp)"
PAYLOAD_FILE="$(mktemp)"
RESPONSE_FILE="$(mktemp)"

cleanup() {
    rm -f "$SHA_RESPONSE_FILE" "$PAYLOAD_FILE" "$RESPONSE_FILE"
}
trap cleanup EXIT

HTTP_CODE=$(curl -sS -L \
    -w "%{http_code}" \
    -o "$SHA_RESPONSE_FILE" \
    -H "Authorization: Bearer $GH_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    "$API_URL")

echo "GitHub SHA-HTTP-Code: $HTTP_CODE"

SHA=""

if [[ "$HTTP_CODE" == "200" ]]; then
    SHA=$(python3 -c "import sys,json; print(json.load(open(sys.argv[1])).get('sha',''))" "$SHA_RESPONSE_FILE")

    if [[ -n "$SHA" ]]; then
        echo "Datei existiert bereits (SHA: $SHA). Aktualisiere..."
        MSG="Update typo3_events.json via API"
    else
        echo "WARNUNG: GitHub-Antwort 200, aber keine SHA gefunden." >&2
        echo "Antwort:" >&2
        cat "$SHA_RESPONSE_FILE" >&2
        exit 1
    fi

elif [[ "$HTTP_CODE" == "404" ]]; then
    echo "Datei existiert noch nicht im Repository. Erstelle neu..."
    MSG="Create typo3_events.json via API"

else
    echo "FEHLER: GitHub API lieferte HTTP $HTTP_CODE beim Lesen der Datei-Info." >&2
    echo "Antwort:" >&2
    cat "$SHA_RESPONSE_FILE" >&2
    exit 1
fi

echo "Bereite Payload vor..."

python3 - "$LOCAL_FILE" "$MSG" "$SHA" "$GH_BRANCH" > "$PAYLOAD_FILE" << 'EOF'
import sys
import json
import base64

local_file_path = sys.argv[1]
commit_msg = sys.argv[2]
sha_id = sys.argv[3]
branch = sys.argv[4]

with open(local_file_path, 'rb') as f:
    encoded_content = base64.b64encode(f.read()).decode('utf-8')

payload = {
    "message": commit_msg,
    "content": encoded_content,
    "branch": branch
}

if sha_id:
    payload["sha"] = sha_id

print(json.dumps(payload))
EOF

echo "Sende Daten an GitHub..."

UPLOAD_URL="https://api.github.com/repos/$GH_USER/$GH_REPO/contents/$GH_FILE"

UPLOAD_HTTP_CODE=$(curl -sS -L -X PUT \
    -w "%{http_code}" \
    -o "$RESPONSE_FILE" \
    -H "Authorization: Bearer $GH_TOKEN" \
    -H "Accept: application/vnd.github+json" \
    -H "Content-Type: application/json" \
    -d "@$PAYLOAD_FILE" \
    "$UPLOAD_URL")

echo "GitHub Upload-HTTP-Code: $UPLOAD_HTTP_CODE"

if [[ "$UPLOAD_HTTP_CODE" == "200" || "$UPLOAD_HTTP_CODE" == "201" ]]; then
    echo "🎉 Erfolgreich direkt auf GitHub unter '$GH_FILE' aktualisiert!"

    echo "Commit:"
    python3 -c "import sys,json; data=json.load(open(sys.argv[1])); print(data.get('commit',{}).get('sha',''))" "$RESPONSE_FILE"

else
    echo "❌ Fehler beim GitHub-Upload. HTTP $UPLOAD_HTTP_CODE" >&2
    echo "Antwort:" >&2
    cat "$RESPONSE_FILE" >&2
    exit 1
fi
