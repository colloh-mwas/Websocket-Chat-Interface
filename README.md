# ArchSync - Live RFC & Incident War Room

ArchSync is a real-time, local-first collaborative war room built on **Yjs** CRDTs. Teams can post architecture proposals, vote concurrently, track action checklists, co-edit Markdown specs character-by-character, simulate network partitions, and inspect live binary sync packets—all in one browser app backed by WebSockets and IndexedDB.

## Screenshots

### Decisions Tab
![Share Thoughts and Make Decisions](screenshots/Decisions-tab.png)

### General Notes Tab
![General Notes Section](screenshots/spec-notes.png)

### Tasks Tab
![Pending Tasks](screenshots/tasks-tab.png)

### Wire-log
![Network Logs](screenshots/wire-log.png)

## Features

- **`#decisions` (RFC Proposals & Concurrent Voting)**
  - Post proposals with an optional rationale, trade-off summary, or link.
  - Upvote/downvote backed by nested `Y.Map` voter sets so concurrent votes from multiple tabs or devices merge without overwriting each other.
  - Cycle proposal status between `proposed`, `accepted`, and `rejected`, with live consensus progress bars and automatic ranking by net score.
- **`#tasks` (Shared Action Checklist)**
  - Add tasks with `P0` / `P1` / `P2` priority levels, toggle completion, cycle priorities, and track overall checklist progress in real time.
- **`#spec-notes` (Collaborative `Y.Text` Document)**
  - Simultaneous multi-user editing that merges character-by-character while adjusting your cursor position on incoming remote deltas.
  - Built-in **Write / Preview** toggle with safe DOM-based Markdown rendering (headings, horizontal rules, blockquotes, fenced code blocks, bullet/numbered/task lists, inline code, bold, italic, strikethrough, and `http`/`https`/`mailto`/`#` links).
- **`#wire-log` (Live CRDT Packet Inspector)**
  - Real-time metrics for total packets, bytes transferred, offline queue count/size, and the 32-bit FNV-1a **State Vector (`SV`)** convergence hash.
  - Per-client clock chips (`clientID → clock`) and a rolling log (capped at 80 entries) tagged by direction: `OUT`, `IN`, `QUEUE`, `FLUSH`, `UNDO`, `IDB`, `PULSE`, and `SYNC`.
- **Presence, Real Names & Scoped Typing Indicators**
  - First-join modal prompts visitors for their real name or handle (no fake placeholder names). Skipping falls back to an honest device label such as `Chrome · Windows (#4821)`.
  - Awareness tracks active channel, OS/browser/viewport, join time, and **channel-scoped typing indicators** beside the **Post** button in `#decisions`, beside the **Add** button in `#tasks`, and in the `#spec-notes` footer.
- **Live Pulse Reactions & Ping**
  - Ephemeral awareness broadcasts for quick room reactions (`Agreed`, `Ship it`, `Blocker`, `Resolved`) and **Ping** notifications across connected devices (8-second freshness window).
- **True Offline Partitioning & Recovery**
  - Persists document state locally via `y-indexeddb`.
  - Disables cross-tab `BroadcastChannel` (`disableBc: true`) so clicking **Offline** isolates tabs honestly, queues local edits, and flushes/converges to the identical `SV` hash on reconnect.
- **Selective Per-Client Undo / Redo**
  - `Y.UndoManager` tracks only local board and spec edits (`local-board` and `local-textarea`, 500 ms capture timeout), so `Ctrl/Cmd+Z` reverts your own changes without undoing teammates' work.
- **Exports**
  - Download an **RFC Report** (`<room>-report.md`) or a **Full Snapshot** (`<room>-snapshot.json`) including the state vector hash, decisions, votes, tasks, and spec notes.

## Tech Stack

- **CRDT & Sync:** `yjs`, `y-websocket`, `y-indexeddb`
- **WebSocket Backend:** `@y/websocket-server`
- **Frontend:** Vanilla ES modules, HTML5, CSS custom properties (no framework required)
- **Icons & Fonts (CDN):** Bootstrap Icons `1.13.2`, Google Fonts (`Inter`, `JetBrains Mono`)

## Project Structure

