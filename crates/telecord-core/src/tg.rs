use std::collections::HashMap;
use std::io::Cursor;
use std::sync::Arc;

use base64::Engine as _;
use grammers_client::media::{ChatPhoto, Media};
use grammers_client::message::{InputMessage, Message as TgMessage};
use grammers_client::peer::Peer;
use grammers_client::sender::UpdatesConfiguration;
use grammers_client::session::types::PeerRef;
use grammers_client::tl;
use grammers_client::update::Update;
use grammers_client::{Client, SenderPool, SignInError};
use qrcode::{QrCode, render::svg};
use tokio::sync::{Mutex, broadcast, mpsc};
use tracing::{error, info, warn};

use crate::db::{CacheDb, DbError, format_timestamp};
use crate::models::{
    AppConfig, AuthStatus, ChatSummary, MediaPayload, MessageDto, PickerDocDto, QrLoginResult,
    StickerSetDto, TelecordEvent, color_for_id, make_initials,
};
use crate::session_store::FileSession;

fn embedded_api_credentials() -> Option<(i32, String)> {
    let id_str = option_env!("TG_API_ID")?.trim();
    let hash = option_env!("TG_API_HASH")?.trim();
    if id_str.is_empty() || hash.is_empty() {
        return None;
    }
    let id = id_str.parse::<i32>().ok()?;
    Some((id, hash.to_string()))
}

