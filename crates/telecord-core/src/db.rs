use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Local, TimeZone};
use rusqlite::{Connection, OptionalExtension, params};

use crate::models::{AppConfig, EditEntry, MessageDto, color_for_id, make_initials};

#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("SQLite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

pub struct CacheDb {
    conn: Mutex<Connection>,
    pub data_dir: PathBuf,
}

impl CacheDb {
    pub fn open_default() -> Result<Self, DbError> {
        let base = dirs::data_local_dir().unwrap_or_else(|| PathBuf::from("."));
        let dir = base.join("telecord");
        std::fs::create_dir_all(&dir)?;
        Self::open_in(&dir)
    }

    pub fn open_in(dir: &Path) -> Result<Self, DbError> {
        std::fs::create_dir_all(dir)?;
        let db_path = dir.join("cache.db");
        let conn = Connection::open(db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS messages_cache (
                chat_id      INTEGER NOT NULL,
                msg_id       INTEGER NOT NULL,
                author_id    INTEGER NOT NULL,
                author_name  TEXT    NOT NULL,
                outgoing     INTEGER NOT NULL DEFAULT 0,
                ts           INTEGER NOT NULL,
                body         TEXT    NOT NULL,
                reply_to_id  INTEGER,
                is_edited    INTEGER NOT NULL DEFAULT 0,
                edits_json   TEXT    NOT NULL DEFAULT '[]',
                is_deleted   INTEGER NOT NULL DEFAULT 0,
                deleted_at   TEXT,
                deleted_by   TEXT,
                PRIMARY KEY (chat_id, msg_id)
            );

            CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
                ON messages_cache (chat_id, ts DESC);

            CREATE INDEX IF NOT EXISTS idx_messages_deleted
                ON messages_cache (is_deleted, ts DESC);

            CREATE TABLE IF NOT EXISTS app_config (
                id    INTEGER PRIMARY KEY CHECK (id = 1),
                json  TEXT NOT NULL
            );
            "#,
        )?;
        Ok(Self {
            conn: Mutex::new(conn),
            data_dir: dir.to_path_buf(),
        })
    }

    pub fn session_path(&self) -> PathBuf {
        self.data_dir.join("telegram.session")
    }

