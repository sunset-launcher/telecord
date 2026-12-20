use std::sync::Arc;

use tauri::{Emitter, Manager, State};
use telecord_core::TelecordEngine;
use telecord_core::models::{
    AppConfig, AuthStatus, ChatSummary, MediaPayload, MessageDto, QrLoginResult,
};

struct AppState {
    engine: Arc<TelecordEngine>,
}

#[tauri::command]
async fn tg_status(state: State<'_, AppState>) -> Result<AuthStatus, String> {
    state.engine.status().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn tg_connect(
    state: State<'_, AppState>,
    api_id: i32,
    api_hash: String,
) -> Result<AuthStatus, String> {
    state
        .engine
        .connect(api_id, api_hash)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn tg_request_code(
    state: State<'_, AppState>,
    phone: String,
) -> Result<AuthStatus, String> {
    state
        .engine
        .request_login_code(phone)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn tg_sign_in(state: State<'_, AppState>, code: String) -> Result<AuthStatus, String> {
    state.engine.sign_in(code).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn tg_export_qr(state: State<'_, AppState>) -> Result<QrLoginResult, String> {
    state.engine.export_qr_login().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn tg_check_password(
    state: State<'_, AppState>,
    password: String,
) -> Result<AuthStatus, String> {
    state
        .engine
        .check_password(password)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    state.engine.get_config().map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_config(state: State<'_, AppState>, config: AppConfig) -> Result<AppConfig, String> {
    state.engine.save_config(config).map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_chats(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<ChatSummary>, String> {
    state
        .engine
        .get_chats(limit.unwrap_or(60))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_messages(
    state: State<'_, AppState>,
    chat_id: i64,
    limit: Option<usize>,
) -> Result<Vec<MessageDto>, String> {
    state
        .engine
        .get_messages(chat_id, limit.unwrap_or(80))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_avatar(state: State<'_, AppState>, peer_id: i64) -> Result<Option<String>, String> {
    state
        .engine
        .get_avatar(peer_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_media(
    state: State<'_, AppState>,
    chat_id: i64,
    msg_id: i32,
) -> Result<Option<MediaPayload>, String> {
    state
        .engine
        .get_media(chat_id, msg_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_file(
    state: State<'_, AppState>,
    chat_id: i64,
    file_name: String,
    bytes_base64: String,
    caption: String,
    is_photo: bool,
    reply_to: Option<i32>,
    silent: Option<bool>,
) -> Result<MessageDto, String> {
    state
        .engine
        .send_file(
            chat_id,
            file_name,
            bytes_base64,
            caption,
            is_photo,
            reply_to,
            silent.unwrap_or(false),
        )
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_message(
    state: State<'_, AppState>,
    chat_id: i64,
    text: String,
    reply_to: Option<i32>,
    silent: Option<bool>,
) -> Result<MessageDto, String> {
    state
        .engine
        .send_message(chat_id, text, reply_to, silent.unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn edit_message(
    state: State<'_, AppState>,
    chat_id: i64,
    msg_id: i32,
    new_text: String,
) -> Result<Option<MessageDto>, String> {
    state
        .engine
        .edit_message(chat_id, msg_id, new_text)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_message(
    state: State<'_, AppState>,
    chat_id: i64,
    msg_id: i32,
) -> Result<String, String> {
    state
        .engine
        .delete_message(chat_id, msg_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn mark_read(state: State<'_, AppState>, chat_id: i64) -> Result<(), String> {
    state.engine.mark_read(chat_id).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_deleted_vault(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<MessageDto>, String> {
    state
        .engine
        .db
        .get_all_deleted(limit.unwrap_or(150))
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_edited_vault(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<MessageDto>, String> {
    state
        .engine
        .db
        .get_all_edited(limit.unwrap_or(150))
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let engine = TelecordEngine::new().expect("Failed to initialize Telecord SQLite cache");

    tauri::Builder::default()
        .manage(AppState {
            engine: Arc::clone(&engine),
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            let mut rx = engine.subscribe();
            tauri::async_runtime::spawn(async move {
                while let Ok(ev) = rx.recv().await {
                    let _ = app_handle.emit("telecord://event", ev);
                }
            });
            // Ensure main window is visible
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tg_status,
            tg_connect,
            tg_request_code,
            tg_sign_in,
            tg_export_qr,
            tg_check_password,
            get_config,
            save_config,
            get_chats,
            get_messages,
            get_avatar,
            get_media,
            send_file,
            send_message,
            edit_message,
            delete_message,
            mark_read,
            get_deleted_vault,
            get_edited_vault,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Telecord");
}
