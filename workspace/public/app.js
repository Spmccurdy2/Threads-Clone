import { renderMarkdown, toggleCheckbox } from "./markdown.js";

// ---------- state ----------
const state = {
  items: [],
  settings: { displayName: "Me" },
  ai: { configured: false, model: "" },
  filter: "all",
  panes: [{ id: null, mode: "split" }],
  focused: 0,
  cache: new Map(), // id -> full item
  streams: new Map(), // chat id -> AbortController
};

const ICONS = { doc: "✎", pdf: "▤", chat: "✦", channel: "#", tasks: "☑" };
const LABELS = { all: "Everything", doc: "Docs", pdf: "PDFs", chat: "AI chats", channel: "Channels", tasks: "Tasks" };
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// ---------- api ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers || {}) },
    body: opts.body && typeof opts.body !== "string" && !(opts.body instanceof Blob) ? JSON.stringify(opts.body) : opts.body,
  });
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || res.statusText);
  return data;
}

async function loadState() {
  const s = await api("/api/state");
  state.items = s.items;
  state.settings = s.settings;
  state.ai = s.ai;
  renderSidebar();
}

async function getItem(id, fresh = false) {
  if (!fresh && state.cache.has(id)) return state.cache.get(id);
  const item = await api(`/api/items/${id}`);
  state.cache.set(id, item);
  return item;
}

function upsertSummary(item) {
  const idx = state.items.findIndex((i) => i.id === item.id);
  const sum = { ...item };
  delete sum.content;
  delete sum.messages;
  delete sum.tasks;
  sum.preview = previewOf(item);
  if (idx >= 0) state.items[idx] = { ...state.items[idx], ...sum };
  else state.items.unshift(sum);
  state.items.sort((a, b) => b.updatedAt - a.updatedAt);
  renderSidebar();
}

