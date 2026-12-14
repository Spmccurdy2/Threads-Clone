// Loom: a local-first AI workspace server.
// Zero-dependency HTTP server (Node built-ins) + the Anthropic SDK for AI chat.
// All data lives in ./data (db.json + uploaded files).
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4321);
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = process.env.LOOM_DATA_DIR || path.join(here, "data");
const FILES_DIR = path.join(DATA_DIR, "files");
const DB_PATH = path.join(DATA_DIR, "db.json");
const PUBLIC_DIR = path.join(here, "public");
const MODEL = process.env.LOOM_MODEL || "claude-opus-5-5";
const MAX_UPLOAD = 50 * 1024 * 1024;

export const TYPES = ["doc", "pdf", "chat", "channel", "tasks"];

// ---------- storage ----------
fs.mkdirSync(FILES_DIR, { recursive: true });

function seed() {
  const now = Date.now();
  const welcomeId = id();
  return {
    items: [
      {
        id: welcomeId,
        type: "doc",
        title: "Welcome to Loom",
        content: `# Welcome to Loom\n\nLoom is a **local-first workspace**: documents, PDFs, AI chats, channels and task lists, all stored on your machine in \`workspace/data/\`.\n\n## Try this\n\n- Press **Ctrl/⌘ K** to open the command palette and jump anywhere.\n- Press **Ctrl/⌘ \\\\** to split the view and open two items side by side.\n- Link documents with double brackets, like [[Project notes]]. Missing pages are created when you click them.\n- Drop a PDF anywhere on the window to import it.\n- Start an **AI chat** and attach docs or PDFs as context.\n\n## Checklists\n\n- [x] Install Loom\n- [ ] Write your first note\n- [ ] Ask the AI about a PDF\n`,
        pinned: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: id(),
        type: "channel",
        title: "general",
        messages: [
          { id: id(), author: "Loom", text: "This is #general. Channels are local message threads; set your display name in Settings.", at: now },
        ],
        createdAt: now,
        updatedAt: now,
      },
      {
        id: id(),
        type: "tasks",
        title: "This week",
        tasks: [
          { id: id(), text: "Explore the command palette", done: false, due: "" },
          { id: id(), text: "Import a PDF", done: false, due: "" },
        ],
        createdAt: now,
        updatedAt: now,
      },
    ],
    settings: { displayName: "Me" },
  };
}

function loadDb() {
  try {
    const db = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
    db.items ||= [];
    db.settings ||= { displayName: "Me" };
    return db;
  } catch {
    const db = seed();
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
    return db;
  }
}

let db = loadDb();
let writing = Promise.resolve();
function save() {
  // Serialize writes; write to a temp file then rename so a crash can't corrupt db.json.
  const snapshot = JSON.stringify(db, null, 2);
  writing = writing.then(async () => {
    const tmp = DB_PATH + ".tmp";
    await fsp.writeFile(tmp, snapshot);
    await fsp.rename(tmp, DB_PATH);
  });
  return writing;
}

function id() {
  return crypto.randomBytes(8).toString("hex");
}

const find = (itemId) => db.items.find((i) => i.id === itemId);

// ---------- helpers ----------
function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf || typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": isBuf ? "application/octet-stream" : typeof body === "string" ? "text/plain; charset=utf-8" : "application/json",
    ...headers,
  });
  res.end(payload);
}

async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

function summary(item) {
  const { content, messages, tasks, ...rest } = item;
  return {
    ...rest,
    preview: preview(item),
    count: messages?.length ?? tasks?.length ?? undefined,
  };
}