#[derive(Debug, thiserror::Error)]
pub enum EngineError {
    #[error("DB error: {0}")]
    Db(#[from] DbError),
    #[error("Telegram client not connected — configure API ID & Hash first")]
    NotConnected,
    #[error("No pending login code token")]
    NoLoginToken,
    #[error("No pending 2FA password token")]
    NoPasswordToken,
    #[error("Chat {0} not found in peer cache — reload chats first")]
    ChatNotFound(i64),
    #[error("Telegram error: {0}")]
    Telegram(String),
}

struct CachedMediaRef {
    media: Media,
    kind: String,
    mime: String,
    file_name: String,
}

struct ActiveSession {
    client: Client,
    api_id: i32,
    api_hash: String,
    login_token: Option<grammers_client::client::LoginToken>,
    password_token: Option<grammers_client::client::PasswordToken>,
    peers: HashMap<i64, PeerRef>,
    peer_photos: HashMap<i64, ChatPhoto>,
    msg_media: HashMap<(i64, i32), CachedMediaRef>,
    picker_docs: HashMap<i64, tl::types::Document>,
    updates_started: bool,
    pending_updates_rx: Option<mpsc::Receiver<grammers_client::session::updates::UpdatesLike>>,
    _pool_task: tokio::task::JoinHandle<()>,
}

pub struct TelecordEngine {
    pub db: Arc<CacheDb>,
    session: Mutex<Option<ActiveSession>>,
    events_tx: broadcast::Sender<TelecordEvent>,
}

impl TelecordEngine {
    pub fn new() -> Result<Arc<Self>, EngineError> {
        let db = Arc::new(CacheDb::open_default()?);
        let (events_tx, _) = broadcast::channel(256);
        Ok(Arc::new(Self {
            db,
            session: Mutex::new(None),
            events_tx,
        }))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TelecordEvent> {
        self.events_tx.subscribe()
    }

    pub fn get_config(&self) -> Result<AppConfig, EngineError> {
        Ok(self.db.load_config()?)
    }

    pub fn save_config(&self, cfg: AppConfig) -> Result<AppConfig, EngineError> {
        self.db.save_config(&cfg)?;
        Ok(cfg)
    }

    pub async fn connect(
        self: &Arc<Self>,
        api_id: i32,
        api_hash: String,
    ) -> Result<AuthStatus, EngineError> {
        let mut cfg = self.db.load_config()?;
        cfg.api_id = Some(api_id);
        cfg.api_hash = Some(api_hash.clone());
        self.db.save_config(&cfg)?;

        let session_path = self.db.session_path();
        let storage = Arc::new(
            FileSession::open(&session_path)
                .map_err(|e| EngineError::Telegram(e.to_string()))?,
        );

        let SenderPool {
            runner,
            handle,
            updates,
        } = SenderPool::new(Arc::clone(&storage), api_id);
        let client = Client::new(handle);
        let pool_task = tokio::spawn(runner.run());

        let authorized = client
            .is_authorized()
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let mut peer_photos = HashMap::new();
        let status = if authorized {
            let me = client
                .get_me()
                .await
                .map_err(|e| EngineError::Telegram(e.to_string()))?;
            let uid = me.raw.id();
            let name = me.full_name();
            let handle_str = me
                .username()
                .map(|u| format!("@{u}"))
                .unwrap_or_else(|| format!("id:{uid}"));
            let me_peer = Peer::User(me);
            if let Ok(Some(cp)) = me_peer.photo(false).await {
                peer_photos.insert(uid, cp);
            }
            AuthStatus::Authorized {
                user_id: uid,
                name,
                handle: handle_str,
            }
        } else {
            AuthStatus::NeedPhone
        };

        {
            let mut guard = self.session.lock().await;
            *guard = Some(ActiveSession {
                client,
                api_id,
                api_hash,
                login_token: None,
                password_token: None,
                peers: HashMap::new(),
                peer_photos,
                msg_media: HashMap::new(),
                picker_docs: HashMap::new(),
                updates_started: false,
                pending_updates_rx: Some(updates),
                _pool_task: pool_task,
            });
        }

        if matches!(status, AuthStatus::Authorized { .. }) {
            self.start_updates_loop().await;
        }

        let _ = self.events_tx.send(TelecordEvent::AuthChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    pub async fn status(self: &Arc<Self>) -> Result<AuthStatus, EngineError> {
        let client_opt = {
            let guard = self.session.lock().await;
            guard.as_ref().map(|s| s.client.clone())
        };
        if let Some(client) = client_opt {
            let authorized = client
                .is_authorized()
                .await
                .map_err(|e| EngineError::Telegram(e.to_string()))?;
            if authorized {
                let me = client
                    .get_me()
                    .await
                    .map_err(|e| EngineError::Telegram(e.to_string()))?;
                let uid = me.raw.id();
                let name = me.full_name();
                let handle = me
                    .username()
                    .map(|u| format!("@{u}"))
                    .unwrap_or_else(|| format!("id:{uid}"));
                let me_peer = Peer::User(me);
                if let Ok(Some(cp)) = me_peer.photo(false).await {
                    let mut guard = self.session.lock().await;
                    if let Some(s) = guard.as_mut() {
                        s.peer_photos.insert(uid, cp);
                    }
                }
                return Ok(AuthStatus::Authorized {
                    user_id: uid,
                    name,
                    handle,
                });
            }
            return Ok(AuthStatus::NeedPhone);
        }

        let cfg = self.db.load_config()?;
        if let (Some(api_id), Some(api_hash)) = (cfg.api_id, cfg.api_hash) {
            return self.connect(api_id, api_hash).await;
        }
        if let Some((api_id, api_hash)) = embedded_api_credentials() {
            return self.connect(api_id, api_hash).await;
        }
        Ok(AuthStatus::Disconnected)
    }

    pub async fn export_qr_login(self: &Arc<Self>) -> Result<QrLoginResult, EngineError> {
        let (client, api_id, api_hash) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            (sess.client.clone(), sess.api_id, sess.api_hash.clone())
        };

        let req = tl::functions::auth::ExportLoginToken {
            api_id,
            api_hash,
            except_ids: vec![],
        };

        let mut token_res = match client.invoke(&req).await {
            Ok(res) => res,
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("SESSION_PASSWORD_NEEDED") {
                    return Ok(QrLoginResult::NeedPassword {
                        hint: String::new(),
                    });
                }
                return Err(EngineError::Telegram(msg));
            }
        };

        if let tl::enums::auth::LoginToken::MigrateTo(mig) = token_res {
            let import_req = tl::functions::auth::ImportLoginToken { token: mig.token };
            token_res = match client.invoke_in_dc(mig.dc_id, &import_req).await {
                Ok(res) => res,
                Err(e) => {
                    let msg = e.to_string();
                    if msg.contains("SESSION_PASSWORD_NEEDED") {
                        return Ok(QrLoginResult::NeedPassword {
                            hint: String::new(),
                        });
                    }
                    return Err(EngineError::Telegram(msg));
                }
            };
        }

        match token_res {
            tl::enums::auth::LoginToken::Token(t) => {
                let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&t.token);
                let url = format!("tg://login?token={b64}");
                let code = QrCode::new(url.as_bytes())
                    .map_err(|e| EngineError::Telegram(e.to_string()))?;
                let qr_svg = code
                    .render::<svg::Color>()
                    .min_dimensions(210, 210)
                    .dark_color(svg::Color("#121214"))
                    .light_color(svg::Color("#ffffff"))
                    .quiet_zone(true)
                    .build();
                Ok(QrLoginResult::Token {
                    url,
                    svg: qr_svg,
                    expires: t.expires,
                })
            }
            tl::enums::auth::LoginToken::Success(_) => {
                let me = client
                    .get_me()
                    .await
                    .map_err(|e| EngineError::Telegram(e.to_string()))?;
                let uid = me.raw.id();
                let name = me.full_name();
                let handle = me
                    .username()
                    .map(|u| format!("@{u}"))
                    .unwrap_or_else(|| format!("id:{uid}"));
                let me_peer = Peer::User(me);
                if let Ok(Some(cp)) = me_peer.photo(false).await {
                    let mut guard = self.session.lock().await;
                    if let Some(s) = guard.as_mut() {
                        s.peer_photos.insert(uid, cp);
                    }
                }
                self.start_updates_loop().await;
                let status = AuthStatus::Authorized {
                    user_id: uid,
                    name: name.clone(),
                    handle: handle.clone(),
                };
                let _ = self.events_tx.send(TelecordEvent::AuthChanged { status });
                Ok(QrLoginResult::Authorized {
                    user_id: uid,
                    name,
                    handle,
                })
            }
            tl::enums::auth::LoginToken::MigrateTo(_) => {
                Err(EngineError::Telegram("Unexpected double DC migration".into()))
            }
        }
    }

    pub async fn request_login_code(&self, phone: String) -> Result<AuthStatus, EngineError> {
        let mut guard = self.session.lock().await;
        let sess = guard.as_mut().ok_or(EngineError::NotConnected)?;
        let token = sess
            .client
            .request_login_code(phone.trim(), &sess.api_hash)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;
        sess.login_token = Some(token);
        Ok(AuthStatus::NeedCode { phone })
    }