function previewOf(item) {
  if (item.type === "doc") return (item.content || "").replace(/[#*_`>\[\]-]/g, "").trim().slice(0, 140);
  if (item.messages?.length) return item.messages.at(-1).text.slice(0, 140);
  if (item.type === "tasks") {
    const open = item.tasks.filter((t) => !t.done).length;
    return `${open} open · ${item.tasks.length - open} done`;
  }
  return item.preview || item.fileName || "";
}

const debounces = new Map();
const pendingPatches = new Map(); // id -> merged patch not yet sent
function patchItem(id, patch, delay = 400) {
  const item = state.cache.get(id);
  if (item) {
    Object.assign(item, patch, { updatedAt: Date.now() });
    upsertSummary(item);
  }
  pendingPatches.set(id, { ...(pendingPatches.get(id) || {}), ...patch });
  clearTimeout(debounces.get(id));
  debounces.set(id, setTimeout(() => flushPatch(id), delay));
}

async function flushPatch(id, keepalive = false) {
  clearTimeout(debounces.get(id));
  debounces.delete(id);
  const patch = pendingPatches.get(id);
  if (!patch) return;
  pendingPatches.delete(id);
  try {
    await fetch(`/api/items/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
      keepalive,
    }).then((r) => {
      if (!r.ok) throw new Error(r.statusText);
    });
  } catch (e) {
    toast(`Save failed: ${e.message}`);
  }
}

async function createItem(type, extra = {}) {
  if (type === "pdf") return $("#upload-input").click();
  const item = await api("/api/items", { method: "POST", body: { type, ...extra } });
  state.cache.set(item.id, item);
  upsertSummary(item);
  openItem(item.id);
  setTimeout(() => {
    const t = $(`.pane[data-idx="${state.focused}"] .title-input`);
    if (type !== "chat" && t && !extra.title) t.select();
    else $(`.pane[data-idx="${state.focused}"] textarea`)?.focus();
  }, 30);
  return item;
}

async function uploadFiles(files) {
  let last;
  for (const file of files) {
    if (file.type !== "application/pdf" && !/\.pdf$/i.test(file.name)) {
      toast(`${file.name}: only PDFs are supported`);
      continue;
    }
    toast(`Importing ${file.name}…`);
    try {
      last = await api("/api/upload", {
        method: "POST",
        body: file,
        headers: { "content-type": "application/pdf", "x-filename": encodeURIComponent(file.name) },
      });
      state.cache.set(last.id, last);
      upsertSummary(last);
    } catch (e) {
      toast(`Import failed: ${e.message}`);
    }
  }
  if (last) openItem(last.id);
}

async function deleteItem(id) {
  const item = state.items.find((i) => i.id === id);
  if (!confirm(`Delete “${item?.title}”? This cannot be undone.`)) return;
  pendingPatches.delete(id);
  clearTimeout(debounces.get(id));
  await api(`/api/items/${id}`, { method: "DELETE" });
  state.cache.delete(id);
  state.items = state.items.filter((i) => i.id !== id);
  for (const c of state.cache.values()) if (c.attachments) c.attachments = c.attachments.filter((a) => a !== id);
  state.panes.forEach((p) => p.id === id && (p.id = null));
  renderSidebar();
  renderPanes();
}

// ---------- navigation / panes ----------
function openItem(id, { split = false } = {}) {
  if (split) {
    if (state.panes.length < 2) state.panes.push({ id, mode: "split" });
    else state.panes[state.focused === 0 ? 1 : 0].id = id;
    state.focused = state.panes.findIndex((p) => p.id === id);
  } else {
    state.panes[state.focused].id = id;
  }
  syncHash();
  renderPanes();
  renderSidebar();
}

function toggleSplit() {
  if (state.panes.length > 1) {
    state.panes.splice(state.focused === 0 ? 1 : 0, 1);
    state.focused = 0;
  } else {
    state.panes.push({ id: state.panes[0].id, mode: "read" });
    state.focused = 1;
  }
  syncHash();
  renderPanes();
}

function closePane(idx) {
  if (state.panes.length > 1) {
    state.panes.splice(idx, 1);
    state.focused = 0;
  } else state.panes[0].id = null;
  syncHash();
  renderPanes();
  renderSidebar();
}

function syncHash() {
  const ids = state.panes.map((p) => p.id || "").join(",");
  const next = ids.replace(/,$/, "") ? `#/${ids}` : "#/";
  if (location.hash !== next) history.replaceState(null, "", next);
}

function readHash() {
  const ids = location.hash.replace(/^#\/?/, "").split(",").filter((x) => /^[a-f0-9]+$/.test(x));
  if (ids.length) state.panes = ids.slice(0, 2).map((id) => ({ id, mode: "split" }));
}

// ---------- sidebar ----------
function relTime(ts) {
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return "now";
  if (d < 3600) return `${Math.floor(d / 60)}m`;
  if (d < 86400) return `${Math.floor(d / 3600)}h`;
  if (d < 86400 * 7) return `${Math.floor(d / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function renderSidebar() {
  const list = $("#item-list");
  const items = state.items.filter((i) => state.filter === "all" || i.type === state.filter);
  $("#list-title").textContent = LABELS[state.filter];
  $("#list-count").textContent = items.length;
  const openIds = new Set(state.panes.map((p) => p.id));
  const row = (i) => `
    <li data-id="${i.id}" class="${openIds.has(i.id) ? "active" : ""}" title="Click to open · Shift-click to open in split">
      <span class="ic">${ICONS[i.type]}</span><span class="t">${esc(i.title)}</span><span class="d">${relTime(i.updatedAt)}</span>
      ${i.preview ? `<span class="p">${esc(i.preview)}</span>` : ""}
    </li>`;
  const pinned = items.filter((i) => i.pinned);
  const rest = items.filter((i) => !i.pinned);
  list.innerHTML =
    (pinned.length ? `<li class="section">Pinned</li>${pinned.map(row).join("")}<li class="section">Recent</li>` : "") +
    (rest.map(row).join("") || (pinned.length ? "" : `<li class="section">Nothing here yet</li>`));
  $$("#filters button").forEach((b) => b.classList.toggle("active", b.dataset.filter === state.filter));
  const ai = $("#ai-status");
  ai.classList.toggle("on", state.ai.configured);
  ai.textContent = state.ai.configured ? "AI ready" : "AI offline";
  ai.title = state.ai.configured ? `Model: ${state.ai.model}` : "Run `ant auth login` or set ANTHROPIC_API_KEY, then restart";
}

// ---------- pane rendering ----------
async function renderPanes() {
  const host = $("#panes");
  host.innerHTML = "";
  for (const [idx, pane] of state.panes.entries()) {
    const el = document.createElement("section");
    el.className = `pane${idx === state.focused && state.panes.length > 1 ? " focused" : ""}`;
    el.dataset.idx = idx;
    el.addEventListener("mousedown", () => {
      if (state.focused !== idx) {
        state.focused = idx;
        $$(".pane").forEach((p) => p.classList.toggle("focused", +p.dataset.idx === idx && state.panes.length > 1));
      }
    });
    host.appendChild(el);
    await renderPane(el, pane, idx);
  }
}

async function rerenderItem(id, exceptIdx = -1) {
  for (const [idx, pane] of state.panes.entries()) {
    if (pane.id === id && idx !== exceptIdx) {
      const el = $(`.pane[data-idx="${idx}"]`);
      if (el) await renderPane(el, pane, idx);
    }
  }
}

async function renderPane(el, pane, idx) {
  if (!pane.id) {
    el.innerHTML = `<div class="pane-bar"><span class="type">Loom</span><span style="flex:1"></span>${
      state.panes.length > 1 ? `<button class="icon-btn" data-act="close" title="Close pane">✕</button>` : ""
    }</div><div class="pane-body">${emptyState()}</div>`;
    bindBar(el, null, idx);
    $$("[data-new]", el).forEach((b) => b.addEventListener("click", () => createItem(b.dataset.new)));
    return;
  }
  let item;
  try {
    item = await getItem(pane.id);
  } catch {
    pane.id = null;
    return renderPane(el, pane, idx);
  }
  const modeSeg =
    item.type === "doc"
      ? `<span class="seg">${["edit", "split", "read"].map((m) => `<button data-mode="${m}" class="${pane.mode === m ? "on" : ""}">${m[0].toUpperCase() + m.slice(1)}</button>`).join("")}</span>`
      : "";
  el.innerHTML = `
    <div class="pane-bar">
      <span class="type">${ICONS[item.type]}</span>
      <input class="title-input" value="${esc(item.title)}" aria-label="Title" ${item.type === "channel" ? 'placeholder="channel-name"' : ""}>
      ${modeSeg}
      <span class="pane-actions">
        ${item.type !== "chat" ? `<button class="icon-btn" data-act="ask" title="Ask AI about this">✦</button>` : ""}
        <button class="icon-btn" data-act="pin" title="${item.pinned ? "Unpin" : "Pin"}">${item.pinned ? "★" : "☆"}</button>
        <button class="icon-btn" data-act="split" title="Toggle split (Ctrl/⌘ \\)">◫</button>
        <button class="icon-btn" data-act="delete" title="Delete">🗑</button>
        <button class="icon-btn" data-act="close" title="Close">✕</button>
      </span>
    </div>
    <div class="pane-body"></div>`;
  bindBar(el, item, idx);
  const body = $(".pane-body", el);
  ({ doc: renderDoc, pdf: renderPdf, chat: renderChat, channel: renderChannel, tasks: renderTasks })[item.type](body, item, pane, idx);
}

function emptyState() {
  return `<div class="empty">
    <h2>Nothing open</h2>
    <div>Pick something from the sidebar or create something new.</div>
    <div style="display:flex;gap:6px;justify-content:center;flex-wrap:wrap;margin-top:6px">
      <button class="ghost" data-new="doc">✎ Doc</button><button class="ghost" data-new="chat">✦ AI chat</button>
      <button class="ghost" data-new="tasks">☑ Tasks</button><button class="ghost" data-new="channel"># Channel</button>
    </div>
    <div class="shortcuts">
      <kbd>Ctrl/⌘ K</kbd><span>Search & commands</span>
      <kbd>Ctrl/⌘ \\</kbd><span>Split view</span>
      <kbd>Alt N</kbd><span>New item</span>
      <kbd>Shift-click</kbd><span>Open in other pane</span>
    </div></div>`;
}

function bindBar(el, item, idx) {
  const title = $(".title-input", el);
  if (title && item) {
    title.addEventListener("input", () => {
      let v = title.value;
      if (item.type === "channel") v = v.toLowerCase().replace(/\s+/g, "-");
      patchItem(item.id, { title: v || "Untitled" });
    });
    title.addEventListener("keydown", (e) => e.key === "Enter" && (e.preventDefault(), $(".pane-body textarea, .pane-body input", el)?.focus()));
  }
  $$("[data-mode]", el).forEach((b) =>
    b.addEventListener("click", () => {
      state.panes[idx].mode = b.dataset.mode;
      renderPane(el, state.panes[idx], idx);
    }),
  );
  $$("[data-act]", el).forEach((b) =>
    b.addEventListener("click", async () => {
      const act = b.dataset.act;
      if (act === "close") closePane(idx);
      if (act === "split") toggleSplit();
      if (act === "delete") deleteItem(item.id);
      if (act === "pin") {
        patchItem(item.id, { pinned: !item.pinned }, 0);
        renderPane(el, state.panes[idx], idx);
      }
      if (act === "ask") askAbout(item);
    }),
  );
}

async function askAbout(item) {
  const chat = await api("/api/items", { method: "POST", body: { type: "chat", attachments: [item.id], title: "New chat" } });
  state.cache.set(chat.id, chat);
  upsertSummary(chat);
  openItem(chat.id, { split: true });
}

// ---------- doc ----------
function hasTitle(t) {
  const l = t.toLowerCase();
  return state.items.some((i) => i.title.toLowerCase() === l);
}

async function openWikilink(title) {
  const found = state.items.find((i) => i.title.toLowerCase() === title.toLowerCase());
  if (found) return openItem(found.id, { split: state.panes.length > 1 });
  const item = await api("/api/items", { method: "POST", body: { type: "doc", title, content: `# ${title}\n\n` } });
  state.cache.set(item.id, item);
  upsertSummary(item);
  openItem(item.id, { split: state.panes.length > 1 });
}

function renderDoc(body, item, pane, idx) {
  body.innerHTML = `<div class="doc mode-${pane.mode}">
      <textarea spellcheck="true" placeholder="Start writing… Markdown supported. Link pages with [[Title]]."></textarea>
      <div class="preview"><div class="md"></div><div class="backlinks"></div></div>
    </div>`;
  const ta = $("textarea", body);
  const md = $(".md", body);
  ta.value = item.content || "";
  const draw = () => (md.innerHTML = renderMarkdown(ta.value, { hasTitle }) || `<p style="color:var(--muted)">Empty document</p>`);
  draw();
  ta.addEventListener("input", () => {
    draw();
    patchItem(item.id, { content: ta.value });
    clearTimeout(ta._sync);
    ta._sync = setTimeout(() => rerenderItem(item.id, idx), 600);
  });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      e.preventDefault();
      ta.setRangeText("  ", ta.selectionStart, ta.selectionEnd, "end");
      ta.dispatchEvent(new Event("input"));
    }
  });
  md.addEventListener("click", (e) => {
    const link = e.target.closest("[data-wikilink]");
    if (link) {
      e.preventDefault();
      openWikilink(link.dataset.wikilink);
    }
    const cb = e.target.closest("[data-check]");
    if (cb) {
      ta.value = toggleCheckbox(ta.value, +cb.dataset.check);
      ta.dispatchEvent(new Event("input"));
    }
  });
  // Backlinks (fresh fetch, since other docs may have changed).
  api(`/api/items/${item.id}`).then((full) => {
    const bl = $(".backlinks", body);
    if (bl && full.backlinks?.length)
      bl.innerHTML = `Linked from: ${full.backlinks.map((b) => `<a href="#" data-open="${b.id}">${esc(b.title)}</a>`).join("")}`;
    $$("[data-open]", bl).forEach((a) => a.addEventListener("click", (e) => (e.preventDefault(), openItem(a.dataset.open))));
  });
}

// ---------- pdf ----------
function renderPdf(body, item) {
  const kb = item.size ? `${Math.max(1, Math.round(item.size / 1024))} KB` : "";
  body.innerHTML = `<div class="pdf">
    <iframe src="/files/${item.file}#view=FitH" title="${esc(item.title)}"></iframe>
    <aside>
      <h4>Details</h4>
      <div class="meta">${esc(item.fileName || "")}<br>${kb} · imported ${new Date(item.createdAt).toLocaleDateString()}<br>
        ${item.extractedText ? `${item.extractedText.split(/\s+/).length.toLocaleString()} words indexed for search` : "No extractable text (scanned?) — AI can still read it"}</div>
      <h4>Notes</h4>
      <textarea placeholder="Notes about this PDF…"></textarea>
      <div class="actions"><button class="primary" data-ask>✦ Ask AI about this PDF</button>
        <a class="ghost" href="/files/${item.file}" download="${esc(item.fileName || "document.pdf")}" style="display:inline-block;margin-top:6px">⇩ Download</a></div>
    </aside></div>`;
  const ta = $("textarea", body);
  ta.value = item.content || "";
  ta.addEventListener("input", () => patchItem(item.id, { content: ta.value }));
  $("[data-ask]", body).addEventListener("click", () => askAbout(item));
}

// ---------- shared thread ----------
function msgHtml(m, { ai }) {
  const who = m.role === "user" ? state.settings.displayName : m.role === "assistant" ? "Claude" : m.author;
  const time = new Date(m.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const cls = m.role === "user" ? "user" : "";
  const content = ai && m.role === "assistant" ? `<div class="bubble md">${renderMarkdown(m.text)}</div>` : `<div class="bubble ${ai ? "" : "md"}">${ai ? esc(m.text) : renderMarkdown(m.text)}</div>`;
  return `<div class="msg ${cls}${m.error ? " error" : ""}" data-mid="${m.id}"><div class="who">${esc(who)}<time>${time}</time></div>${content}</div>`;
}

function autoGrow(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
}

// ---------- chat ----------
function renderChat(body, item, pane, idx) {
  const streaming = state.streams.has(item.id);
  const suggestions = item.attachments?.length
    ? ["Summarize the attached items", "What are the key takeaways?", "List open questions and action items", "Explain this like I'm new to the topic"]
    : ["Help me plan my week", "Draft an outline for a project brief", "Explain a concept simply", "Brainstorm names for a product"];
  body.innerHTML = `<div class="thread">
    <div class="messages">${
      item.messages.length
        ? item.messages.map((m) => msgHtml(m, { ai: true })).join("")
        : `<div class="suggestions">${suggestions.map((s) => `<button data-suggest="${esc(s)}">${esc(s)}</button>`).join("")}</div>`
    }</div>
    <div class="composer"><div class="composer-inner">
      <textarea rows="1" placeholder="${state.ai.configured ? "Ask anything…  (Enter to send, Shift+Enter for newline)" : "AI not configured — run `ant auth login` or set ANTHROPIC_API_KEY, then restart Loom"}"></textarea>
      <div class="row">
        ${(item.attachments || [])
          .map((a) => {
            const it = state.items.find((i) => i.id === a);
            return it ? `<span class="chip">${ICONS[it.type]} ${esc(it.title)}<button data-detach="${a}" title="Remove">✕</button></span>` : "";
          })
          .join("")}
        <button class="attach-btn" data-attach>＋ Add context</button>
        <span class="spacer"></span>
        <button class="primary" data-send>${streaming ? "■ Stop" : "Send ↵"}</button>
      </div>
    </div></div></div>`;
  const ta = $("textarea", body);
  const list = $(".messages", body);
  list.scrollTop = list.scrollHeight;
  ta.addEventListener("input", () => autoGrow(ta));
  const go = () => {
    if (state.streams.has(item.id)) return state.streams.get(item.id).abort();
    const text = ta.value.trim();
    if (text) sendChat(item, text);
  };
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    }
  });
  $("[data-send]", body).addEventListener("click", go);
  $$("[data-suggest]", body).forEach((b) => b.addEventListener("click", () => sendChat(item, b.dataset.suggest)));
  $$("[data-detach]", body).forEach((b) =>
    b.addEventListener("click", () => {
      patchItem(item.id, { attachments: item.attachments.filter((a) => a !== b.dataset.detach) }, 0);
      rerenderItem(item.id);
    }),
  );
  $("[data-attach]", body).addEventListener("click", () => pickAttachments(item));
}

