export default {
  async fetch(request, env) {

    const GITHUB_JSON_URLS = [
      "https://raw.githubusercontent.com/rajcooool/meinPlaner/main/kurse_events.json",
      "https://raw.githubusercontent.com/rajcooool/meinPlaner/main/typo3_events.json"
    ];

    // --------------------------------------------------
    // Authentifizierung
    // --------------------------------------------------
    const authHeader = request.headers.get("Authorization");
    const providedToken = authHeader?.replace(/^Bearer\s+/i, "");
    const SECRET_TOKEN = env.SECRET_TOKEN;

    if (providedToken !== SECRET_TOKEN) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json; charset=utf-8"
          }
        }
      );
    }

    try {

      // --------------------------------------------------
      // JSON-Dateien laden
      // --------------------------------------------------
      const responses = await Promise.all(
        GITHUB_JSON_URLS.map(url =>
          fetch(url, {
            headers: {
              "User-Agent": "Cloudflare-Worker",
              "Accept": "application/json"
            }
          })
        )
      );

      for (const response of responses) {
        if (!response.ok) {
          throw new Error(`GitHub returned ${response.status}`);
        }
      }

      // --------------------------------------------------
      // JSON-Dateien parsen
      // --------------------------------------------------
      const jsonFiles = await Promise.all(
        responses.map(async (response) => {

          let text = await response.text();

          // UTF-8 BOM entfernen
          text = text
            .replace(/^\uFEFF/, "")
            .replace(/^\xEF\xBB\xBF/, "");

          return JSON.parse(text);
        })
      );

      // --------------------------------------------------
      // Events zusammenführen
      // --------------------------------------------------
      const jsonData = {
        events: jsonFiles.flatMap(file => file.events || [])
      };

      // --------------------------------------------------
      // Event-Transformation
      // --------------------------------------------------
      if (Array.isArray(jsonData.events)) {

        jsonData.events = jsonData.events.map((ev) => {

          // Erwartetes Rohformat:
          // {
          //   "location": "TIETZ",
          //   "room": "Kursraum 4.07"
          // }

          const nameOnly =
            (ev?.location ?? "").toString().trim();

          const roomOnly =
            (ev?.room ?? "").toString().trim();

          const isTietz =
            nameOnly.toUpperCase() === "TIETZ";

          // ----------------------------------------------
          // Neues Location-Objekt
          // ----------------------------------------------
          ev.location = {
            name: nameOnly,
            type: isTietz ? "on site" : "",
            street: isTietz ? "Moritzstraße 20" : "",
            zip: isTietz ? "09111" : "",
            city: isTietz ? "Chemnitz" : "",
            room: roomOnly
          };

          // room auf oberster Ebene entfernen
          delete ev.room;

          // ----------------------------------------------
          // event_url vereinheitlichen
          // - TYPO3 hat event_url bereits
          // - VHS bekommt event_url aus ticket_url
          // ----------------------------------------------
          if (!ev.event_url) {
            ev.event_url = ev.ticket_url ?? "";
          }

          delete ev.ticket_url;

          return ev;
        });
      }

      // --------------------------------------------------
      // Antwort
      // --------------------------------------------------
      return new Response(
        JSON.stringify(jsonData),
        {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=86400"
          }
        }
      );

    } catch (err) {

      return new Response(
        JSON.stringify({
          error: err.message
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json; charset=utf-8"
          }
        }
      );

    }
  }
};
