# export_typo3_events

Exportiert die kommenden Veranstaltungen aus TYPO3 (Datenbank `t3sbc`, Extension `cc_events`) als `typo3_events.json` und lädt die Datei per GitHub-API nach `main:/typo3_events.json` in dieses Repository.

## Dateien

| Datei | Zweck |
|---|---|
| `export.sql` | MariaDB-Abfrage, die das komplette JSON (`{"events": [...]}`) direkt in SQL erzeugt |
| `run.sh` | Führt `export.sql` aus, formatiert das Ergebnis und schreibt `typo3_events.json` |
| `upload.sh` | Lädt `typo3_events.json` über die GitHub Contents API hoch (legt die Datei an oder aktualisiert sie) |
| `github.env.example` | Vorlage für `github.env` mit dem GitHub-Token |
| `typo3_events.json` | Zuletzt erzeugter Export |

## Voraussetzungen

- `mariadb`-Client mit Zugang zur Datenbank `t3sbc`, MariaDB ab 10.5
- `python3` (zum Prüfen und Formatieren des JSON)
- `curl`

## Einrichtung

**1. Datenbankzugang** in `~/.my.cnf` des Benutzers, der die Skripte ausführt:

```ini
[client]
user=...
password=...
host=localhost

# optional, für ./run.sh --profile _remote
[client_remote]
user=...
password=...
host=db.example.org
```

Danach `chmod 600 ~/.my.cnf`.

**2. GitHub-Token:**

```bash
cp github.env.example github.env
chmod 600 github.env
# in github.env den echten Token eintragen: GH_TOKEN="ghp_..."
```

Als Token einen *fine-grained* Token verwenden, der nur **Contents: Read and write** auf `rajcooool/meinPlaner` darf.

> `github.env` steht in `.gitignore` und darf nie eingecheckt werden.
> Ist dieser Ordner ein Git-Checkout, `github.env` vor einem `git pull` sichern, falls Git sie entfernen will.

## Verwendung

```bash
./run.sh                              # Export nach ./typo3_events.json
./run.sh --profile _remote            # Zugangsdaten aus [client_remote]
./run.sh --output /pfad/datei.json    # anderer Ausgabepfad
./upload.sh                           # typo3_events.json nach GitHub hochladen
```

`upload.sh` liest `github.env` aus dem eigenen Ordner. Ein anderer Ort geht so:

```bash
ENV_FILE=/pfad/zu/github.env ./upload.sh
```

### Automatisch per cron

```cron
# täglich 05:10 exportieren und hochladen
10 5 * * * { /home/admin/export_typo3_events/run.sh && /home/admin/export_typo3_events/upload.sh; } >> /home/admin/export_typo3_events/cron.log 2>&1
```

`upload.sh` prüft vor dem Hochladen, ob die Datei gültiges JSON ist.

## Welche Veranstaltungen exportiert werden

- Seiten/Ordner (`pid`) **4, 17 und 250**
- nicht gelöscht und nicht versteckt
- Ende heute oder später, bzw. ohne Enddatum: Beginn heute oder später
- sortiert nach Beginn
- `pid 250` ist die Musikschule: Bild- und Event-Links zeigen auf `musikschule-chemnitz.de`, alle anderen auf `stadtbibliothek-chemnitz.de`

## JSON-Format

```json
{
  "events": [
    {
      "title": "Spooky Crafting Session in deiner Bibliothek",
      "description": "<div class=\"cc_content\"><p>…</p></div>",
      "organizer": "",
      "location": "",
      "room": "",
      "images": [
        { "url": "https://www.stadtbibliothek-chemnitz.de/fileadmin/…/bild.png", "copyright": "" }
      ],
      "dates": [
        { "date_from": "2026-10-13", "date_to": "", "time_from": "15:00", "time_to": "18:00" }
      ],
      "ticket_url": "",
      "ticket_phone": "",
      "event_url": "https://www.stadtbibliothek-chemnitz.de/aktuelles/eventdetails/…"
    }
  ]
}
```

| Feld | Herkunft |
|---|---|
| `title` | `headline` |
| `description` | `text` (HTML, Zeilenumbrüche durch Leerzeichen ersetzt) |
| `organizer` | Titel des Veranstalter-Datensatzes |
| `location` | Titel des Location-Datensatzes, sonst Teil vor dem ersten Komma in `event_location` |
| `room` | Teil nach dem ersten Komma in `event_location` |
| `images` | Medien (`media`) des Events, in der Sortierung aus TYPO3; `copyright` aus dem Copyright-Feld der Datei-Referenz |
| `dates` | `datefrom`/`dateto` als `JJJJ-MM-TT`, `timefrom`/`timeto` als `HH:MM`; leer, wenn nicht gesetzt |
| `ticket_url` | Formular-Link (`form`), sonst `mailto:` mit der Anmelde-Mail, sonst leer |
| `ticket_phone` | Telefon des Veranstalters |
| `event_url` | Detailseite aus dem `slug` |

## Hinweise

- MariaDB begrenzt das Ergebnis von `JSON_ARRAYAGG` über `group_concat_max_len` (Standard 1 MB). Wird der Export größer, ist das JSON abgeschnitten und `upload.sh` bricht ab. Dann in `export.sql` am Anfang `SET SESSION group_concat_max_len = 16777216;` ergänzen.
- Das Ergebnis wird nach `typo3_events.json` im **Hauptverzeichnis** des Repositorys hochgeladen, nicht in diesen Ordner.