function pickAttachments(chat) {
  const chosen = new Set(chat.attachments || []);
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  const candidates = state.items.filter((i) => i.type !== "chat");
  overlay.innerHTML = `<div class="modal"><h3>Add context</h3>
    <input class="field" placeholder="Filter…" style="width:100%;margin-bottom:8px">
    <ul class="picker-list">${candidates
      .map((i) => `<li data-id="${i.id}" class="${chosen.has(i.id) ? "on" : ""}"><span>${ICONS[i.type]}</span><span>${esc(i.title)}</span></li>`)
      .join("") || "<li>No items yet</li>"}</ul>
    <div class="btns"><button class="ghost" data-cancel>Cancel</button><button class="primary" data-ok>Done</button></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  $("input", overlay).focus();
  $("input", overlay).addEventListener("input", (e) => {
    const q = e.target.value.toLowerCase();
    $$("li[data-id]", overlay).forEach((li) => (li.hidden = !li.textContent.toLowerCase().includes(q)));
  });
  $$("li[data-id]", overlay).forEach((li) =>
    li.addEventListener("click", () => {
      chosen.has(li.dataset.id) ? chosen.delete(li.dataset.id) : chosen.add(li.dataset.id);
      li.classList.toggle("on");
    }),
  );
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  $("[data-cancel]", overlay).addEventListener("click", close);
  $("[data-ok]", overlay).addEventListener("click", () => {
    patchItem(chat.id, { attachments: [...chosen] }, 0);
    close();
    rerenderItem(chat.id);
  });
}

async function sendChat(chat, text) {
  const controller = new AbortController();
  state.streams.set(chat.id, controller);
  const assistant = { id: "pending", role: "assistant", text: "", at: Date.now() };
  chat.messages.push({ id: "pending-user", role: "user", text, at: Date.now() }, assistant);
  await rerenderItem(chat.id);
  const bubbles = () => $$(`.pane .msg[data-mid="pending"] .bubble`);
  bubbles().forEach((b) => b.classList.add("typing"));
  try {
    const res = await fetch(`/api/items/${chat.id}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let done = null;
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const chunk = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const event = chunk.match(/^event: (.*)$/m)?.[1];
        const data = JSON.parse(chunk.match(/^data: (.*)$/m)?.[1] || "null");
        if (event === "delta") {
          assistant.text += data.text;
          bubbles().forEach((b) => (b.innerHTML = renderMarkdown(assistant.text)));
          $$(".pane .messages").forEach((m) => (m.scrollTop = m.scrollHeight));
        } else if (event === "done") done = data;
      }
    }
    if (done) Object.assign(assistant, done);
  } catch (e) {
    if (e.name !== "AbortError") {
      assistant.text += `\n\n⚠️ ${e.message}`;
      assistant.error = true;
    }
  } finally {
    state.streams.delete(chat.id);
  }
  // Reload canonical state (server persisted user + assistant messages and maybe a new title).
  const fresh = await getItem(chat.id, true);
  upsertSummary(fresh);
  await rerenderItem(chat.id);
  $$(`.pane-bar .title-input`).forEach((t) => {
    const p = state.panes[+t.closest(".pane").dataset.idx];
    if (p?.id === chat.id && document.activeElement !== t) t.value = fresh.title;
  });
}

