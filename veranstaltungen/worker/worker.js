// ==================================================
// Veranstaltungen-Worker (Cloudflare)
//
// Bindings im Cloudflare-Dashboard:
//   EVENTS        KV-Namespace (Speicher fuer die Exporte)
//   SECRET_TOKEN  Secret, Lese-Token(s), mehrere durch Komma getrennt
//   UPLOAD_TOKEN  Secret, Token fuer die Exporte
//
// Endpunkte:
//   GET  /               Events (Lese-Token)
//   GET  /status         Stand der Exporte (Lese-Token)
//   PUT  /upload/kurse   VHS-Export hochladen (Upload-Token)
//   PUT  /upload/typo3   TYPO3-Export hochladen (Upload-Token)
// ==================================================

// Reihenfolge = Reihenfolge der Events in der Ausgabe
const SOURCES = ["kurse", "typo3"];

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const path = url.pathname.replace(/\/+$/, "") || "/";

      if (request.method === "GET" && path === "/") {
        return await handleEvents(request, env);
      }
      if (request.method === "GET" && path === "/status") {
        return await handleStatus(request, env);
      }
      const upload = path.match(/^\/upload\/([a-z0-9]+)$/);
      if (upload) {
        if (request.method !== "PUT") {
          return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "PUT" });
        }
        return await handleUpload(request, env, upload[1]);
      }
      if (path === "/" || path === "/status") {
        return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "GET" });
      }
      return jsonResponse({ error: "Not Found" }, 404);
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  }
};

// --------------------------------------------------
// GET / – Events zusammenfuehren und umbauen
// --------------------------------------------------
async function handleEvents(request, env) {
  const denied = checkAuth(request, env.SECRET_TOKEN, "SECRET_TOKEN");
  if (denied) return denied;
  requireKv(env);

  const files = await Promise.all(SOURCES.map(name => env.EVENTS.get(name, "json")));
  const missing = SOURCES.filter((name, i) => files[i] === null);
  if (missing.length) {
    return jsonResponse({ error: `Keine Daten fuer: ${missing.join(", ")}` }, 503);
  }

  const jsonData = {
    events: files.flatMap(file => file.events || [])
  };
  jsonData.events = jsonData.events.map(transformEvent);

  return new Response(JSON.stringify(jsonData), {
    headers: {
      ...JSON_HEADERS,
      "Cache-Control": "private, max-age=3600"
    }
  });
}

// Gleiche Umwandlung wie der bisherige Worker (meinPlaner/worker.js)
function transformEvent(ev) {
  const nameOnly = (ev?.location ?? "").toString().trim();
  const roomOnly = (ev?.room ?? "").toString().trim();
  const isTietz = nameOnly.toUpperCase() === "TIETZ";

  ev.location = {
    name: nameOnly,
    type: isTietz ? "on site" : "",
    street: isTietz ? "Moritzstraße 20" : "",
    zip: isTietz ? "09111" : "",
    city: isTietz ? "Chemnitz" : "",
    room: roomOnly
  };
  delete ev.room;

  // TYPO3 hat event_url bereits, VHS bekommt sie aus ticket_url
  if (!ev.event_url) {
    ev.event_url = ev.ticket_url ?? "";
  }
  delete ev.ticket_url;

  return ev;
}

// --------------------------------------------------
// GET /status – wann wurde was hochgeladen
// --------------------------------------------------
async function handleStatus(request, env) {
  const denied = checkAuth(request, env.SECRET_TOKEN, "SECRET_TOKEN");
  if (denied) return denied;
  requireKv(env);

  const status = {};
  for (const name of SOURCES) {
    const { value, metadata } = await env.EVENTS.getWithMetadata(name);
    status[name] = value === null
      ? null
      : { uploaded_at: metadata?.uploaded_at ?? "", count: metadata?.count ?? null };
  }
  return jsonResponse(status, 200, { "Cache-Control": "no-store" });
}

// --------------------------------------------------
// PUT /upload/<quelle> – Export speichern
// --------------------------------------------------
async function handleUpload(request, env, name) {
  const denied = checkAuth(request, env.UPLOAD_TOKEN, "UPLOAD_TOKEN");
  if (denied) return denied;
  requireKv(env);

  if (!SOURCES.includes(name)) {
    return jsonResponse({ error: `Unbekannte Quelle: ${name}` }, 404);
  }

  // UTF-8 BOM entfernen
  const text = (await request.text()).replace(/^﻿/, "");

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    return jsonResponse({ error: `Kein gueltiges JSON: ${err.message}` }, 400);
  }
  if (!data || !Array.isArray(data.events)) {
    return jsonResponse({ error: "JSON muss ein Array 'events' enthalten" }, 400);
  }
  if (data.events.length === 0) {
    // Leerer Export ist fast immer ein Fehler -> letzte gute Daten behalten
    return jsonResponse({ error: "'events' ist leer, Upload abgelehnt" }, 400);
  }

  await env.EVENTS.put(name, JSON.stringify(data), {
    metadata: { uploaded_at: new Date().toISOString(), count: data.events.length }
  });
  return jsonResponse({ ok: true, source: name, count: data.events.length });
}

// --------------------------------------------------
// Hilfsfunktionen
// --------------------------------------------------
function checkAuth(request, configured, secretName) {
  const tokens = (configured ?? "")
    .split(",")
    .map(t => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    // Ohne konfiguriertes Secret niemals Zugriff gewaehren
    return jsonResponse({ error: `${secretName} ist nicht konfiguriert` }, 500);
  }

  const authHeader = request.headers.get("Authorization") ?? "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const provided = match ? match[1].trim() : "";

  let ok = false;
  for (const token of tokens) {
    // Alle Tokens pruefen, damit die Laufzeit nicht verraet, welcher passt
    if (safeEqual(provided, token)) ok = true;
  }
  return ok ? null : jsonResponse({ error: "Unauthorized" }, 401);
}

// Vergleich mit konstanter Laufzeit (unabhaengig von der Position des ersten Unterschieds)
function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < y.length; i++) {
    diff |= (x[i] ?? 0) ^ y[i];
  }
  return diff === 0;
}

function requireKv(env) {
  if (!env.EVENTS) {
    throw new Error("KV-Binding EVENTS ist nicht konfiguriert");
  }
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders }
  });
}