    pub async fn sign_in(self: &Arc<Self>, code: String) -> Result<AuthStatus, EngineError> {
        let status = {
            let mut guard = self.session.lock().await;
            let sess = guard.as_mut().ok_or(EngineError::NotConnected)?;
            let token = sess.login_token.take().ok_or(EngineError::NoLoginToken)?;

            match sess.client.sign_in(&token, code.trim()).await {
                Ok(user) => {
                    let uid = user.raw.id();
                    AuthStatus::Authorized {
                        user_id: uid,
                        name: user.full_name(),
                        handle: user
                            .username()
                            .map(|u| format!("@{u}"))
                            .unwrap_or_else(|| format!("id:{uid}")),
                    }
                }
                Err(SignInError::PasswordRequired(pw_token)) => {
                    let hint = pw_token.hint().unwrap_or("").to_string();
                    sess.password_token = Some(pw_token);
                    AuthStatus::NeedPassword { hint }
                }
                Err(e) => {
                    sess.login_token = Some(token);
                    return Err(EngineError::Telegram(e.to_string()));
                }
            }
        };

        if matches!(status, AuthStatus::Authorized { .. }) {
            self.start_updates_loop().await;
        }
        let _ = self.events_tx.send(TelecordEvent::AuthChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    pub async fn check_password(
        self: &Arc<Self>,
        password: String,
    ) -> Result<AuthStatus, EngineError> {
        let status = {
            let mut guard = self.session.lock().await;
            let sess = guard.as_mut().ok_or(EngineError::NotConnected)?;
            let pw_token = sess
                .password_token
                .take()
                .ok_or(EngineError::NoPasswordToken)?;
            let user = sess
                .client
                .check_password(pw_token, password.trim())
                .await
                .map_err(|e| EngineError::Telegram(e.to_string()))?;
            let uid = user.raw.id();
            AuthStatus::Authorized {
                user_id: uid,
                name: user.full_name(),
                handle: user
                    .username()
                    .map(|u| format!("@{u}"))
                    .unwrap_or_else(|| format!("id:{uid}")),
            }
        };

        self.start_updates_loop().await;
        let _ = self.events_tx.send(TelecordEvent::AuthChanged {
            status: status.clone(),
        });
        Ok(status)
    }

    pub async fn get_chats(&self, limit: usize) -> Result<Vec<ChatSummary>, EngineError> {
        let client = {
            let guard = self.session.lock().await;
            guard.as_ref().ok_or(EngineError::NotConnected)?.client.clone()
        };

        let mut dialogs = client.iter_dialogs();
        let mut out = Vec::new();
        let mut new_peers = HashMap::new();
        let mut new_photos = HashMap::new();

        while let Some(dialog) = dialogs
            .next()
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?
        {
            let peer = dialog.peer();
            let chat_id = peer.id().bare_id().unwrap_or(0);
            if let Ok(Some(peer_ref)) = peer.to_ref().await {
                new_peers.insert(chat_id, peer_ref);
            }

            let has_photo = match peer.photo(false).await {
                Ok(Some(cp)) => {
                    new_photos.insert(chat_id, cp);
                    true
                }
                _ => false,
            };

            let name = peer.name().unwrap_or("Unknown").to_string();
            let handle = peer
                .username()
                .map(|u| format!("@{u}"))
                .unwrap_or_else(|| format!("id:{chat_id}"));

            let (chat_type, status, status_text) = match peer {
                Peer::User(u) => {
                    let (st, st_text) = map_user_status(u.status());
                    let ctype = if u.is_self() { "saved" } else { "dm" };
                    (ctype.to_string(), st, st_text)
                }
                Peer::Group(_) | Peer::Community(_) => {
                    ("group".to_string(), String::new(), String::new())
                }
                Peer::Channel(_) => ("channel".to_string(), String::new(), String::new()),
            };

            let (last_message, last_time) = match dialog.last_message {
                Some(ref m) => {
                    let (_, short_t, _) = format_timestamp(m.date().as_second());
                    let preview = if !m.text().is_empty() {
                        m.text().to_string()
                    } else if let Some(media) = m.media() {
                        media_label(&media).to_string()
                    } else {
                        String::new()
                    };
                    (preview, short_t)
                }
                None => (String::new(), String::new()),
            };

            out.push(ChatSummary {
                id: chat_id,
                chat_type,
                initials: make_initials(&name),
                color: color_for_id(chat_id),
                status,
                status_text,
                has_photo,
                name,
                handle,
                unread: 0,
                last_message,
                last_time,
            });

            if out.len() >= limit {
                break;
            }
        }

        let mut guard = self.session.lock().await;
        if let Some(sess) = guard.as_mut() {
            sess.peers.extend(new_peers);
            sess.peer_photos.extend(new_photos);
        }
        Ok(out)
    }

    pub async fn get_messages(
        &self,
        chat_id: i64,
        limit: usize,
    ) -> Result<Vec<MessageDto>, EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        let mut new_photos = HashMap::new();
        let mut new_media = HashMap::new();

        let mut iter = client.iter_messages(peer_ref).limit(limit);
        while let Some(msg) = iter
            .next()
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?
        {
            if let Some(sender) = msg.sender() {
                let sid = sender.id().bare_id().unwrap_or(0);
                if sid != 0 && !new_photos.contains_key(&sid) {
                    if let Ok(Some(cp)) = sender.photo(false).await {
                        new_photos.insert(sid, cp);
                    }
                }
            }

            if let Some(media) = msg.media() {
                if let Some(cached) = build_cached_media(media) {
                    new_media.insert((chat_id, msg.id()), cached);
                }
            }

            let dto = tg_message_to_dto(&msg, chat_id);
            let _ = self.db.upsert_message(&dto);
        }

        {
            let mut guard = self.session.lock().await;
            if let Some(sess) = guard.as_mut() {
                sess.peer_photos.extend(new_photos);
                sess.msg_media.extend(new_media);
            }
        }

        Ok(self.db.get_chat_messages(chat_id, limit)?)
    }

    /// Downloads & caches a user/group/channel avatar as a JPEG base64 data URI.
    pub async fn get_avatar(&self, peer_id: i64) -> Result<Option<String>, EngineError> {
        let path = self.db.avatars_dir().join(format!("{peer_id}.jpg"));
        if path.exists() {
            if let Ok(bytes) = std::fs::read(&path) {
                if !bytes.is_empty() {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                    return Ok(Some(format!("data:image/jpeg;base64,{b64}")));
                }
            }
        }

        let (client, photo_opt) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            (sess.client.clone(), sess.peer_photos.get(&peer_id).cloned())
        };

        let Some(photo) = photo_opt else {
            return Ok(None);
        };

        if let Err(e) = client.download_media(&photo, &path).await {
            warn!("Failed to download avatar for {peer_id}: {e}");
            let _ = std::fs::remove_file(&path);
            return Ok(None);
        }

        let bytes = std::fs::read(&path).map_err(DbError::from)?;
        if bytes.is_empty() {
            let _ = std::fs::remove_file(&path);
            return Ok(None);
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(Some(format!("data:image/jpeg;base64,{b64}")))
    }

    /// Downloads & caches message media (photo, sticker, voice, document) and returns a data URL payload.
    pub async fn get_media(
        &self,
        chat_id: i64,
        msg_id: i32,
    ) -> Result<Option<MediaPayload>, EngineError> {
        let (client, cached_opt, peer_ref_opt) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let cached = sess.msg_media.get(&(chat_id, msg_id)).map(|c| {
                (
                    c.media.clone(),
                    c.kind.clone(),
                    c.mime.clone(),
                    c.file_name.clone(),
                )
            });
            (
                sess.client.clone(),
                cached,
                sess.peers.get(&chat_id).copied(),
            )
        };

        // Check existing cached file on disk first
        let db_msg = self.db.get_single_message(chat_id, msg_id)?;
        let fallback_kind = db_msg
            .as_ref()
            .and_then(|m| m.media_kind.clone())
            .unwrap_or_else(|| "document".into());
        let fallback_mime = db_msg
            .as_ref()
            .and_then(|m| m.media_mime.clone())
            .unwrap_or_else(|| "application/octet-stream".into());
        let fallback_name = db_msg
            .as_ref()
            .and_then(|m| m.media_name.clone())
            .unwrap_or_else(|| format!("file_{msg_id}"));

        let ext = ext_for_mime(&fallback_mime, &fallback_kind);
        let cache_path = self
            .db
            .media_dir()
            .join(format!("{chat_id}_{msg_id}.{ext}"));

        if cache_path.exists() {
            if let Ok(bytes) = std::fs::read(&cache_path) {
                if !bytes.is_empty() {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
                    return Ok(Some(MediaPayload {
                        data_url: format!("data:{fallback_mime};base64,{b64}"),
                        mime: fallback_mime,
                        file_name: fallback_name,
                        kind: fallback_kind,
                    }));
                }
            }
        }

        // Resolve Media handle from RAM cache or fetch that single message from Telegram
        let (media, kind, mime, file_name) = if let Some(tup) = cached_opt {
            tup
        } else if let Some(peer_ref) = peer_ref_opt {
            let fetched = client
                .get_messages_by_id(peer_ref, &[msg_id])
                .await
                .map_err(|e| EngineError::Telegram(e.to_string()))?;
            let maybe_media = fetched
                .into_iter()
                .flatten()
                .next()
                .and_then(|m| m.media())
                .and_then(build_cached_media);
            match maybe_media {
                Some(c) => (c.media, c.kind, c.mime, c.file_name),
                None => return Ok(None),
            }
        } else {
            return Ok(None);
        };

        let ext = ext_for_mime(&mime, &kind);
        let target_path = self
            .db
            .media_dir()
            .join(format!("{chat_id}_{msg_id}.{ext}"));

        client
            .download_media(&media, &target_path)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let bytes = std::fs::read(&target_path).map_err(DbError::from)?;
        // Cap inline base64 transfer at 12 MB so WebView never stalls on giant files
        if bytes.len() > 12 * 1024 * 1024 {
            return Err(EngineError::Telegram(format!(
                "File saved to {} ({:.1} MB)",
                target_path.display(),
                bytes.len() as f64 / (1024.0 * 1024.0)
            )));
        }

        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(Some(MediaPayload {
            data_url: format!("data:{mime};base64,{b64}"),
            mime,
            file_name,
            kind,
        }))
    }