// ---------- channel ----------
function renderChannel(body, item) {
  body.innerHTML = `<div class="thread">
    <div class="messages">${item.messages.map((m) => msgHtml(m, { ai: false })).join("") || `<div class="empty">No messages yet</div>`}</div>
    <div class="composer"><div class="composer-inner">
      <textarea rows="1" placeholder="Message #${esc(item.title)}  (Markdown supported)"></textarea>
      <div class="row"><span class="spacer"></span><button class="primary" data-send>Send ↵</button></div>
    </div></div></div>`;
  const ta = $("textarea", body);
  const list = $(".messages", body);
  list.scrollTop = list.scrollHeight;
  ta.addEventListener("input", () => autoGrow(ta));
  const go = async () => {
    const text = ta.value.trim();
    if (!text) return;
    ta.value = "";
    const msg = await api(`/api/items/${item.id}/messages`, { method: "POST", body: { text } });
    item.messages.push(msg);
    item.updatedAt = msg.at;
    upsertSummary(item);
    await rerenderItem(item.id);
    $$(".pane").forEach((p) => state.panes[+p.dataset.idx]?.id === item.id && $("textarea", p)?.focus());
  };
  ta.addEventListener("keydown", (e) => e.key === "Enter" && !e.shiftKey && !e.isComposing && (e.preventDefault(), go()));
  $("[data-send]", body).addEventListener("click", go);
}

