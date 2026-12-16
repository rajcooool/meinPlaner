# veranstaltungen

Sammelt die Veranstaltungen der **VHS Chemnitz** und der **Stadtbibliothek/Musikschule (TYPO3)**, ordnet jede per KI einer Kategorie zu und stellt alle zusammen über **einen** Cloudflare-Worker bereit.

Nachfolger des bisherigen Aufbaus (`Kurse_export_filter_json.ps1`, `upload_kurse.ps1`, `export_typo3_events/`, `meinPlaner/worker.js`, `pressestelle/worker.js`). Die alten Dateien bleiben unverändert im Repository.

## Ablauf

```
VHS-Datenbank (MSSQL)                 TYPO3-Datenbank (MariaDB)
        │ Windows, täglich                     │ Linux, täglich
        ▼                                      ▼
export-vhs/export_kurse.ps1           export-typo3/run.sh
        │  PUT /upload/kurse                   │  PUT /upload/typo3
        └──────────────┬───────────────────────┘
                       ▼
            Cloudflare-Worker (worker/worker.js)
              • prüft das JSON, ordnet neue Events per Workers AI einer Kategorie zu
              • speichert alles im KV-Namespace EVENTS (nicht öffentlich)
                       │  GET /   (Lese-Token)
                       ▼
             meinPlaner, Pressestelle, …
```

Die Daten liegen nicht mehr auf GitHub, sondern nur noch im Cloudflare-KV.

## Dateien

| Datei | Zweck |
|---|---|
| `worker/worker.js` | Der Worker, zum Einfügen ins Cloudflare-Dashboard |
| `worker/worker.test.mjs` | Tests (`node --test veranstaltungen/worker/worker.test.mjs`, Node 18+) |
| `export-vhs/export_kurse.ps1` | VHS-Export und Upload (Windows, PowerShell) |
| `export-typo3/export.sql` | Abfrage für die TYPO3-Events |
| `export-typo3/run.sh` | TYPO3-Export und Upload (Linux, Bash) |
| `export-typo3/config.env.example` | Vorlage für `config.env` (Upload-Adresse und Token) |

## Worker

### Endpunkte

| Aufruf | Token | Ergebnis |
|---|---|---|
| `GET /` | Lese-Token | alle Events (`{"events": [...]}`) |
| `GET /status` | Lese-Token | je Quelle: Zeitpunkt des letzten Uploads, Anzahl, Anzahl ohne Kategorie |
| `PUT /upload/kurse` | Upload-Token | VHS-Export speichern |
| `PUT /upload/typo3` | Upload-Token | TYPO3-Export speichern |

Der Token wird als Header `Authorization: Bearer <token>` mitgeschickt.

### Ausgabeformat

Gleich wie beim bisherigen Worker, zusätzlich mit dem Feld `category`:

```json
{
  "title": "…",
  "description": "…",
  "location": { "name": "TIETZ", "type": "on site", "street": "Moritzstraße 20", "zip": "09111", "city": "Chemnitz", "room": "Kursraum 4.21" },
  "organizer": "",
  "images": [{ "url": "…", "copyright": "" }],
  "dates": [{ "date_from": "2027-06-07", "date_to": "2027-06-07", "time_from": "17:00", "time_to": "20:00" }],
  "ticket_phone": "",
  "category": "Vorträge",
  "event_url": "https://www.vhs-chemnitz.de/p/557-C-…"
}
```

Erst kommen alle VHS-Kurse, dann die TYPO3-Events, jeweils in der Reihenfolge des Exports.

### Kategorien

Beim Upload ordnet der Worker jedes Event mit Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) genau einer dieser Kategorien zu:

Ausstellungen, Bühne, Feste, Film, Gespräch, Humor, Kinder und Familie, Konzerte, Kulinarik, Kultur, Kulturhauptstadt, Literatur, Messen/Märkte, Museum, Musical/Show, Natur und Umwelt, Party, Senioren, Sport, Stadtführungen, Veranstaltung, Vorträge, Weihnachten, Wissenschaft, Workshop

- Das Modell bekommt Titel, Beschreibung (ohne HTML, gekürzt), Ort, Veranstalter und die Herkunft (VHS oder Stadtbibliothek/Musikschule).
- Je Aufruf werden bis zu 15 Events eingeordnet.
- Bereits eingeordnete Events werden gemerkt (KV-Schlüssel `categories:kurse` und `categories:typo3`). Beim täglichen Upload gehen nur neue oder geänderte Events ans Modell.
- Ist die Antwort ungültig oder fällt das Modell aus, bekommt das Event `Veranstaltung`. Dieser Notwert wird nicht gemerkt, der nächste Upload versucht es erneut. `/status` zeigt die Zahl unter `uncategorized`.
- Kategorien oder Prompt geändert? In `worker.js` `CATEGORY_VERSION` erhöhen, dann wird beim nächsten Upload alles neu eingeordnet.