    /// Saves a cached or freshly downloaded media message directly into the user's ~/Downloads folder.
    pub async fn save_media_to_downloads(
        &self,
        chat_id: i64,
        msg_id: i32,
    ) -> Result<String, EngineError> {
        let _ = self.get_media(chat_id, msg_id).await?;
        let db_msg = self.db.get_single_message(chat_id, msg_id)?;
        let mime = db_msg
            .as_ref()
            .and_then(|m| m.media_mime.clone())
            .unwrap_or_else(|| "application/octet-stream".into());
        let kind = db_msg
            .as_ref()
            .and_then(|m| m.media_kind.clone())
            .unwrap_or_else(|| "document".into());
        let ext = ext_for_mime(&mime, &kind);
        let src = self.db.media_dir().join(format!("{chat_id}_{msg_id}.{ext}"));
        if !src.exists() {
            return Err(EngineError::Telegram("Media file not cached yet".into()));
        }

        let dl_dir = dirs::download_dir()
            .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
            .unwrap_or_else(|| self.db.data_dir.clone());
        std::fs::create_dir_all(&dl_dir).map_err(DbError::from)?;

        let raw_name = db_msg
            .as_ref()
            .and_then(|m| m.media_name.clone())
            .filter(|n| !n.is_empty() && n != "Стикер")
            .unwrap_or_else(|| format!("telecord_{chat_id}_{msg_id}.{ext}"));
        let clean_name: String = raw_name
            .chars()
            .map(|c| if c == '/' || c == '\\' || c == '\0' { '_' } else { c })
            .collect();
        let final_name = if clean_name.contains('.') {
            clean_name
        } else {
            format!("{clean_name}.{ext}")
        };

        let mut dst = dl_dir.join(&final_name);
        if dst.exists() {
            dst = dl_dir.join(format!("{msg_id}_{final_name}"));
        }
        std::fs::copy(&src, &dst).map_err(DbError::from)?;
        Ok(dst.display().to_string())
    }