`index.html` expects assets at `/src/style.css` and `/src/main.js`. If your files are still named `index_7.html` or `main_2.js`, rename them to match:

```text
archsync/
├── index.html
├── screenshots
├── src/
│   ├── main.js
│   └── style.css
└── package.json
```

## Getting Started

### 1. Install dependencies

Install the frontend CRDT libraries and a local dev server (such as Vite to resolve bare ES module imports), plus the Yjs WebSocket backend:

```bash
npm install yjs y-websocket y-indexeddb
npm install -D @y/websocket-server vite
```

### 2. Start the WebSocket server

For local testing on the same machine:

```bash
HOST=localhost PORT=1234 npx y-websocket
```

To test from a phone or another device on the same LAN, bind to all interfaces:

```bash
HOST=0.0.0.0 PORT=1234 npx y-websocket
```

### 3. Start the frontend

Run your dev server from the project root (for example, `npx vite --host` for LAN access):

```bash
npx vite --host
```

Open the printed URL in two browser tabs (or on a laptop and phone). Both clients automatically default to `?room=arch-demo-1` and sync through port `1234`. Click the room card in the sidebar to copy the invite URL, or click **Load sample war room** inside an empty channel to populate test data.

## URL Query Parameters

| Parameter | Default | Description |
| --- | --- | --- |
| `room` | `arch-demo-1` | Shared room / Yjs document name. Written to the URL automatically if omitted. |
| `ws` | `<ws\|wss>://<host>:1234` | Overrides the WebSocket endpoint (must start with `ws://` or `wss://`). Useful when tunneling or proxying TLS. |
| `name` | *(prompted)* | Pre-sets the user's display name (max 28 chars) and skips the first-join modal. |

Example:

```text
http://localhost:5173/?room=auth-rfc-42&name=David&ws=ws://localhost:1234
```

## Sync & Data Model

| Yjs Structure | Key | Purpose |
| --- | --- | --- |
| `Y.Map` | `proposals` | Decision entries (`id`, `title`, `summary`, `status`, `author`, `authorColor`, `createdAt`, `votesUp`, `votesDown`). |
| `Y.Map` | `tasks` | Action items (`id`, `text`, `priority`, `done`, `owner`, `ownerColor`, `createdAt`). |
| `Y.Text` | `spec` | Shared Markdown notes document merged character-by-character. |

### Client Storage Keys

| Storage | Key | Purpose |
| --- | --- | --- |
| `sessionStorage` | `archsync:voterId` | Per-tab voter ID so two tabs in the same browser can vote independently. |
| `sessionStorage` | `archsync:deviceName` | Per-tab display name override. |
| `localStorage` | `archsync:defaultName` | Remembers the user's display name across visits/reloads. |
| `IndexedDB` | `<roomName>` | Persists the local Yjs document snapshot via `y-indexeddb`. |

### Typing & State Digest Timings

- **Typing awareness:** Clears after **2,200 ms** of inactivity (or immediately on blur/submit). Remote indicators expire after **2,800 ms**.
- **State vector (`SV`) hash:** Canonicalized by sorting `clientID:clock` pairs and hashing with FNV-1a (8-character uppercase hex).

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl/Cmd + Z` | Undo your last local change (outside composer inputs) |
| `Ctrl/Cmd + Shift + Z` or `Ctrl/Cmd + Y` | Redo your last undone change |
| `Esc` | Close Devices popover, Export menu, or mobile sidebar drawer |

## Troubleshooting

- **Stuck on `Connecting` or `Disconnected`:**
  - Verify `y-websocket` is running and listening on port `1234` (use `HOST=0.0.0.0` for LAN/mobile testing).
  - Open DevTools Console to verify there are no missing DOM element errors or 404s for `/src/style.css` / `/src/main.js`.
  - If serving the frontend over `https://`, the app automatically switches to `wss://`. Point `?ws=wss://...` at a TLS-terminated WebSocket endpoint rather than a plain `ws://` port.
- **Changes lost after server restart:**
  - `@y/websocket-server` keeps rooms **in memory by default**. Configure persistence programmatically using `setPersistence` from `@y/websocket-server/utils` (`bindState` and `writeState`), or swap in a production backend such as YHub or Hocuspocus.