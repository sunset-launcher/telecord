use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub api_id: Option<i32>,
    pub api_hash: Option<String>,
    pub ghost_mode: bool,
    pub ghost_no_read: bool,
    pub ghost_no_typing: bool,
    pub save_deleted_others: bool,
    pub save_deleted_self: bool,
    pub save_edit_history: bool,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            api_id: None,
            api_hash: None,
            ghost_mode: false,
            ghost_no_read: true,
            ghost_no_typing: true,
            save_deleted_others: true,
            save_deleted_self: true,
            save_edit_history: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum AuthStatus {
    Disconnected,
    NeedPhone,
    NeedCode { phone: String },
    NeedPassword { hint: String },
    Authorized {
        user_id: i64,
        name: String,
        handle: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum QrLoginResult {
    Token {
        url: String,
        svg: String,
        expires: i32,
    },
    NeedPassword {
        hint: String,
    },
    Authorized {
        user_id: i64,
        name: String,
        handle: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummary {
    pub id: i64,
    pub chat_type: String, // "dm" | "group" | "channel" | "saved"
    pub name: String,
    pub handle: String,
    pub initials: String,
    pub color: String,
    pub status: String,      // "online" | "idle" | "offline" | ""
    pub status_text: String, // e.g. "В сети", "Был(а) недавно", "Был(а) 14:20"
    pub has_photo: bool,
    pub unread: i32,
    pub last_message: String,
    pub last_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditEntry {
    pub time: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDto {
    pub id: i32,
    pub chat_id: i64,
    pub author_id: i64,
    pub author_name: String,
    pub author_initials: String,
    pub author_color: String,
    pub outgoing: bool,
    pub timestamp: i64,
    pub time: String,
    pub short_time: String,
    pub date: String,
    pub text: String,
    pub reply_to_id: Option<i32>,
    pub media_kind: Option<String>, // "photo" | "sticker" | "voice" | "video" | "document"
    pub media_name: Option<String>,
    pub media_mime: Option<String>,
    pub media_size: Option<u64>,
    pub media_duration: Option<i32>,
    pub edited: bool,
    pub edit_history: Vec<EditEntry>,
    pub deleted: bool,
    pub deleted_at: Option<String>,
    pub deleted_by: Option<String>, // "me" | "other"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPayload {
    pub data_url: String,
    pub mime: String,
    pub file_name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickerSetDto {
    pub id: String,
    pub access_hash: String,
    pub title: String,
    pub count: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickerDocDto {
    pub id: String,
    pub mime: String,
    pub kind: String, // "gif" | "sticker" | "video-sticker"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TelecordEvent {
    NewMessage {
        message: MessageDto,
    },
    MessageEdited {
        message: MessageDto,
    },
    MessagesDeleted {
        chat_id: Option<i64>,
        msg_ids: Vec<i32>,
        deleted_at: String,
    },
    AuthChanged {
        status: AuthStatus,
    },
}

pub fn make_initials(name: &str) -> String {
    let mut chars = name
        .split_whitespace()
        .filter_map(|w| w.chars().next())
        .take(2)
        .collect::<String>()
        .to_uppercase();
    if chars.is_empty() {
        chars = name.chars().take(2).collect::<String>().to_uppercase();
    }
    if chars.is_empty() {
        "?".to_string()
    } else {
        chars
    }
}

pub fn color_for_id(id: i64) -> String {
    const PALETTE: &[&str] = &[
        "#5865f2", "#10b981", "#ec4899", "#0ea5e9", "#e11d48", "#0284c7", "#f97316", "#8b5cf6",
    ];
    let idx = (id.unsigned_abs() as usize) % PALETTE.len();
    PALETTE[idx].to_string()
}