function preview(item) {
  if (item.type === "doc") return (item.content || "").replace(/[#*_`>\[\]-]/g, "").trim().slice(0, 140);
  if (item.type === "pdf") return item.extractedText?.slice(0, 140) || item.fileName || "";
  if (item.messages?.length) return item.messages[item.messages.length - 1].text?.slice(0, 140) || "";
  if (item.type === "tasks") {
    const open = (item.tasks || []).filter((t) => !t.done).length;
    return `${open} open · ${(item.tasks || []).length - open} done`;
  }
  return "";
}

export function searchItems(items, q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const results = [];
  for (const item of items) {
    const haystacks = [
      ["title", item.title || ""],
      ["content", item.content || ""],
      ["pdf", item.extractedText || ""],
      ...(item.messages || []).map((m) => ["message", m.text || ""]),
      ...(item.tasks || []).map((t) => ["task", t.text || ""]),
    ];
    let score = 0;
    let snippet = "";
    for (const [kind, text] of haystacks) {
      const lower = text.toLowerCase();
      if (terms.every((t) => lower.includes(t))) {
        score += kind === "title" ? 10 : 1;
        if (!snippet && kind !== "title") {
          const at = lower.indexOf(terms[0]);
          snippet = text.slice(Math.max(0, at - 40), at + 100).replace(/\s+/g, " ");
        }
      }
    }
    if (score) results.push({ ...summary(item), score, snippet });
  }
  return results.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt).slice(0, 50);
}

// Very small PDF text extractor: pulls literal strings out of uncompressed
// content streams and FlateDecode streams. Good enough for search/AI context
// on most text PDFs; the full PDF is also sent to Claude as a document block.
export function extractPdfText(buf) {
  const out = [];
  const src = buf.toString("latin1");
  const streamRe = /<<([^]*?)>>\s*stream\r?\n/g;
  let m;
  while ((m = streamRe.exec(src))) {
    const start = m.index + m[0].length;
    const end = src.indexOf("endstream", start);
    if (end < 0) break;
    let data = buf.subarray(start, end);
    if (/FlateDecode/.test(m[1])) {
      try {
        data = zlib.inflateSync(data);
      } catch {
        continue;
      }
    }
    const text = data.toString("latin1");
    if (!/T[jJ]/.test(text)) continue;
    const parts = [];
    const tj = /\((?:\\.|[^\\)])*\)|\bT\*|\bTd|\bTD|\bET/g;
    let t;
    while ((t = tj.exec(text))) {
      const s = t[0];
      if (s[0] === "(") {
        parts.push(
          s.slice(1, -1).replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c) =>
            ({ n: "\n", r: "", t: "\t", b: "", f: "", "(": "(", ")": ")", "\\": "\\" })[c] ?? String.fromCharCode(parseInt(c, 8)),
          ),
        );
      } else parts.push(" ");
    }
    out.push(parts.join(""));
    streamRe.lastIndex = end;
  }
  return out.join("\n").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 200_000);
}

// ---------- AI ----------
let anthropic = null;
async function getClient() {
  if (!anthropic) {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    // Resolves credentials from ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile.
    anthropic = new Anthropic();
  }
  return anthropic;
}

function aiConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE ||
    fs.existsSync(path.join(process.env.HOME || "", ".config", "anthropic")));
}

async function buildContext(chat) {
  const blocks = [];
  for (const attId of chat.attachments || []) {
    const item = find(attId);
    if (!item) continue;
    if (item.type === "pdf" && item.file) {
      const data = await fsp.readFile(path.join(FILES_DIR, item.file));
      blocks.push({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") },
        title: item.title,
      });
    } else if (item.type === "doc") {
      blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: item.content || "(empty)" }, title: item.title });
    } else if (item.type === "tasks") {
      const text = (item.tasks || []).map((t) => `- [${t.done ? "x" : " "}] ${t.text}${t.due ? ` (due ${t.due})` : ""}`).join("\n");
      blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: text || "(empty)" }, title: item.title });
    } else if (item.messages) {
      const text = item.messages.map((m) => `${m.author || m.role}: ${m.text}`).join("\n");
      blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: text || "(empty)" }, title: item.title });
    }
  }
  return blocks;
}

const SYSTEM = `You are the assistant inside Loom, a local workspace of documents, PDFs, channels and task lists.
Answer clearly and concisely in Markdown. When the user attaches workspace items, they arrive as documents at the start of the conversation; ground your answers in them and say when something is not in them.`;