Workers AI wird nach Verbrauch abgerechnet, es gibt ein kostenloses Tageskontingent. Der erste Upload ordnet alle Events ein, danach nur noch neue. Den Verbrauch zeigt das Cloudflare-Dashboard unter *AI › Workers AI*.

### Einrichtung im Cloudflare-Dashboard

1. **KV-Namespace anlegen:** *Storage & Databases › KV › Create*, z. B. `veranstaltungen`.
2. Den bestehenden **meinPlaner**-Worker öffnen (seine URL bleibt so erhalten) und unter *Settings › Bindings* hinzufügen:
   - *KV namespace*: Variablenname **`EVENTS`**, Namespace aus Schritt 1
   - *Workers AI*: Variablenname **`AI`**
3. Unter *Settings › Variables and Secrets* als Typ **Secret**:
   - `SECRET_TOKEN`: Lese-Token(s). Mehrere durch Komma getrennt, z. B. der bisherige Token von meinPlaner und der von der Pressestelle.
   - `UPLOAD_TOKEN`: neuer, langer Zufallswert nur für die Exporte, z. B. `openssl rand -hex 32`.
4. *Edit code*: den Inhalt von `worker/worker.js` komplett einfügen und **Deploy** klicken.

Fehlt `SECRET_TOKEN` oder `UPLOAD_TOKEN`, verweigert der Worker jeden Zugriff mit 500, statt offen zu sein.

## VHS-Export (Windows)

Einmalig die Einstellungen setzen (für den Benutzer, unter dem die Aufgabe läuft):

```powershell
setx MEINPLANER_DB_USER "..."
setx MEINPLANER_DB_PWD "..."
setx VERANSTALTUNGEN_UPLOAD_URL "https://<worker-name>.<konto>.workers.dev"
setx VERANSTALTUNGEN_UPLOAD_TOKEN "<UPLOAD_TOKEN>"
```

Aufruf:

```powershell
powershell.exe -ExecutionPolicy Bypass -File D:\...\veranstaltungen\export-vhs\export_kurse.ps1
# nur exportieren, nicht hochladen:
powershell.exe -ExecutionPolicy Bypass -File ...\export_kurse.ps1 -NoUpload
```

Neben dem Skript entstehen `kurse_events.json` (Kopie zur Kontrolle) und `export_kurse.log`. Liefert die Abfrage keine Kurse, bricht das Skript ab, und die Daten im Worker bleiben unverändert.

**Täglich ausführen:** in der Aufgabenplanung die bisherige Aufgabe (ca. 21:20) auf dieses Skript umstellen. Programm: `powershell.exe`, Argumente: `-ExecutionPolicy Bypass -File "D:\...\export_kurse.ps1"`.

## TYPO3-Export (Linux)

Voraussetzungen: `mariadb`-Client (MariaDB ab 10.5) mit Zugang über `~/.my.cnf`, `python3`, `curl`. Siehe auch `export_typo3_events/README.md`.

```bash
cp config.env.example config.env
chmod 600 config.env
# UPLOAD_URL und UPLOAD_TOKEN eintragen

./run.sh                    # exportieren und hochladen
./run.sh --profile _remote  # Zugangsdaten aus [client_remote] in ~/.my.cnf
./run.sh --no-upload        # nur exportieren
```

Der Export entsteht erst in einer Zwischendatei. `typo3_events.json` wird nur ersetzt, wenn gültiges JSON mit mindestens einem Event herauskommt.

**Täglich per cron:**

```cron
10 5 * * * /pfad/zu/veranstaltungen/export-typo3/run.sh >> /pfad/zu/veranstaltungen/export-typo3/run.log 2>&1
```

## Umstieg vom bisherigen Aufbau

1. Worker einrichten wie oben beschrieben. Ab dem Deploy antwortet `GET /` mit 503, bis beide Exporte einmal hochgeladen haben. Darum die Schritte 2 und 3 direkt danach ausführen.
2. VHS-Export einmal von Hand starten.
3. TYPO3-Export einmal von Hand starten.
4. Prüfen: `curl -H "Authorization: Bearer <Lese-Token>" https://<worker>/status` zeigt beide Quellen. `GET /` liefert die Events mit `category`.
5. Die Pressestelle auf die URL des meinPlaner-Workers umstellen. Ihr Token muss in `SECRET_TOKEN` stehen. Danach den Pressestelle-Worker löschen.
6. Die alten Aufgaben abschalten: `Kurse_export_filter_json.ps1` + `upload_kurse.ps1` (Windows) und `export_typo3_events/run.sh` + `upload.sh` (cron).
7. **Öffentliche Altdaten:** `kurse_events.json` und `typo3_events.json` liegen samt Historie weiter im öffentlichen Repository. Damit die Daten wirklich nicht öffentlich sind, das Repository auf *privat* stellen oder die Dateien entfernen. Aus der Git-Historie verschwinden sie nur durch privat stellen.