// ---------- tasks ----------
function renderTasks(body, item, pane, idx) {
  const tasks = item.tasks;
  const done = tasks.filter((t) => t.done).length;
  const today = new Date().toISOString().slice(0, 10);
  const sorted = [...tasks].sort((a, b) => a.done - b.done);
  body.innerHTML = `<div class="tasks">
    <form class="task-add"><input type="text" placeholder="Add a task and press Enter…" aria-label="New task"><input type="date" aria-label="Due date"><button class="primary">Add</button></form>
    <div class="task-progress"><div style="width:${tasks.length ? (done / tasks.length) * 100 : 0}%"></div></div>
    <div>${sorted
      .map(
        (t) => `<div class="task ${t.done ? "done" : ""}" data-tid="${t.id}">
        <input type="checkbox" ${t.done ? "checked" : ""} aria-label="Done">
        <input type="text" value="${esc(t.text)}" aria-label="Task">
        <input type="date" value="${t.due || ""}" class="${t.due && t.due < today && !t.done ? "due-late" : ""}" aria-label="Due">
        <button class="icon-btn" data-del title="Delete">✕</button></div>`,
      )
      .join("") || `<p style="color:var(--muted)">No tasks yet.</p>`}</div>
    <p style="color:var(--muted);font-size:12px;margin-top:16px">${done} of ${tasks.length} done</p></div>`;
  const commit = (rerender = true) => {
    patchItem(item.id, { tasks: item.tasks }, 250);
    if (rerender) {
      renderPane($(`.pane[data-idx="${idx}"]`), pane, idx);
      rerenderItem(item.id, idx);
    }
  };
  $("form", body).addEventListener("submit", (e) => {
    e.preventDefault();
    const [text, due] = $$("form input", body);
    if (!text.value.trim()) return;
    item.tasks.push({ id: Math.random().toString(16).slice(2), text: text.value.trim(), done: false, due: due.value });
    commit();
    setTimeout(() => $(`.pane[data-idx="${idx}"] .task-add input`)?.focus(), 20);
  });
  $$(".task", body).forEach((row) => {
    const t = item.tasks.find((x) => x.id === row.dataset.tid);
    const [cb, text, due] = $$("input", row);
    cb.addEventListener("change", () => ((t.done = cb.checked), commit()));
    text.addEventListener("input", () => ((t.text = text.value), commit(false)));
    due.addEventListener("change", () => ((t.due = due.value), commit()));
    $("[data-del]", row).addEventListener("click", () => {
      item.tasks = item.tasks.filter((x) => x !== t);
      commit();
    });
  });
}

