import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-test-"));
process.env.LOOM_DATA_DIR = dir;
const { server, extractPdfText, searchItems } = await import("../server.js");
let base;

before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const j = async (p, opts = {}) => {
  const res = await fetch(base + p, { ...opts, headers: { "content-type": "application/json", ...opts.headers } });
  return { status: res.status, body: await res.json() };
};

// Minimal valid PDF with a FlateDecode text stream.
function makePdf(text) {
  const stream = zlib.deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`));
  const parts = [
    "%PDF-1.4\n",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >> endobj\n",
  ];
  return Buffer.concat([
    Buffer.from(parts.join("") + `4 0 obj << /Length ${stream.length} /Filter /FlateDecode >> stream\n`),
    stream,
    Buffer.from("\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF"),
  ]);
}

test("seeds a welcome workspace", async () => {
  const { status, body } = await j("/api/state");
  assert.equal(status, 200);
  assert.ok(body.items.some((i) => i.title === "Welcome to Loom"));
  assert.ok(body.items.every((i) => !("content" in i)), "summaries omit content");
});

test("doc CRUD, backlinks and search", async () => {
  const a = await j("/api/items", { method: "POST", body: JSON.stringify({ type: "doc", title: "Alpha" }) });
  assert.equal(a.status, 201);
  const b = await j("/api/items", { method: "POST", body: JSON.stringify({ type: "doc", title: "Beta", content: "see [[Alpha]] for zebra facts" }) });
  const got = await j(`/api/items/${a.body.id}`);
  assert.deepEqual(got.body.backlinks.map((x) => x.id), [b.body.id]);
  const patched = await j(`/api/items/${a.body.id}`, { method: "PATCH", body: JSON.stringify({ content: "hello", title: "" }) });
  assert.equal(patched.body.title, "Untitled");
  const s = await j("/api/search?q=zebra");
  assert.equal(s.body[0].id, b.body.id);
  assert.match(s.body[0].snippet, /zebra/);
  const del = await j(`/api/items/${a.body.id}`, { method: "DELETE" });
  assert.equal(del.status, 200);
  assert.equal((await j(`/api/items/${a.body.id}`)).status, 404);
});

test("rejects bad input", async () => {
  assert.equal((await j("/api/items", { method: "POST", body: JSON.stringify({ type: "nope" }) })).status, 400);
  assert.equal((await j("/api/items", { method: "POST", body: "{bad" })).status, 400);
  const traversal = await fetch(base + "/..%2fserver.js");
  assert.notEqual(traversal.status, 200);
});

test("channel messages use display name", async () => {
  await j("/api/settings", { method: "PATCH", body: JSON.stringify({ displayName: "Sam" }) });
  const c = await j("/api/items", { method: "POST", body: JSON.stringify({ type: "channel", title: "dev" }) });
  const m = await j(`/api/items/${c.body.id}/messages`, { method: "POST", body: JSON.stringify({ text: "hi" }) });
  assert.equal(m.body.author, "Sam");
});

test("PDF upload extracts text and serves the file", async () => {
  const pdf = makePdf("Quarterly revenue grew");
  const res = await fetch(base + "/api/upload", { method: "POST", body: pdf, headers: { "x-filename": "report.pdf" } });
  const item = await res.json();
  assert.equal(res.status, 201);
  assert.equal(item.title, "report");
  assert.match(item.extractedText, /Quarterly revenue grew/);
  const file = await fetch(base + `/files/${item.file}`);
  assert.equal(file.headers.get("content-type"), "application/pdf");
  const notPdf = await fetch(base + "/api/upload", { method: "POST", body: "hello" });
  assert.equal(notPdf.status, 400);
  assert.match(extractPdfText(pdf), /revenue/);
});

test("searchItems ranks title matches first", () => {
  const items = [
    { id: "1", type: "doc", title: "misc", content: "apple pie", updatedAt: 2 },
    { id: "2", type: "doc", title: "Apple", content: "", updatedAt: 1 },
  ];
  assert.deepEqual(searchItems(items, "apple").map((r) => r.id), ["2", "1"]);
});
