use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use grammers_client::message::{InputMessage, Message as TgMessage};
use grammers_client::peer::Peer;
use grammers_client::sender::UpdatesConfiguration;
use grammers_client::session::storages::SqliteSession;
use grammers_client::session::types::PeerRef;
use grammers_client::tl;
use grammers_client::update::Update;
use grammers_client::{Client, SenderPool, SignInError};
use qrcode::{QrCode, render::svg};
use tokio::sync::{Mutex, broadcast, mpsc};
use tracing::{error, info, warn};

use crate::db::{CacheDb, DbError, format_timestamp};
use crate::models::{
    AppConfig, AuthStatus, ChatSummary, MessageDto, QrLoginResult, TelecordEvent, color_for_id,
    make_initials,
};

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

struct ActiveSession {
    client: Client,
    api_id: i32,
    api_hash: String,
    login_token: Option<grammers_client::client::LoginToken>,
    password_token: Option<grammers_client::client::PasswordToken>,
    peers: HashMap<i64, PeerRef>,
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

    /// Connects to Telegram MTProto using the provided API ID & API Hash.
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
            SqliteSession::open(&session_path)
                .await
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
                return Ok(AuthStatus::Authorized {
                    user_id: uid,
                    name: me.full_name(),
                    handle: me
                        .username()
                        .map(|u| format!("@{u}"))
                        .unwrap_or_else(|| format!("id:{uid}")),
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

    /// Exports or polls a Telegram QR login token (`tg://login?token=...`) and renders a crisp SVG QR.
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

            let name = peer.name().unwrap_or("Unknown").to_string();
            let handle = peer
                .username()
                .map(|u| format!("@{u}"))
                .unwrap_or_else(|| format!("id:{chat_id}"));
            let chat_type = match peer {
                Peer::User(_) => "dm",
                Peer::Group(_) | Peer::Community(_) => "group",
                Peer::Channel(_) => "channel",
            }
            .to_string();

            let (last_message, last_time) = match dialog.last_message {
                Some(ref m) => {
                    let (_, short_t, _) = format_timestamp(m.date().as_second());
                    (m.text().to_string(), short_t)
                }
                None => (String::new(), String::new()),
            };

            out.push(ChatSummary {
                id: chat_id,
                chat_type,
                initials: make_initials(&name),
                color: color_for_id(chat_id),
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

        let mut iter = client.iter_messages(peer_ref).limit(limit);
        while let Some(msg) = iter
            .next()
            .await
            .map_err(|e| EngineError::Telegram(e.to_string()))?
        {
            let dto = tg_message_to_dto(&msg, chat_id);
            let _ = self.db.upsert_message(&dto);
        }

        Ok(self.db.get_chat_messages(chat_id, limit)?)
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
        edited: msg.edit_date().is_some(),
        edit_history: Vec::new(),
        deleted: false,
        deleted_at: None,
        deleted_by: None,
    }
}
