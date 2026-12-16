# ==============================================
# export_kurse.ps1 - VHS-Kurse exportieren und an den Worker senden
#
# Verwendung:
#   powershell.exe -ExecutionPolicy Bypass -File export_kurse.ps1 [-NoUpload]
#
# Einstellungen (Umgebungsvariablen, z. B. per setx):
#   MEINPLANER_DB_USER, MEINPLANER_DB_PWD          Zugang zur VHS-Datenbank
#   VERANSTALTUNGEN_UPLOAD_URL                     z. B. https://<worker>.workers.dev
#   VERANSTALTUNGEN_UPLOAD_TOKEN                   Upload-Token des Workers
# ==============================================
param(
    [string]$OutputFile = (Join-Path $PSScriptRoot "kurse_events.json"),
    [string]$LogFile    = (Join-Path $PSScriptRoot "export_kurse.log"),
    [switch]$NoUpload
)

$ErrorActionPreference = "Stop"

# Wert aus der Prozess-Umgebung, sonst aus der per setx gespeicherten Benutzer-Umgebung
function Get-Setting($name) {
    $v = [Environment]::GetEnvironmentVariable($name, "Process")
    if (-not $v) { $v = [Environment]::GetEnvironmentVariable($name, "User") }
    return $v
}

# Datenbankwert als Text; NULL -> ""
function Get-Text($value, [string]$format = "") {
    if ($null -eq $value -or $value -is [DBNull]) { return "" }
    if ($format -and $value -is [DateTime]) { return $value.ToString($format) }
    return $value.ToString().Trim()
}

$baseTicketUrl = "https://www.vhs-chemnitz.de/p/557-C-"
$logoUrl       = "https://www.vhs-chemnitz.de/fileadmin/vhs-chemnitz/Logo/vhs_Chemnitz.png"

$query = @"
SELECT TITEL, INFO, ORT, NR_ANZEIGE,
       BEGINN_DAT, ENDE_DAT, BEGINN, ENDE
FROM KURSE
WHERE EXISTS (
  SELECT 1
  FROM KENNZ_AD a
  WHERE a.nr = KURSE.nr
    AND a.typ = N'K'
    AND a.kennz = N'5'
)
AND (
      BEGINN_DAT >= CONVERT(date, GETDATE())
   OR (ENDE_DAT   IS NOT NULL AND ENDE_DAT >= CONVERT(date, GETDATE()))
);
"@

Start-Transcript -Path $LogFile -Append | Out-Null
$conn = $null
try {
    Write-Host "===== Export gestartet: $(Get-Date) ====="

    # ------------------------------------------
    # Einstellungen pruefen
    # ------------------------------------------
    $dbUser = Get-Setting "MEINPLANER_DB_USER"
    $dbPwd  = Get-Setting "MEINPLANER_DB_PWD"
    if (-not $dbUser -or -not $dbPwd) {
        throw "Umgebungsvariablen MEINPLANER_DB_USER und MEINPLANER_DB_PWD muessen gesetzt sein (setx ...)."
    }
    if (-not $NoUpload) {
        $uploadUrl   = Get-Setting "VERANSTALTUNGEN_UPLOAD_URL"
        $uploadToken = Get-Setting "VERANSTALTUNGEN_UPLOAD_TOKEN"
        if (-not $uploadUrl -or -not $uploadToken) {
            throw "Umgebungsvariablen VERANSTALTUNGEN_UPLOAD_URL und VERANSTALTUNGEN_UPLOAD_TOKEN muessen gesetzt sein (setx ...)."
        }
    }

    # ------------------------------------------
    # Daten lesen
    # ------------------------------------------
    $conn = New-Object System.Data.Odbc.OdbcConnection("DSN=basysword;UID=$dbUser;PWD=$dbPwd")
    $conn.Open()

    $cmd = $conn.CreateCommand()
    $cmd.CommandText = "USE Chemnitz_VHS"
    [void]$cmd.ExecuteNonQuery()

    $cmd.CommandText = $query
    $adapter = New-Object System.Data.Odbc.OdbcDataAdapter($cmd)
    $table   = New-Object System.Data.DataTable
    [void]$adapter.Fill($table)

    # ------------------------------------------
    # JSON-Struktur aufbauen (Format wie bisher)
    # ------------------------------------------
    $events = New-Object System.Collections.Generic.List[object]

    foreach ($row in $table.Rows) {
        # Ort aufteilen: "Ort, Raum"
        $location = ""
        $room = ""
        $ort = Get-Text $row.ORT
        if ($ort) {
            $parts = $ort -split ",", 2
            $location = $parts[0].Trim()
            if ($parts.Count -gt 1) { $room = $parts[1].Trim() }
        }

        $ticketUrl = ""
        $nr = Get-Text $row.NR_ANZEIGE
        if ($nr) { $ticketUrl = $baseTicketUrl + $nr }

        $events.Add([ordered]@{
            title        = Get-Text $row.TITEL
            description  = Get-Text $row.INFO
            location     = $location
            room         = $room
            organizer    = ""
            images       = @(
                [ordered]@{
                    url       = $logoUrl
                    copyright = ""
                }
            )
            dates        = @(
                [ordered]@{
                    date_from = Get-Text $row.BEGINN_DAT "yyyy-MM-dd"
                    date_to   = Get-Text $row.ENDE_DAT   "yyyy-MM-dd"
                    time_from = Get-Text $row.BEGINN     "HH:mm"
                    time_to   = Get-Text $row.ENDE       "HH:mm"
                }
            )
            ticket_url   = $ticketUrl
            ticket_phone = ""
        })
    }

    if ($events.Count -eq 0) {
        throw "Die Abfrage hat keine Kurse geliefert - Export abgebrochen, alte Daten bleiben erhalten."
    }

    $jsonText = [ordered]@{ events = $events.ToArray() } | ConvertTo-Json -Depth 6

    # Lokale Kopie ohne BOM (zur Kontrolle)
    [System.IO.File]::WriteAllText($OutputFile, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "JSON gespeichert: $OutputFile ($($events.Count) Kurse)"

    # ------------------------------------------
    # An den Worker senden
    # ------------------------------------------
    if ($NoUpload) {
        Write-Host "Upload uebersprungen (-NoUpload)."
    } else {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $body = [System.Text.Encoding]::UTF8.GetBytes($jsonText)
        # Der Worker ordnet neue Kurse per KI in Kategorien ein -> grosszuegiges Timeout
        $result = Invoke-RestMethod `
            -Uri ($uploadUrl.TrimEnd("/") + "/upload/kurse") `
            -Method Put `
            -Headers @{ Authorization = "Bearer $uploadToken" } `
            -ContentType "application/json; charset=utf-8" `
            -Body $body `
            -TimeoutSec 300
        Write-Host "Upload ok: $($result.count) Kurse, ohne Kategorie: $($result.uncategorized)"
    }
}
finally {
    if ($conn) { $conn.Close() }
    Write-Host "===== Export beendet: $(Get-Date) ====="
    Stop-Transcript | Out-Null
}
