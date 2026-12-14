# Loom: a local-first AI workspace

Loom is a self-hosted workspace in the spirit of all-in-one AI productivity apps. It puts documents, PDFs, AI chat, channels and task lists in one window, with split panes and a command palette. Everything runs on your machine, and your data stays in `workspace/data/`.

## Quick start

```bash
cd workspace
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=...   (only needed for AI chat)
npm start             # → http://127.0.0.1:4321
```

Requires Node 20 or later. Without credentials, everything except AI chat still works.

## Features

| Area | What it does |
|---|---|
| **Docs** | Markdown editor with Edit / Split / Read modes. `[[Wiki links]]` create pages when clicked, backlinks appear under each doc, and you can tick checkboxes in the preview. |
| **PDFs** | Import with the button or by dragging onto the window. They open in the browser's PDF viewer, with a notes panel next to them. Text is extracted so search can find it. |
| **AI chat** | Streams answers from Claude (`claude-opus-5-5` by default). You can attach any doc, PDF, task list or channel as context; PDFs are sent as real document blocks. **✦ Ask AI** on any item opens a chat in a split pane with that item attached. |
| **Channels** | Local message threads with Markdown, posted under your display name. |
| **Tasks** | Checklists with due dates, overdue highlighting and a progress bar. |
| **Search** | Full-text search over titles, docs, PDF text, messages and tasks. |
| **Layout** | Two-pane split view, pinned items, type filters, dark mode, and URL hashes so a layout survives a reload. |

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `Ctrl/⌘ K` | Command palette: search everything and run commands |
| `Shift + Enter` (in palette) | Open the result in the other pane |
| `Ctrl/⌘ \` | Toggle split view |
| `Alt N` | New item menu |
| `Shift`-click a sidebar item | Open it in the other pane |
| `Esc` | Close overlays |

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `4321` | HTTP port |
| `HOST` | `127.0.0.1` | Bind address (kept local by default) |
| `LOOM_DATA_DIR` | `./data` | Where `db.json` and uploaded files are kept |
| `LOOM_MODEL` | `claude-opus-5-5` | Model for AI chat |

AI chat uses adaptive thinking at `medium` effort. It also turns on server-side fallbacks, so if a request is declined it is retried on a suitable model.

## Architecture

- `server.js`: a dependency-free Node HTTP server with a JSON REST API, SSE streaming for chat, PDF text extraction, and atomic writes to `data/db.json`.
- `public/`: a vanilla JS single-page app (`app.js`), a small HTML-escaping Markdown renderer (`markdown.js`), and `styles.css`. There is no build step.
- `test/`: API and Markdown tests (`npm test`).

### API

```
GET    /api/state                 items (summaries), settings, AI status
GET    /api/search?q=             full-text search
POST   /api/items                 {type: doc|chat|channel|tasks, title?, content?, attachments?}
GET    /api/items/:id             full item + backlinks
PATCH  /api/items/:id             {title?, content?, pinned?, tasks?, attachments?}
DELETE /api/items/:id
POST   /api/items/:id/messages    channel message {text}
POST   /api/items/:id/chat        AI chat turn {text} → text/event-stream
POST   /api/upload                raw PDF body, X-Filename header
PATCH  /api/settings              {displayName}
```
