// ==================================================
// Veranstaltungen-Worker (Cloudflare)
//
// Bindings im Cloudflare-Dashboard:
//   EVENTS        KV-Namespace (Speicher fuer die Exporte)
//   SECRET_TOKEN  Secret, Lese-Token(s), mehrere durch Komma getrennt
//   UPLOAD_TOKEN  Secret, Token fuer die Exporte
//   AI            Workers AI (Einordnung in Kategorien)
//
// Endpunkte:
//   GET  /               Events (Lese-Token)
//   GET  /status         Stand der Exporte (Lese-Token)
//   PUT  /upload/kurse   VHS-Export hochladen (Upload-Token)
//   PUT  /upload/typo3   TYPO3-Export hochladen (Upload-Token)
// ==================================================

// Reihenfolge = Reihenfolge der Events in der Ausgabe
const SOURCES = ["kurse", "typo3"];

const SOURCE_HINTS = {
  kurse: "Kurs der Volkshochschule (VHS) Chemnitz",
  typo3: "Veranstaltung der Stadtbibliothek oder Musikschule Chemnitz"
};

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8" };

// --------------------------------------------------
// Kategorien
// --------------------------------------------------
const CATEGORIES = [
  "Ausstellungen", "Bühne", "Feste", "Film", "Gespräch", "Humor",
  "Kinder und Familie", "Konzerte", "Kulinarik", "Kultur", "Kulturhauptstadt",
  "Literatur", "Messen/Märkte", "Museum", "Musical/Show", "Natur und Umwelt",
  "Party", "Senioren", "Sport", "Stadtführungen", "Veranstaltung", "Vorträge",
  "Weihnachten", "Wissenschaft", "Workshop"
];
// Wenn das Modell keine gueltige Kategorie liefert (wird nicht gemerkt)
const FALLBACK_CATEGORY = "Veranstaltung";

const AI_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const AI_BATCH_SIZE = 15;      // Events pro Modell-Aufruf
const AI_CONCURRENCY = 3;      // gleichzeitige Modell-Aufrufe
const DESCRIPTION_CHARS = 600; // Laenge der Beschreibung im Prompt

// Erhoehen, wenn sich Kategorien oder Prompt aendern -> alles wird neu eingeordnet
const CATEGORY_VERSION = 1;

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
      : {
        uploaded_at: metadata?.uploaded_at ?? "",
        count: metadata?.count ?? null,
        uncategorized: metadata?.uncategorized ?? null
      };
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

  const { uncategorized } = await categorizeEvents(env, name, data.events);

  await env.EVENTS.put(name, JSON.stringify(data), {
    metadata: {
      uploaded_at: new Date().toISOString(),
      count: data.events.length,
      uncategorized
    }
  });
  return jsonResponse({ ok: true, source: name, count: data.events.length, uncategorized });
}

// --------------------------------------------------
// Kategorien per Workers AI
// --------------------------------------------------

// Setzt ev.category fuer alle Events. Bereits eingeordnete, unveraenderte
// Events kommen aus dem Speicher "categories:<quelle>", nur neue gehen ans Modell.
async function categorizeEvents(env, source, events) {
  const cacheKey = `categories:${source}`;
  const cache = (await env.EVENTS.get(cacheKey, "json")) ?? {};
  const prints = await Promise.all(events.map(fingerprint));

  const todo = [];
  events.forEach((ev, i) => {
    const known = cache[prints[i]];
    if (CATEGORIES.includes(known)) {
      ev.category = known;
    } else {
      todo.push(i);
    }
  });

  const batches = [];
  for (let i = 0; i < todo.length; i += AI_BATCH_SIZE) {
    batches.push(todo.slice(i, i + AI_BATCH_SIZE));
  }
  await runLimited(batches, AI_CONCURRENCY, async (batch) => {
    let result = [];
    try {
      result = await classifyBatch(env, source, batch.map(i => events[i]));
    } catch (err) {
      console.error(`Kategorisierung fehlgeschlagen (${source}): ${err.message}`);
    }
    batch.forEach((eventIndex, j) => {
      events[eventIndex].category = result[j] ?? null;
    });
  });

  // Speicher auf aktuelle Events beschraenken, Notwerte nicht merken
  const newCache = {};
  let uncategorized = 0;
  events.forEach((ev, i) => {
    if (ev.category) {
      newCache[prints[i]] = ev.category;
    } else {
      ev.category = FALLBACK_CATEGORY;
      uncategorized++;
    }
  });
  await env.EVENTS.put(cacheKey, JSON.stringify(newCache));

  return { uncategorized };
}

// Liefert je Event eine gueltige Kategorie oder null
async function classifyBatch(env, source, events) {
  if (!env.AI) {
    throw new Error("AI-Binding ist nicht konfiguriert");
  }

  const list = events.map((ev, i) => {
    const parts = [`${i + 1}. Titel: ${cleanText(ev.title)}`];
    const desc = cleanText(ev.description).slice(0, DESCRIPTION_CHARS);
    if (desc) parts.push(`   Beschreibung: ${desc}`);
    const where = [ev.location, ev.room].map(cleanText).filter(Boolean).join(", ");
    if (where) parts.push(`   Ort: ${where}`);
    if (cleanText(ev.organizer)) parts.push(`   Veranstalter: ${cleanText(ev.organizer)}`);
    return parts.join("\n");
  }).join("\n\n");

  const system =
    "Du ordnest Veranstaltungen in Chemnitz genau einer Kategorie zu.\n" +
    `Erlaubte Kategorien (exakt so schreiben): ${CATEGORIES.join("; ")}.\n` +
    `Nimm "${FALLBACK_CATEGORY}" nur, wenn keine andere Kategorie passt.\n` +
    'Antworte ausschliesslich mit JSON in der Form {"kategorien": ["...", "..."]}, ' +
    "eine Kategorie pro Veranstaltung, in derselben Reihenfolge und Anzahl.";
  const user =
    `Herkunft: ${SOURCE_HINTS[source] ?? source}\n` +
    `Anzahl Veranstaltungen: ${events.length}\n\n${list}`;

  const result = await env.AI.run(AI_MODEL, {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    temperature: 0,
    max_tokens: 40 * events.length + 100
  });

  const answer = parseAnswer(result?.response);
  return events.map((_, i) => normalizeCategory(answer[i]));
}

// Antwort des Modells -> Array von Strings (robust gegen Text drumherum)
function parseAnswer(response) {
  let data = response;
  if (typeof data === "string") {
    const start = data.search(/[[{]/);
    const end = Math.max(data.lastIndexOf("}"), data.lastIndexOf("]"));
    if (start === -1 || end < start) return [];
    try {
      data = JSON.parse(data.slice(start, end + 1));
    } catch {
      return [];
    }
  }
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.kategorien)) return data.kategorien;
  return [];
}

const CATEGORY_LOOKUP = new Map(
  CATEGORIES.map(c => [c.toLowerCase().replace(/\s+/g, ""), c])
);

function normalizeCategory(value) {
  if (typeof value !== "string") return null;
  return CATEGORY_LOOKUP.get(value.toLowerCase().replace(/\s+/g, "")) ?? null;
}

// HTML entfernen, Leerraum zusammenfassen
function cleanText(value) {
  return (value ?? "")
    .toString()
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

async function fingerprint(ev) {
  const text = [CATEGORY_VERSION, ev.title, ev.description, ev.location, ev.room, ev.organizer]
    .map(v => (v ?? "").toString())
    .join("\u0000");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function runLimited(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  });
  await Promise.all(workers);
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