// ---------- command palette ----------
const COMMANDS = [
  { title: "New document", icon: "✎", run: () => createItem("doc") },
  { title: "New AI chat", icon: "✦", run: () => createItem("chat") },
  { title: "New channel", icon: "#", run: () => createItem("channel") },
  { title: "New task list", icon: "☑", run: () => createItem("tasks") },
  { title: "Import PDF", icon: "▤", run: () => $("#upload-input").click() },
  { title: "Toggle split view", icon: "◫", run: toggleSplit },
  { title: "Toggle dark mode", icon: "◐", run: toggleTheme },
  { title: "Settings", icon: "⚙", run: openSettings },
  ...Object.entries(LABELS).map(([k, v]) => ({ title: `Show ${v}`, icon: "▦", run: () => setFilter(k) })),
];

let paletteSel = 0;
let paletteResults = [];
let searchSeq = 0;

function openPalette() {
  $("#palette").hidden = false;
  const input = $("#palette-input");
  input.value = "";
  input.focus();
  updatePalette();
}
function closePalette() {
  $("#palette").hidden = true;
}

function highlight(text, q) {
  const t = esc(text);
  const terms = q.trim().split(/\s+/).filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return terms.length ? t.replace(new RegExp(`(${terms.map(esc).join("|")})`, "gi"), "<mark>$1</mark>") : t;
}