async function streamChat(req, res, chat) {
  const body = await readJson(req);
  const text = String(body.text || "").trim();
  if (!text) return send(res, 400, { error: "empty message" });

  const userMsg = { id: id(), role: "user", text, at: Date.now() };
  chat.messages ||= [];
  chat.messages.push(userMsg);
  if (chat.title === "New chat") chat.title = text.slice(0, 48);
  chat.updatedAt = Date.now();
  await save();

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  emit("user", userMsg);

  const assistant = { id: id(), role: "assistant", text: "", at: Date.now() };
  const controller = new AbortController();
  res.on("close", () => controller.abort());

  try {
    const client = await getClient();
    const context = await buildContext(chat);
    // Skip failed/empty assistant turns and merge consecutive user turns so roles alternate.
    const messages = [];
    for (const m of chat.messages) {
      if (m.role === "assistant" && (m.error || !m.text)) continue;
      const last = messages[messages.length - 1];
      if (last && last.role === m.role) last.content += "\n\n" + m.text;
      else messages.push({ role: m.role, content: m.text });
    }
    if (context.length) {
      messages[0] = { role: "user", content: [...context, { type: "text", text: messages[0].content }] };
    }
    const stream = client.beta.messages.stream(
      {
        model: MODEL,
        max_tokens: 64000,
        system: SYSTEM,
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" },
        // Server-side fallback: if a safety classifier declines, retry on a suitable model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages,
      },
      { signal: controller.signal },
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        assistant.text += event.delta.text;
        emit("delta", { text: event.delta.text });
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") {
      assistant.text ||= "_The model declined to answer this request._";
      emit("delta", { text: assistant.text });
    } else if (final.stop_reason === "max_tokens") {
      assistant.text += "\n\n_(response truncated at the token limit)_";
    }
  } catch (err) {
    if (controller.signal.aborted) {
      assistant.text += assistant.text ? "\n\n_(stopped)_" : "_(stopped)_";
    } else {
      const msg = describeAiError(err);
      assistant.error = true;
      assistant.text = assistant.text ? `${assistant.text}\n\n⚠️ ${msg}` : `⚠️ ${msg}`;
      emit("error", { message: msg });
    }
  }
  chat.messages.push(assistant);
  chat.updatedAt = Date.now();
  await save();
  if (!res.writableEnded) {
    emit("done", assistant);
    res.end();
  }
}

function describeAiError(err) {
  const status = err?.status;
  if (status === 401 || /credential|api key|auth/i.test(err?.message || ""))
    return "AI is not configured. Run `ant auth login` (or set ANTHROPIC_API_KEY) and restart Loom.";
  if (status === 429) return "Rate limited by the API. Try again in a moment.";
  if (status === 529 || status === 503) return "The API is overloaded. Try again shortly.";
  return `AI request failed: ${err?.message || err}`;
}

// ---------- routes ----------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".pdf": "application/pdf",
};

