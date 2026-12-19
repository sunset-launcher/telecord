# Telecord

A fast, lightweight desktop **Telegram client** crafted with a **Discord Visual Refresh (2025/2026)** interface — powered by **Rust**, **Tauri v2**, **grammers-client (MTProto)**, and **SQLite**.

---

## Features

- **Discord Visual Refresh UI**
  - Authentic 4-theme palette: **Dark**, **Ash (Classic)**, **Onyx (OLED)**, and **Light**, plus live panel color pickers, 3 UI density presets (*Compact*, *Default*, *Spacious*), resizable channel sidebar, and a live **Custom CSS** editor.
  - Telegram chats, folders, channels, and forum topics mapped cleanly into Discord's left server rail, channel list, flat message stream, and right member/profile sidebar.
  - Expandable server folders, Discord-style user popouts with status bubbles, smooth slide transitions, Quick Switcher (`Ctrl + K`), in-chat search drawer, pinned messages popover, and a 60fps scrubbable voice player.
- **Anti-Delete & Edit History (MessageLogger / AyuGram style)**
  - Incoming and outgoing messages are cached locally in SQLite (`cache.db`, WAL mode).
  - When Telegram dispatches `Update::MessageDeleted`, Telecord keeps the message visible with a subtle crimson highlight and an inline `(deleted)` tag instead of erasing it.
  - When `Update::MessageEdited` arrives, previous versions are stored in `edits_json` and can be expanded inline by clicking `(edited)`.
  - Dedicated **Inbox** popover in the top bar collects all caught deletions and edit logs across chats.
- **Ghost Mode**
  - Suppresses automatic read receipts, typing indicators, and online status updates.
  - Adds a manual **Mark as Read** button to the chat header when Ghost Mode is enabled.
- **Multi-language Support (i18n)**
  - Built-in live localization without reload: **English**, **Русский**, **Українська**, **Deutsch**, and **Español** (*Settings → Language*).

---

## Architecture

```text
telecord/
├── crates/telecord-core/     # Pure Rust MTProto + SQLite engine (zero WebKit dependency)
│   └── src/
│       ├── db.rs             # SQLite WAL cache (messages, deleted vault, edit history, config)
│       ├── tg.rs             # grammers-client 0.12 MTProto session, auth & live update stream
│       └── models.rs         # Shared serializable DTOs & events
├── src-tauri/                # Thin Tauri v2 desktop wrapper (IPC commands + event bridge)
├── frontend/                 # Zero-bundler HTML/CSS/ES Modules Discord UI + i18n
└── .github/workflows/        # Automated Linux (AppImage/deb) & Windows (exe/msi) CI builds
```

---

## Building

### Option 1: GitHub Actions (Recommended)
Push to `main` or trigger **Actions → Build Telecord (Tauri v2)** manually. Ready-to-run artifacts are uploaded automatically:
- **Linux (`x86_64`):** `.AppImage`, `.deb`, and raw `telecord` binary
- **Windows (`x86_64`):** `.exe` (NSIS), `.msi`, and `telecord.exe`

### Option 2: Check Pure-Rust Core Locally (Works on musl / headless Linux without WebKitGTK)
```sh
cargo check -p telecord-core
```

### Option 3: Preview Frontend UI Locally
```sh
python3 -m http.server 4173 --directory frontend
# Open http://127.0.0.1:4173/
```

### Option 4: Full Local Tauri v2 Build
Requires Rust (`stable`), `tauri-cli` v2 (`cargo install tauri-cli --version "^2"`), and platform WebView deps (`libwebkit2gtk-4.1-dev` on Linux):
```sh
cargo tauri build
```

---

## Telegram Setup

1. Obtain your free **`api_id`** and **`api_hash`** from [my.telegram.org](https://my.telegram.org).
2. Launch Telecord and enter your **API ID**, **API Hash**, phone number, Telegram login code, and (if enabled) your 2FA cloud password.
3. Your MTProto session and local anti-delete SQLite cache are stored locally in your OS app data directory (`~/.local/share/telecord/` on Linux, `%LOCALAPPDATA%\telecord\` on Windows).

---

## License

See [LICENSE](./LICENSE).
