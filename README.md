# Telecord

Десктопный Telegram-клиент в дизайне **Discord Visual Refresh (2025/2026)** на **Rust + Tauri v2 + `grammers-client` + SQLite**.

## Фичи
- **Discord Visual Refresh UI** (4 темы: `Dark`, `Ash`, `Onyx OLED`, `Light`, живые пипетки панелей, ресайз сайдбара, `Ctrl+K`, мини-профили, слайд-анимации, Custom CSS).
- **Анти-удаление (AyuGram / MessageLogger):** все входящие и исходящие сообщения кэшируются в локальный SQLite (`~/.local/share/telecord/cache.db`). При `Update::MessageDeleted` сообщение остаётся на месте с аккуратной красной подсветкой и тегом `(удалено)`.
- **История редактирований:** сохраняет все предыдущие версии при `Update::MessageEdited`.
- **Ghost Mode:** скрытие автопрочтения, «печатает...» и онлайн-статуса, с кнопкой ручного прочтения в шапке.

## Структура проекта
- `crates/telecord-core` — чистое Rust-ядро (`grammers-client 0.12` + `rusqlite` bundled SQLite). Проверяется локально на любой ОС (включая Gentoo musl без WebKitGTK): `cargo check -p telecord-core`.
- `src-tauri` — обёртка Tauri v2 с IPC-командами и стримингом живых событий в `frontend/`.
- `frontend/` — чистый HTML/CSS/ES Modules без Node.js/сборщиков.
- `.github/workflows/build.yml` — автоматическая сборка `.AppImage`, `.deb`, бинарника Linux и `.exe`/`.msi` под Windows в GitHub Actions.

## Как собрать через GitHub Actions
1. Запушь содержимое папки `telecord/` в свой репозиторий GitHub.
2. Открой вкладку **Actions → Build Telecord (Tauri v2)** (запустится сама на `push` или вручную кнопкой *Run workflow*).
3. Скачай готовый `.AppImage` / бинарник из **Artifacts**.

## Как войти в Telegram
1. Получи бесплатные `api_id` и `api_hash` на [my.telegram.org](https://my.telegram.org).
2. Запусти Telecord → введи `API ID`, `API Hash`, номер телефона → код из Telegram → (если включён) облачный 2FA-пароль.
