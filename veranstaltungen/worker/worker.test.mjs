// Tests fuer den Veranstaltungen-Worker
// Ausfuehren: node --test veranstaltungen/worker/worker.test.mjs   (Node 18+)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import worker from "./worker.js";
import oldWorker from "../../meinPlaner/worker.js";

const repoFile = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));

// Einfacher Ersatz fuer Cloudflare KV
function createKv(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) store.set(k, { value: v, metadata: null });
  return {
    store,
    async get(key, type) {
      const e = store.get(key);
      if (!e) return null;
      return type === "json" ? JSON.parse(e.value) : e.value;
    },
    async getWithMetadata(key) {
      const e = store.get(key);
      return e ? { value: e.value, metadata: e.metadata } : { value: null, metadata: null };
    },
    async put(key, value, opts = {}) {
      store.set(key, { value, metadata: opts.metadata ?? null });
    }
  };
}

const READ = "lese-token";
const UPLOAD = "upload-token";

function env(kvData = {}, extra = {}) {
  return { EVENTS: createKv(kvData), SECRET_TOKEN: READ, UPLOAD_TOKEN: UPLOAD, ...extra };
}

function req(method, path, { token, body } = {}) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  return new Request(`https://worker.example${path}`, { method, headers, body });
}

const sample = (title) => JSON.stringify({
  events: [{
    title, description: "", location: "TIETZ", room: "Raum 1", organizer: "",
    images: [], dates: [{ date_from: "2027-01-01", date_to: "", time_from: "", time_to: "" }],
    ticket_url: "https://example.org/t", ticket_phone: ""
  }]
});

// --------------------------------------------------
// Gleichheit mit dem bisherigen Worker
// --------------------------------------------------
test("Ausgabe ist identisch mit meinPlaner/worker.js", async () => {
  const kurse = readFileSync(repoFile("kurse_events.json"), "utf8");
  const typo3 = readFileSync(repoFile("typo3_events.json"), "utf8");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = url.endsWith("kurse_events.json") ? kurse : typo3;
    return new Response(body, { status: 200 });
  };
  let oldBody;
  try {
    const res = await oldWorker.fetch(req("GET", "/", { token: READ }), { SECRET_TOKEN: READ });
    assert.equal(res.status, 200);
    oldBody = await res.json();
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Upload ueber die neuen Endpunkte, dann lesen
  const e = env();
  for (const [name, body] of [["kurse", kurse], ["typo3", typo3]]) {
    const up = await worker.fetch(req("PUT", `/upload/${name}`, { token: UPLOAD, body }), e);
    assert.equal(up.status, 200, await up.clone().text());
  }
  const res = await worker.fetch(req("GET", "/", { token: READ }), e);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, max-age=3600");
  const newBody = await res.json();

  assert.ok(newBody.events.length > 0);
  assert.deepEqual(newBody, oldBody);
});

// --------------------------------------------------
// Zugriffsschutz
// --------------------------------------------------
test("ohne oder mit falschem Token: 401", async () => {
  const e = env({ kurse: sample("a"), typo3: sample("b") });
  assert.equal((await worker.fetch(req("GET", "/"), e)).status, 401);
  assert.equal((await worker.fetch(req("GET", "/", { token: "falsch" }), e)).status, 401);
  assert.equal((await worker.fetch(req("GET", "/", { token: UPLOAD }), e)).status, 401);
  assert.equal((await worker.fetch(req("PUT", "/upload/kurse", { token: READ, body: sample("x") }), e)).status, 401);
});

test("fehlendes Secret: 500 statt offenem Zugriff", async () => {
  const e = env({ kurse: sample("a"), typo3: sample("b") }, { SECRET_TOKEN: undefined, UPLOAD_TOKEN: "" });
  const r1 = await worker.fetch(req("GET", "/"), e);
  assert.equal(r1.status, 500);
  const r2 = await worker.fetch(req("PUT", "/upload/kurse", { body: sample("x") }), e);
  assert.equal(r2.status, 500);
});

test("mehrere Lese-Tokens kommagetrennt", async () => {
  const e = env({ kurse: sample("a"), typo3: sample("b") }, { SECRET_TOKEN: "eins, zwei" });
  assert.equal((await worker.fetch(req("GET", "/", { token: "eins" }), e)).status, 200);
  assert.equal((await worker.fetch(req("GET", "/", { token: "zwei" }), e)).status, 200);
  assert.equal((await worker.fetch(req("GET", "/", { token: "drei" }), e)).status, 401);
});

// --------------------------------------------------
// Upload
// --------------------------------------------------
test("Upload speichert Daten mit Metadaten, /status zeigt sie", async () => {
  const e = env();
  const up = await worker.fetch(req("PUT", "/upload/kurse", { token: UPLOAD, body: "﻿" + sample("a") }), e);
  assert.equal(up.status, 200);
  assert.deepEqual(await up.json(), { ok: true, source: "kurse", count: 1 });

  const st = await worker.fetch(req("GET", "/status", { token: READ }), e);
  assert.equal(st.status, 200);
  const body = await st.json();
  assert.equal(body.kurse.count, 1);
  assert.match(body.kurse.uploaded_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(body.typo3, null);
});

test("defekte Uploads werden abgelehnt, alte Daten bleiben", async () => {
  const e = env({ kurse: sample("alt") });
  for (const body of ["kein json", "{}", '{"events": "x"}', '{"events": []}']) {
    const r = await worker.fetch(req("PUT", "/upload/kurse", { token: UPLOAD, body }), e);
    assert.equal(r.status, 400, body);
  }
  assert.equal((await e.EVENTS.get("kurse", "json")).events[0].title, "alt");
});

test("unbekannte Quelle: 404", async () => {
  const r = await worker.fetch(req("PUT", "/upload/sonstwas", { token: UPLOAD, body: sample("a") }), env());
  assert.equal(r.status, 404);
});

// --------------------------------------------------
// Fehlerfaelle beim Lesen und Routing
// --------------------------------------------------
test("fehlende Quelle im KV: 503", async () => {
  const r = await worker.fetch(req("GET", "/", { token: READ }), env({ kurse: sample("a") }));
  assert.equal(r.status, 503);
  assert.match((await r.json()).error, /typo3/);
});

test("falsche Methode: 405, unbekannter Pfad: 404", async () => {
  const e = env();
  assert.equal((await worker.fetch(req("POST", "/", { token: READ }), e)).status, 405);
  assert.equal((await worker.fetch(req("GET", "/upload/kurse", { token: UPLOAD }), e)).status, 405);
  assert.equal((await worker.fetch(req("GET", "/gibtsnicht", { token: READ }), e)).status, 404);
});