    pub async fn get_saved_gifs(&self) -> Result<Vec<PickerDocDto>, EngineError> {
        let client = {
            let guard = self.session.lock().await;
            guard.as_ref().ok_or(EngineError::NotConnected)?.client.clone()
        };
        let res = client
            .invoke(&tl::functions::messages::GetSavedGifs { hash: 0 })
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let mut out = Vec::new();
        let mut docs_map = HashMap::new();
        if let tl::enums::messages::SavedGifs::Gifs(saved) = res {
            for d in saved.gifs.into_iter().take(48) {
                if let tl::enums::Document::Document(doc) = d {
                    let mime = doc.mime_type.clone();
                    let id = doc.id;
                    docs_map.insert(id, doc);
                    out.push(PickerDocDto {
                        id: id.to_string(),
                        mime,
                        kind: "gif".into(),
                    });
                }
            }
        }
        let mut guard = self.session.lock().await;
        if let Some(sess) = guard.as_mut() {
            sess.picker_docs.extend(docs_map);
        }
        Ok(out)
    }

    pub async fn get_sticker_sets(&self) -> Result<Vec<StickerSetDto>, EngineError> {
        let client = {
            let guard = self.session.lock().await;
            guard.as_ref().ok_or(EngineError::NotConnected)?.client.clone()
        };
        let res = client
            .invoke(&tl::functions::messages::GetAllStickers { hash: 0 })
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let mut out = Vec::new();
        if let tl::enums::messages::AllStickers::Stickers(all) = res {
            for s in all.sets.into_iter().take(40) {
                let tl::enums::StickerSet::Set(set) = s;
                if set.emojis {
                    continue;
                }
                out.push(StickerSetDto {
                    id: set.id.to_string(),
                    access_hash: set.access_hash.to_string(),
                    title: set.title,
                    count: set.count,
                });
            }
        }
        Ok(out)
    }

    pub async fn get_sticker_set_items(
        &self,
        set_id: i64,
        access_hash: i64,
    ) -> Result<Vec<PickerDocDto>, EngineError> {
        let client = {
            let guard = self.session.lock().await;
            guard.as_ref().ok_or(EngineError::NotConnected)?.client.clone()
        };
        let res = client
            .invoke(&tl::functions::messages::GetStickerSet {
                stickerset: tl::enums::InputStickerSet::Id(tl::types::InputStickerSetId {
                    id: set_id,
                    access_hash,
                }),
                hash: 0,
            })
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let mut out = Vec::new();
        let mut docs_map = HashMap::new();
        if let tl::enums::messages::StickerSet::Set(ss) = res {
            for d in ss.documents.into_iter().take(48) {
                if let tl::enums::Document::Document(doc) = d {
                    let mime = doc.mime_type.clone();
                    // Renderable webp/png or webm video stickers (skip Lottie .tgs binary)
                    let kind = if mime.starts_with("image/") {
                        "sticker"
                    } else if mime.starts_with("video/") {
                        "video-sticker"
                    } else {
                        continue;
                    };
                    let id = doc.id;
                    docs_map.insert(id, doc);
                    out.push(PickerDocDto {
                        id: id.to_string(),
                        mime,
                        kind: kind.into(),
                    });
                }
            }
        }
        let mut guard = self.session.lock().await;
        if let Some(sess) = guard.as_mut() {
            sess.picker_docs.extend(docs_map);
        }
        Ok(out)
    }