async function serveStatic(res, dir, rel) {
  const file = path.normalize(path.join(dir, rel));
  if (!file.startsWith(dir + path.sep) && file !== dir) return send(res, 403, "forbidden");
  try {
    const data = await fsp.readFile(file);
    send(res, 200, data, { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  } catch {
    send(res, 404, "not found");
  }
}

function sanitizePatch(item, patch) {
  const allowed = ["title", "content", "pinned", "tasks", "attachments", "archived"];
  for (const key of allowed) if (key in patch) item[key] = patch[key];
  if (typeof item.title !== "string" || !item.title.trim()) item.title = "Untitled";
  item.title = item.title.slice(0, 200);
  item.updatedAt = Date.now();
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;
  const method = req.method;

  if (p === "/api/state" && method === "GET") {
    return send(res, 200, {
      items: db.items.map(summary).sort((a, b) => b.updatedAt - a.updatedAt),
      settings: db.settings,
      ai: { configured: aiConfigured(), model: MODEL },
    });
  }
  if (p === "/api/settings" && method === "PATCH") {
    const body = await readJson(req);
    if (typeof body.displayName === "string") db.settings.displayName = body.displayName.slice(0, 40) || "Me";
    await save();
    return send(res, 200, db.settings);
  }
  if (p === "/api/search" && method === "GET") {
    return send(res, 200, searchItems(db.items, url.searchParams.get("q") || ""));
  }
  if (p === "/api/items" && method === "POST") {
    const body = await readJson(req);
    if (!TYPES.includes(body.type) || body.type === "pdf") return send(res, 400, { error: "bad type" });
    const now = Date.now();
    const item = { id: id(), type: body.type, title: "Untitled", createdAt: now, updatedAt: now };
    if (body.type === "doc") item.content = typeof body.content === "string" ? body.content : "";
    if (body.type === "chat") Object.assign(item, { title: "New chat", messages: [], attachments: [] });
    if (body.type === "channel") item.messages = [];
    if (body.type === "tasks") item.tasks = [];
    sanitizePatch(item, { title: body.title ?? item.title, attachments: Array.isArray(body.attachments) ? body.attachments : item.attachments });
    db.items.push(item);
    await save();
    return send(res, 201, item);
  }
  if (p === "/api/upload" && method === "POST") {
    const name = decodeURIComponent(String(req.headers["x-filename"] || "document.pdf")).replace(/[^\w .()-]/g, "_").slice(0, 120);
    const buf = await readBody(req, MAX_UPLOAD);
    if (buf.subarray(0, 5).toString() !== "%PDF-") return send(res, 400, { error: "only PDF files are supported" });
    const fileId = id() + ".pdf";
    await fsp.writeFile(path.join(FILES_DIR, fileId), buf);
    const now = Date.now();
    const item = {
      id: id(),
      type: "pdf",
      title: name.replace(/\.pdf$/i, ""),
      file: fileId,
      fileName: name,
      size: buf.length,
      content: "",
      extractedText: extractPdfText(buf),
      createdAt: now,
      updatedAt: now,
    };
    db.items.push(item);
    await save();
    return send(res, 201, item);
  }

  const itemMatch = p.match(/^\/api\/items\/([a-f0-9]+)(\/[a-z]+)?$/);
  if (itemMatch) {
    const item = find(itemMatch[1]);
    if (!item) return send(res, 404, { error: "not found" });
    const sub = itemMatch[2];
    if (!sub && method === "GET") {
      const backlinks = db.items
        .filter((o) => o.id !== item.id && o.type === "doc" && (o.content || "").toLowerCase().includes(`[[${item.title.toLowerCase()}]]`))
        .map(summary);
      return send(res, 200, { ...item, backlinks });
    }
    if (!sub && method === "PATCH") {
      sanitizePatch(item, await readJson(req));
      await save();
      return send(res, 200, item);
    }
    if (!sub && method === "DELETE") {
      db.items = db.items.filter((i) => i.id !== item.id);
      for (const other of db.items) if (other.attachments) other.attachments = other.attachments.filter((a) => a !== item.id);
      if (item.file) await fsp.rm(path.join(FILES_DIR, item.file), { force: true });
      await save();
      return send(res, 200, { ok: true });
    }
    if (sub === "/messages" && method === "POST" && item.type === "channel") {
      const body = await readJson(req);
      const text = String(body.text || "").trim();
      if (!text) return send(res, 400, { error: "empty message" });
      const msg = { id: id(), author: db.settings.displayName, text: text.slice(0, 10000), at: Date.now() };
      item.messages.push(msg);
      item.updatedAt = Date.now();
      await save();
      return send(res, 201, msg);
    }
    if (sub === "/chat" && method === "POST" && item.type === "chat") return streamChat(req, res, item);
    return send(res, 405, { error: "method not allowed" });
  }

  const fileMatch = p.match(/^\/files\/([a-f0-9]+\.pdf)$/);
  if (fileMatch && method === "GET") return serveStatic(res, FILES_DIR, fileMatch[1]);

  if (method === "GET") return serveStatic(res, PUBLIC_DIR, p === "/" ? "index.html" : p.slice(1));
  return send(res, 404, { error: "not found" });
}

export const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!err.status) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : "internal error" });
    else res.end();
  });
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    console.log(`Loom running at http://${HOST}:${PORT}`);
    console.log(`Data directory: ${DATA_DIR}`);
    console.log(aiConfigured() ? `AI chat: ${MODEL}` : "AI chat: no credentials found (run `ant auth login` or set ANTHROPIC_API_KEY)");
  });
}