    pub fn load_config(&self) -> Result<AppConfig, DbError> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row("SELECT json FROM app_config WHERE id = 1", [], |r| r.get(0))
            .optional()?;
        match raw {
            Some(j) => Ok(serde_json::from_str(&j)?),
            None => Ok(AppConfig::default()),
        }
    }

    pub fn save_config(&self, cfg: &AppConfig) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let json = serde_json::to_string(cfg)?;
        conn.execute(
            "INSERT INTO app_config (id, json) VALUES (1, ?1)
             ON CONFLICT(id) DO UPDATE SET json = excluded.json",
            params![json],
        )?;
        Ok(())
    }

    pub fn upsert_message(&self, msg: &MessageDto) -> Result<(), DbError> {
        let conn = self.conn.lock().unwrap();
        let edits_json = serde_json::to_string(&msg.edit_history)?;
        conn.execute(
            r#"
            INSERT INTO messages_cache
                (chat_id, msg_id, author_id, author_name, outgoing, ts, body, reply_to_id,
                 is_edited, edits_json, is_deleted, deleted_at, deleted_by)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            ON CONFLICT(chat_id, msg_id) DO UPDATE SET
                author_name = excluded.author_name,
                body        = CASE WHEN messages_cache.is_deleted = 1 THEN messages_cache.body ELSE excluded.body END,
                ts          = excluded.ts
            "#,
            params![
                msg.chat_id,
                msg.id,
                msg.author_id,
                msg.author_name,
                msg.outgoing as i32,
                msg.timestamp,
                msg.text,
                msg.reply_to_id,
                msg.edited as i32,
                edits_json,
                msg.deleted as i32,
                msg.deleted_at,
                msg.deleted_by,
            ],
        )?;
        Ok(())
    }

    /// Records an edit by pushing the previously cached text into `edits_json` before updating `body`.
    pub fn record_edit(
        &self,
        chat_id: i64,
        msg_id: i32,
        new_body: &str,
        save_history: bool,
    ) -> Result<Option<MessageDto>, DbError> {
        let conn = self.conn.lock().unwrap();
        let prev: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT body, edits_json, ts FROM messages_cache WHERE chat_id = ?1 AND msg_id = ?2",
                params![chat_id, msg_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;

        if let Some((old_body, edits_raw, old_ts)) = prev {
            let mut edits: Vec<EditEntry> = serde_json::from_str(&edits_raw).unwrap_or_default();
            if save_history && old_body != new_body {
                let (_, short_time, _) = format_timestamp(old_ts);
                edits.push(EditEntry {
                    time: short_time,
                    text: old_body,
                });
            }
            let new_edits_json = serde_json::to_string(&edits)?;
            conn.execute(
                "UPDATE messages_cache SET body = ?1, is_edited = 1, edits_json = ?2
                 WHERE chat_id = ?3 AND msg_id = ?4",
                params![new_body, new_edits_json, chat_id, msg_id],
            )?;
            drop(conn);
            return self.get_single_message(chat_id, msg_id);
        }
        Ok(None)
    }

    /// Marks messages as deleted in local cache instead of removing them.
    /// If `chat_id` is `None` (Telegram DM deletions don't carry peer_id), matches by `msg_id` across DMs.
    pub fn mark_deleted(
        &self,
        chat_id: Option<i64>,
        msg_ids: &[i32],
        deleted_by: &str,
    ) -> Result<String, DbError> {
        let conn = self.conn.lock().unwrap();
        let deleted_at = Local::now().format("%H:%M").to_string();

        for &mid in msg_ids {
            if let Some(cid) = chat_id {
                conn.execute(
                    "UPDATE messages_cache SET is_deleted = 1, deleted_at = ?1, deleted_by = ?2
                     WHERE chat_id = ?3 AND msg_id = ?4 AND is_deleted = 0",
                    params![deleted_at, deleted_by, cid, mid],
                )?;
            } else {
                conn.execute(
                    "UPDATE messages_cache SET is_deleted = 1, deleted_at = ?1, deleted_by = ?2
                     WHERE msg_id = ?3 AND is_deleted = 0",
                    params![deleted_at, deleted_by, mid],
                )?;
            }
        }
        Ok(deleted_at)
    }

    pub fn get_single_message(&self, chat_id: i64, msg_id: i32) -> Result<Option<MessageDto>, DbError> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .query_row(
                "SELECT chat_id, msg_id, author_id, author_name, outgoing, ts, body, reply_to_id,
                        is_edited, edits_json, is_deleted, deleted_at, deleted_by
                 FROM messages_cache WHERE chat_id = ?1 AND msg_id = ?2",
                params![chat_id, msg_id],
                row_to_dto,
            )
            .optional()?;
        Ok(row)
    }

    pub fn get_chat_messages(&self, chat_id: i64, limit: usize) -> Result<Vec<MessageDto>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT chat_id, msg_id, author_id, author_name, outgoing, ts, body, reply_to_id,
                    is_edited, edits_json, is_deleted, deleted_at, deleted_by
             FROM messages_cache
             WHERE chat_id = ?1
             ORDER BY ts DESC, msg_id DESC
             LIMIT ?2",
        )?;
        let mut rows = stmt
            .query_map(params![chat_id, limit as i64], row_to_dto)?
            .collect::<Result<Vec<_>, _>>()?;
        rows.reverse();
        Ok(rows)
    }

    pub fn get_all_deleted(&self, limit: usize) -> Result<Vec<MessageDto>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT chat_id, msg_id, author_id, author_name, outgoing, ts, body, reply_to_id,
                    is_edited, edits_json, is_deleted, deleted_at, deleted_by
             FROM messages_cache
             WHERE is_deleted = 1
             ORDER BY ts DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit as i64], row_to_dto)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_all_edited(&self, limit: usize) -> Result<Vec<MessageDto>, DbError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT chat_id, msg_id, author_id, author_name, outgoing, ts, body, reply_to_id,
                    is_edited, edits_json, is_deleted, deleted_at, deleted_by
             FROM messages_cache
             WHERE is_edited = 1
             ORDER BY ts DESC
             LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit as i64], row_to_dto)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

fn row_to_dto(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessageDto> {
    let chat_id: i64 = r.get(0)?;
    let id: i32 = r.get(1)?;
    let author_id: i64 = r.get(2)?;
    let author_name: String = r.get(3)?;
    let outgoing: i32 = r.get(4)?;
    let ts: i64 = r.get(5)?;
    let text: String = r.get(6)?;
    let reply_to_id: Option<i32> = r.get(7)?;
    let is_edited: i32 = r.get(8)?;
    let edits_raw: String = r.get(9)?;
    let is_deleted: i32 = r.get(10)?;
    let deleted_at: Option<String> = r.get(11)?;
    let deleted_by: Option<String> = r.get(12)?;

    let (time, short_time, date) = format_timestamp(ts);
    let edit_history: Vec<EditEntry> = serde_json::from_str(&edits_raw).unwrap_or_default();

    Ok(MessageDto {
        id,
        chat_id,
        author_id,
        author_initials: make_initials(&author_name),
        author_color: color_for_id(author_id),
        author_name,
        outgoing: outgoing != 0,
        timestamp: ts,
        time,
        short_time,
        date,
        text,
        reply_to_id,
        edited: is_edited != 0,
        edit_history,
        deleted: is_deleted != 0,
        deleted_at,
        deleted_by,
    })
}

pub fn format_timestamp(ts: i64) -> (String, String, String) {
    let dt = Local
        .timestamp_opt(ts, 0)
        .single()
        .unwrap_or_else(Local::now);
    let today = Local::now().date_naive();
    let short_time = dt.format("%H:%M").to_string();
    let date = dt.format("%d.%m.%Y").to_string();
    let time = if dt.date_naive() == today {
        format!("Сегодня, в {short_time}")
    } else {
        format!("{date}, {short_time}")
    };
    (time, short_time, date)
}