    pub async fn get_picker_preview(&self, doc_id: i64) -> Result<Option<MediaPayload>, EngineError> {
        let (client, doc_opt) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            (sess.client.clone(), sess.picker_docs.get(&doc_id).cloned())
        };
        let Some(doc) = doc_opt else {
            return Ok(None);
        };
        let mime = doc.mime_type.clone();
        let kind = if mime.contains("mp4") {
            "gif"
        } else if mime.contains("webm") {
            "video-sticker"
        } else {
            "sticker"
        }
        .to_string();
        let ext = ext_for_mime(&mime, &kind);
        let path = self.db.media_dir().join(format!("doc_{doc_id}.{ext}"));

        if !path.exists() {
            let loc = tl::enums::InputFileLocation::InputDocumentFileLocation(
                tl::types::InputDocumentFileLocation {
                    id: doc.id,
                    access_hash: doc.access_hash,
                    file_reference: doc.file_reference.clone(),
                    thumb_size: String::new(),
                },
            );
            let downloadable = ChatPhoto { raw: loc };
            client
                .download_media(&downloadable, &path)
                .await
                .map_err(|e| EngineError::Telegram(e.to_string()))?;
        }

        let bytes = std::fs::read(&path).map_err(DbError::from)?;
        if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 {
            return Ok(None);
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(Some(MediaPayload {
            data_url: format!("data:{mime};base64,{b64}"),
            mime,
            file_name: format!("doc_{doc_id}.{ext}"),
            kind,
        }))
    }

    pub async fn send_picker_doc(
        &self,
        chat_id: i64,
        doc_id: i64,
        reply_to: Option<i32>,
        silent: bool,
    ) -> Result<MessageDto, EngineError> {
        let (client, peer_ref, doc) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            let doc = sess
                .picker_docs
                .get(&doc_id)
                .cloned()
                .ok_or_else(|| EngineError::Telegram("Sticker/GIF not found in picker cache".into()))?;
            (sess.client.clone(), peer_ref, doc)
        };

        let input_media = tl::enums::InputMedia::Document(tl::types::InputMediaDocument {
            spoiler: false,
            id: tl::enums::InputDocument::Document(tl::types::InputDocument {
                id: doc.id,
                access_hash: doc.access_hash,
                file_reference: doc.file_reference,
            }),
            video_cover: None,
            video_timestamp: None,
            ttl_seconds: None,
            query: None,
        });

        let mut input = InputMessage::new().media(input_media).silent(silent);
        if let Some(rid) = reply_to {
            input = input.reply_to(Some(rid));
        }

        let sent = client
            .send_message(peer_ref, input)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        if let Some(media) = sent.media() {
            if let Some(cached) = build_cached_media(media) {
                let mut guard = self.session.lock().await;
                if let Some(sess) = guard.as_mut() {
                    sess.msg_media.insert((chat_id, sent.id()), cached);
                }
            }
        }

        let dto = tg_message_to_dto(&sent, chat_id);
        let _ = self.db.upsert_message(&dto);
        Ok(dto)
    }

    pub async fn send_message(
        &self,
        chat_id: i64,
        text: String,
        reply_to: Option<i32>,
        silent: bool,
    ) -> Result<MessageDto, EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        let mut input = InputMessage::new().text(text).silent(silent);
        if let Some(rid) = reply_to {
            input = input.reply_to(Some(rid));
        }