async function updatePalette() {
  const q = $("#palette-input").value.trim();
  const ql = q.toLowerCase();
  const seq = ++searchSeq;
  const cmds = COMMANDS.filter((c) => !q || c.title.toLowerCase().includes(ql)).map((c) => ({ ...c, kind: "Command" }));
  let items;
  if (!q) items = state.items.slice(0, 8).map((i) => ({ ...i, kind: "Recent" }));
  else {
    items = state.items.filter((i) => i.title.toLowerCase().includes(ql)).map((i) => ({ ...i, kind: i.type }));
    drawPalette([...items, ...cmds], q);
    const remote = await api(`/api/search?q=${encodeURIComponent(q)}`).catch(() => []);
    if (seq !== searchSeq) return;
    const seen = new Set(items.map((i) => i.id));
    items = [...items, ...remote.filter((r) => !seen.has(r.id)).map((r) => ({ ...r, kind: r.type }))];
    items = items.map((i) => ({ ...i, snippet: remote.find((r) => r.id === i.id)?.snippet }));
  }
  drawPalette(q ? [...items, ...cmds] : [...cmds.slice(0, 5), ...items], q);
}

function drawPalette(results, q) {
  paletteResults = results;
  paletteSel = Math.min(paletteSel, Math.max(0, results.length - 1));
  $("#palette-results").innerHTML =
    results
      .map(
        (r, i) => `<li data-i="${i}" class="${i === paletteSel ? "sel" : ""}"><span>${r.icon || ICONS[r.type]}</span><span>${highlight(r.title, q)}</span><span class="k">${esc(r.kind)}</span>${
          r.snippet ? `<span class="s">${highlight(r.snippet, q)}</span>` : ""
        }</li>`,
      )
      .join("") || `<li><span></span><span style="color:var(--muted)">No results for “${esc(q)}” — press ↵ to create a doc with that title</span></li>`;
  $$("#palette-results li[data-i]").forEach((li) => li.addEventListener("click", (e) => runPalette(+li.dataset.i, e.shiftKey)));
}

function runPalette(i, split) {
  const r = paletteResults[i];
  const q = $("#palette-input").value.trim();
  closePalette();
  if (!r) return q && createItem("doc", { title: q, content: `# ${q}\n\n` });
  if (r.run) r.run();
  else openItem(r.id, { split });
}