        let sent = client
            .send_message(peer_ref, input)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let dto = tg_message_to_dto(&sent, chat_id);
        let _ = self.db.upsert_message(&dto);
        Ok(dto)
    }

    pub async fn send_file(
        &self,
        chat_id: i64,
        file_name: String,
        bytes_base64: String,
        caption: String,
        is_photo: bool,
        reply_to: Option<i32>,
        silent: bool,
    ) -> Result<MessageDto, EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        let bytes = base64::engine::general_purpose::STANDARD
            .decode(bytes_base64.trim())
            .map_err(|e| EngineError::Telegram(format!("Invalid file base64: {e}")))?;

        let size = bytes.len();
        let mut cursor = Cursor::new(bytes);
        let uploaded = client
            .upload_stream(&mut cursor, size, file_name)
            .await
            .map_err(|e| EngineError::Telegram(format!("Upload failed: {e}")))?;

        let mut input = InputMessage::new().text(caption).silent(silent);
        if let Some(rid) = reply_to {
            input = input.reply_to(Some(rid));
        }
        input = if is_photo {
            input.photo(uploaded)
        } else {
            input.document(uploaded)
        };

        let sent = client
            .send_message(peer_ref, input)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        if let Some(media) = sent.media() {
            if let Some(cached) = build_cached_media(media) {
                let mut guard = self.session.lock().await;
                if let Some(sess) = guard.as_mut() {
                    sess.msg_media.insert((chat_id, sent.id()), cached);
                }
            }
        }

        let dto = tg_message_to_dto(&sent, chat_id);
        let _ = self.db.upsert_message(&dto);
        Ok(dto)
    }

    pub async fn edit_message(
        &self,
        chat_id: i64,
        msg_id: i32,
        new_text: String,
    ) -> Result<Option<MessageDto>, EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        let cfg = self.db.load_config()?;
        client
            .edit_message(peer_ref, msg_id, InputMessage::new().text(new_text.clone()))
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let updated = self
            .db
            .record_edit(chat_id, msg_id, &new_text, cfg.save_edit_history)?;
        Ok(updated)
    }

    pub async fn delete_message(&self, chat_id: i64, msg_id: i32) -> Result<String, EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        client
            .delete_messages(peer_ref, &[msg_id])
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;

        let deleted_at = self.db.mark_deleted(Some(chat_id), &[msg_id], "me")?;
        Ok(deleted_at)
    }

    pub async fn mark_read(&self, chat_id: i64) -> Result<(), EngineError> {
        let (client, peer_ref) = {
            let guard = self.session.lock().await;
            let sess = guard.as_ref().ok_or(EngineError::NotConnected)?;
            let peer_ref = sess
                .peers
                .get(&chat_id)
                .copied()
                .ok_or(EngineError::ChatNotFound(chat_id))?;
            (sess.client.clone(), peer_ref)
        };

        client
            .mark_as_read(peer_ref)
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?;
        Ok(())
    }

    async fn start_updates_loop(self: &Arc<Self>) {
        let (client, updates_rx) = {
            let mut guard = self.session.lock().await;
            let Some(sess) = guard.as_mut() else { return };
            if sess.updates_started {
                return;
            }
            let Some(rx) = sess.pending_updates_rx.take() else {
                return;
            };
            sess.updates_started = true;
            (sess.client.clone(), rx)
        };

        let engine = Arc::clone(self);
        tokio::spawn(async move {
            info!("Telecord MTProto live update listener started");
            let mut stream = match client
                .stream_updates(
                    updates_rx,
                    UpdatesConfiguration {
                        catch_up: true,
                        ..Default::default()
                    },
                )
                .await
            {
                Ok(s) => s,
                Err(e) => {
                    error!("Failed to create update stream: {e}");
                    return;
                }
            };

            loop {
                match stream.next().await {
                    Ok(update) => engine.handle_update(update).await,
                    Err(e) => {
                        error!("Update stream error: {e}");
                        break;
                    }
                }
            }
        });
    }

    async fn handle_update(&self, update: Update) {
        let cfg = self.db.load_config().unwrap_or_default();
        match update {
            Update::NewMessage(msg) => {
                let chat_id = msg.peer_id().bare_id().unwrap_or(0);
                if let Some(media) = msg.media() {
                    if let Some(cached) = build_cached_media(media) {
                        let mut guard = self.session.lock().await;
                        if let Some(sess) = guard.as_mut() {
                            sess.msg_media.insert((chat_id, msg.id()), cached);
                        }
                    }
                }
                let dto = tg_message_to_dto(&msg, chat_id);
                if let Err(e) = self.db.upsert_message(&dto) {
                    warn!("Failed to cache incoming message: {e}");
                }
                let _ = self.events_tx.send(TelecordEvent::NewMessage { message: dto });
            }
            Update::MessageEdited(msg) => {
                let chat_id = msg.peer_id().bare_id().unwrap_or(0);
                match self
                    .db
                    .record_edit(chat_id, msg.id(), msg.text(), cfg.save_edit_history)
                {
                    Ok(Some(dto)) => {
                        let _ = self
                            .events_tx
                            .send(TelecordEvent::MessageEdited { message: dto });
                    }
                    Ok(None) => {
                        let dto = tg_message_to_dto(&msg, chat_id);
                        let _ = self.db.upsert_message(&dto);
                        let _ = self
                            .events_tx
                            .send(TelecordEvent::MessageEdited { message: dto });
                    }
                    Err(e) => warn!("Failed to record edit: {e}"),
                }
            }
            Update::MessageDeleted(del) => {
                let chat_id = del.channel_id();
                let ids: Vec<i32> = del.messages().to_vec();
                if cfg.save_deleted_others {
                    match self.db.mark_deleted(chat_id, &ids, "other") {
                        Ok(deleted_at) => {
                            let _ = self.events_tx.send(TelecordEvent::MessagesDeleted {
                                chat_id,
                                msg_ids: ids,
                                deleted_at,
                            });
                        }
                        Err(e) => warn!("Failed to mark deleted messages: {e}"),
                    }
                }
            }
            _ => {}
        }
    }
}

fn map_user_status(status: &tl::enums::UserStatus) -> (String, String) {
    match status {
        tl::enums::UserStatus::Online(_) => ("online".into(), "В сети".into()),
        tl::enums::UserStatus::Recently(_) => ("idle".into(), "Был(а) недавно".into()),
        tl::enums::UserStatus::Offline(off) => {
            let (time_str, _, _) = format_timestamp(off.was_online as i64);
            ("offline".into(), format!("Был(а) {time_str}"))
        }
        tl::enums::UserStatus::LastWeek(_) => ("offline".into(), "Был(а) на этой неделе".into()),
        tl::enums::UserStatus::LastMonth(_) => ("offline".into(), "Был(а) в этом месяце".into()),
        tl::enums::UserStatus::Empty => ("offline".into(), "Не в сети".into()),
    }
}

fn media_label(media: &Media) -> &'static str {
    match media {
        Media::Photo(_) => "Фото",
        Media::Sticker(_) => "Стикер",
        Media::Document(doc) => {
            let mime = doc.mime_type().unwrap_or("");
            if mime.starts_with("audio/ogg") || mime.starts_with("audio/") {
                "Голосовое сообщение"
            } else if mime.starts_with("video/") {
                "Видео"
            } else if mime.starts_with("image/") {
                "Изображение"
            } else {
                "Файл"
            }
        }
        Media::Contact(_) => "Контакт",
        Media::Poll(_) => "Опрос",
        Media::Geo(_) | Media::GeoLive(_) | Media::Venue(_) => "Геолокация",
        _ => "Медиа",
    }
}

fn build_cached_media(media: Media) -> Option<CachedMediaRef> {
    match &media {
        Media::Photo(p) => Some(CachedMediaRef {
            kind: "photo".into(),
            mime: "image/jpeg".into(),
            file_name: format!("photo_{}.jpg", p.id()),
            media,
        }),
        Media::Sticker(st) => {
            let mime = st
                .document
                .mime_type()
                .unwrap_or("image/webp")
                .to_string();
            let kind = if mime.starts_with("image/") {
                "sticker"
            } else if mime.starts_with("video/") {
                "video-sticker"
            } else {
                "document"
            };
            let ext = if mime.contains("webm") { "webm" } else { "webp" };
            Some(CachedMediaRef {
                kind: kind.into(),
                mime,
                file_name: format!("sticker_{}.{ext}", st.document.id()),
                media,
            })
        }
        Media::Document(doc) => {
            let mime = doc
                .mime_type()
                .unwrap_or("application/octet-stream")
                .to_string();
            let name = doc
                .name()
                .filter(|n| !n.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("file_{}", doc.id()));
            let kind = if mime.starts_with("audio/") {
                "voice"
            } else if mime.starts_with("image/") {
                "photo"
            } else if mime.contains("webm") && name.ends_with(".webm") {
                "video-sticker"
            } else if mime.starts_with("video/") {
                "video"
            } else {
                "document"
            };
            Some(CachedMediaRef {
                kind: kind.into(),
                mime,
                file_name: name,
                media,
            })
        }
        _ => None,
    }
}

fn ext_for_mime(mime: &str, kind: &str) -> &'static str {
    if mime.contains("jpeg") || kind == "photo" {
        "jpg"
    } else if mime.contains("png") {
        "png"
    } else if mime.contains("webm") || kind == "video-sticker" {
        "webm"
    } else if mime.contains("webp") || kind == "sticker" {
        "webp"
    } else if mime.contains("gif") {
        "gif"
    } else if mime.contains("ogg") || kind == "voice" {
        "ogg"
    } else if mime.contains("mpeg") || mime.contains("mp3") {
        "mp3"
    } else if mime.contains("mp4") || kind == "video" {
        "mp4"
    } else {
        "bin"
    }
}

fn tg_message_to_dto(msg: &TgMessage, chat_id: i64) -> MessageDto {
    let ts = msg.date().as_second();
    let (time, short_time, date) = format_timestamp(ts);
    let (author_id, author_name) = match msg.sender() {
        Some(peer) => (
            peer.id().bare_id().unwrap_or(chat_id),
            peer.name().unwrap_or("Unknown").to_string(),
        ),
        None => (chat_id, "Channel".to_string()),
    };

    let (media_kind, media_name, media_mime, media_size, media_duration) = match msg.media() {
        Some(Media::Photo(p)) => (
            Some("photo".into()),
            Some(format!("photo_{}.jpg", p.id())),
            Some("image/jpeg".into()),
            p.size().map(|s| s as u64),
            None,
        ),
        Some(Media::Sticker(st)) => {
            let mime = st.document.mime_type().unwrap_or("image/webp").to_string();
            let kind = if mime.starts_with("image/") {
                "sticker"
            } else if mime.starts_with("video/") {
                "video-sticker"
            } else {
                "document"
            };
            (
                Some(kind.into()),
                Some("Стикер".into()),
                Some(mime),
                st.document.size().map(|s| s as u64),
                None,
            )
        }
        Some(Media::Document(doc)) => {
            let mime = doc
                .mime_type()
                .unwrap_or("application/octet-stream")
                .to_string();
            let name = doc
                .name()
                .filter(|n| !n.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("file_{}", doc.id()));
            let kind = if mime.starts_with("audio/") {
                "voice"
            } else if mime.starts_with("image/") {
                "photo"
            } else if mime.contains("webm") && name.ends_with(".webm") {
                "video-sticker"
            } else if mime.starts_with("video/") {
                "video"
            } else {
                "document"
            };
            (
                Some(kind.into()),
                Some(name),
                Some(mime),
                doc.size().map(|s| s as u64),
                doc.duration().map(|d| d.round() as i32),
            )
        }
        _ => (None, None, None, None, None),
    };

    MessageDto {
        id: msg.id(),
        chat_id,
        author_id,
        author_initials: make_initials(&author_name),
        author_color: color_for_id(author_id),
        author_name,
        outgoing: msg.outgoing(),
        timestamp: ts,
        time,
        short_time,
        date,
        text: msg.text().to_string(),
        reply_to_id: msg.reply_to_message_id(),
        media_kind,
        media_name,
        media_mime,
        media_size,
        media_duration,
        edited: msg.edit_date().is_some(),
        edit_history: Vec::new(),
        deleted: false,
        deleted_at: None,
        deleted_by: None,
    }
}