// ---------- misc UI ----------
function setFilter(f) {
  state.filter = f;
  renderSidebar();
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("loom-theme", next);
}

function openSettings() {
  const overlay = document.createElement("div");
  overlay.className = "overlay";
  overlay.innerHTML = `<div class="modal"><h3>Settings</h3>
    <label>Display name (used in channels)</label><input class="field" name="displayName" value="${esc(state.settings.displayName)}">
    <label>AI</label><div style="font-size:13px">${
      state.ai.configured
        ? `Connected · model <code>${esc(state.ai.model)}</code>`
        : "Not configured. Run <code>ant auth login</code> (or set <code>ANTHROPIC_API_KEY</code>) and restart Loom."
    }</div>
    <label>Data</label><div style="font-size:13px;color:var(--muted)">Everything is stored locally in <code>workspace/data/</code>.</div>
    <div class="btns"><button class="ghost" data-cancel>Cancel</button><button class="primary" data-ok>Save</button></div></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.addEventListener("click", (e) => e.target === overlay && close());
  $("[data-cancel]", overlay).addEventListener("click", close);
  $("[data-ok]", overlay).addEventListener("click", async () => {
    state.settings = await api("/api/settings", { method: "PATCH", body: { displayName: $("input", overlay).value } });
    close();
    toast("Settings saved");
    renderPanes();
  });
}

let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2400);
}

// ---------- wiring ----------
function bindGlobal() {
  $("#open-palette").addEventListener("click", openPalette);
  $("#theme-toggle").addEventListener("click", toggleTheme);
  $("#settings-btn").addEventListener("click", openSettings);
  $("#new-btn").addEventListener("click", () => ($("#new-menu").hidden = false));
  $("#new-menu").addEventListener("click", (e) => {
    const b = e.target.closest("[data-new]");
    $("#new-menu").hidden = true;
    if (b) createItem(b.dataset.new);
  });
  $("#upload-input").addEventListener("change", (e) => {
    uploadFiles([...e.target.files]);
    e.target.value = "";
  });
  $$("#filters button").forEach((b) => b.addEventListener("click", () => setFilter(b.dataset.filter)));
  $("#item-list").addEventListener("click", (e) => {
    const li = e.target.closest("li[data-id]");
    if (li) openItem(li.dataset.id, { split: e.shiftKey });
  });
  $("#palette").addEventListener("click", (e) => e.target.id === "palette" && closePalette());
  $("#palette-input").addEventListener("input", () => {
    paletteSel = 0;
    updatePalette();
  });
  $("#palette-input").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = paletteResults.length;
      if (!n) return;
      paletteSel = (paletteSel + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      $$("#palette-results li").forEach((li, i) => li.classList.toggle("sel", i === paletteSel));
      $("#palette-results li.sel")?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      runPalette(paletteSel, e.shiftKey);
    }
  });

  document.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      $("#palette").hidden ? openPalette() : closePalette();
    } else if (mod && e.key === "\\") {
      e.preventDefault();
      toggleSplit();
    } else if (e.altKey && e.code === "KeyN") {
      e.preventDefault();
      $("#new-menu").hidden = false;
    } else if (e.key === "Escape") {
      closePalette();
      $("#new-menu").hidden = true;
      $$("body > .overlay:not(#palette):not(#new-menu)").forEach((o) => o.remove());
    }
  });

  // Drag & drop PDF import
  let depth = 0;
  const dz = $("#drop-zone");
  window.addEventListener("dragenter", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    depth++;
    dz.hidden = false;
  });
  window.addEventListener("dragleave", () => {
    depth = Math.max(0, depth - 1);
    if (!depth) dz.hidden = true;
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    depth = 0;
    dz.hidden = true;
    if (e.dataTransfer.files.length) uploadFiles([...e.dataTransfer.files]);
  });

  window.addEventListener("hashchange", () => {
    readHash();
    renderPanes();
    renderSidebar();
  });
  // Flush pending saves if the tab closes.
  window.addEventListener("beforeunload", () => {
    for (const id of [...pendingPatches.keys()]) flushPatch(id, true);
  });
  setInterval(() => renderSidebar(), 60_000);
}

// ---------- boot ----------
(async function boot() {
  const theme = localStorage.getItem("loom-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
  bindGlobal();
  await loadState();
  readHash();
  if (!state.panes.some((p) => p.id)) {
    const first = state.items.find((i) => i.pinned) || state.items[0];
    if (first) state.panes[0].id = first.id;
  }
  syncHash();
  await renderPanes();
  renderSidebar();
})();
