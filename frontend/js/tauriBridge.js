// Tauri v2 IPC Bridge (real Rust MTProto + SQLite + Avatars + Media + File Upload)
import { state } from './state.js';

export function isTauriRuntime() {
  return Boolean(window.__TAURI__?.core?.invoke);
}

export async function invoke(cmd, args = {}) {
  if (!isTauriRuntime()) {
    throw new Error('Not running inside Tauri runtime');
  }
  return window.__TAURI__.core.invoke(cmd, args);
}

export async function listenTelecordEvents(handler) {
  if (!window.__TAURI__?.event?.listen) return null;
  return window.__TAURI__.event.listen('telecord://event', (event) => {
    handler(event.payload);
  });
}

const pendingAvatarFetches = new Set();

function dataUrlToBlobUrl(dataUrl, fallbackMime = 'application/octet-stream') {
  try {
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return dataUrl;
    const header = dataUrl.slice(0, comma);
    const mimeMatch = header.match(/data:([^;]+);/);
    const mime = mimeMatch ? mimeMatch[1] : fallbackMime;
    const bstr = atob(dataUrl.slice(comma + 1));
    const len = bstr.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bstr.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: mime }));
  } catch {
    return dataUrl;
  }
}

export async function requestAvatar(peerId, onLoaded) {
  if (!isTauriRuntime() || !peerId) return;
  if (peerId in state.avatars || pendingAvatarFetches.has(peerId)) return;
  pendingAvatarFetches.add(peerId);
  try {
    const dataUrl = await invoke('get_avatar', { peerId });
    const blobUrl = dataUrl ? dataUrlToBlobUrl(dataUrl, 'image/jpeg') : null;
    state.avatars[peerId] = blobUrl;
    if (blobUrl && onLoaded) onLoaded(peerId, blobUrl);
  } catch {
    state.avatars[peerId] = null;
  } finally {
    pendingAvatarFetches.delete(peerId);
  }
}

const pendingMediaFetches = new Set();

export function clearNullAvatars(peerIds) {
  for (const pid of peerIds) {
    if (pid && state.avatars[pid] === null) {
      delete state.avatars[pid];
    }
  }
}

const pendingPickerFetches = new Set();
export const pickerPreviewCache = {};

export async function requestPickerPreview(docId, onLoaded) {
  if (!isTauriRuntime() || !docId) return null;
  if (pickerPreviewCache[docId] && pickerPreviewCache[docId] !== 'loading') {
    return pickerPreviewCache[docId];
  }
  if (pendingPickerFetches.has(docId)) return null;
  pendingPickerFetches.add(docId);
  pickerPreviewCache[docId] = 'loading';
  try {
    const payload = await invoke('get_picker_preview', { docId: String(docId) });
    if (payload?.dataUrl) {
      payload.blobUrl = dataUrlToBlobUrl(payload.dataUrl, payload.mime);
      delete payload.dataUrl;
    }
    pickerPreviewCache[docId] = payload || 'error';
    if (payload && onLoaded) onLoaded(docId, payload);
    return payload;
  } catch {
    pickerPreviewCache[docId] = 'error';
    return null;
  } finally {
    pendingPickerFetches.delete(docId);
  }
}

export async function requestMedia(tgChatId, tgMsgId, onLoaded) {
  if (!isTauriRuntime() || !tgChatId || !tgMsgId) return null;
  const key = `${tgChatId}:${tgMsgId}`;
  if (state.mediaCache[key] && state.mediaCache[key] !== 'loading') {
    return state.mediaCache[key];
  }
  if (pendingMediaFetches.has(key)) return null;
  pendingMediaFetches.add(key);
  state.mediaCache[key] = 'loading';
  try {
    const payload = await invoke('get_media', { chatId: tgChatId, msgId: tgMsgId });
    if (payload?.dataUrl) {
      payload.blobUrl = dataUrlToBlobUrl(payload.dataUrl, payload.mime);
      delete payload.dataUrl; // free huge base64 string from memory
    }
    state.mediaCache[key] = payload || 'error';
    if (payload && onLoaded) onLoaded(key, payload);
    return payload;
  } catch {
    state.mediaCache[key] = 'error';
    return null;
  } finally {
    pendingMediaFetches.delete(key);
  }
}

export function mapRustChat(c) {
  const id = `tg-${c.id}`;
  const isDm = c.chatType === 'dm' || c.chatType === 'saved';
  const isChannel = c.chatType === 'channel';
  const serverIds = isDm
    ? ['home', 'srv-all']
    : isChannel
      ? ['srv-channels', 'srv-all']
      : ['srv-dev', 'srv-all'];
  const category = isDm ? 'ЛИЧНЫЕ СООБЩЕНИЯ' : isChannel ? 'КАНАЛЫ' : 'ГРУППЫ';

  const userId = c.chatType === 'saved' ? 'me' : `tg-u-${c.id}`;
  if (c.chatType === 'dm') {
    state.users[userId] = {
      id: userId,
      tgId: c.id,
      name: c.name,
      handle: c.handle,
      initials: c.initials,
      color: c.color,
      status: c.status || 'offline',
      activity: c.statusText || '',
      banner: c.color,
      bio: c.statusText || '',
    };
  }

  return {
    id,
    tgId: c.id,
    serverIds,
    category,
    type: c.chatType,
    userId: isDm ? userId : undefined,
    name: c.name,
    initials: c.initials,
    color: c.color,
    hasPhoto: Boolean(c.hasPhoto),
    status: c.status || '',
    statusText: c.statusText || '',
    topic: c.chatType === 'dm' ? (c.statusText || c.handle) : (c.lastMessage || c.handle),
    unread: c.unread || 0,
    muted: false,
  };
}

export function mapRustMessage(m) {
  const chatId = `tg-${m.chatId}`;
  const authorId = m.outgoing ? 'me' : `tg-u-${m.authorId}`;
  if (m.outgoing) {
    // Keep current user synced so own messages never display "Unknown"!
    if (!state.users.me) state.users.me = state.user;
    if (m.authorName && state.users.me.name === 'Вы') {
      state.users.me.name = m.authorName;
      state.users.me.initials = m.authorInitials;
    }
    if (m.authorId && !state.users.me.tgId) {
      state.users.me.tgId = m.authorId;
    }
  } else if (!state.users[authorId]) {
    state.users[authorId] = {
      id: authorId,
      tgId: m.authorId,
      name: m.authorName || 'Telegram User',
      handle: `id:${m.authorId}`,
      initials: m.authorInitials || '?',
      color: m.authorColor || '#5865f2',
      status: 'offline',
      banner: m.authorColor || '#5865f2',
      bio: '',
    };
  }

  const dur = m.mediaDuration || 12;
  const durStr = `0:${String(Math.min(59, Math.max(1, dur))).padStart(2, '0')}`;

  return {
    id: `tg-m-${m.id}`,
    tgMsgId: m.id,
    chatId,
    tgChatId: m.chatId,
    authorId,
    tgAuthorId: m.authorId,
    time: m.time,
    shortTime: m.shortTime,
    date: m.date,
    text: m.text || '',
    replyTo: m.replyToId ? { id: `tg-m-${m.replyToId}`, authorId, snippet: '...' } : undefined,
    mediaKind: m.mediaKind || null,
    mediaName: m.mediaName || null,
    mediaMime: m.mediaMime || null,
    mediaSize: m.mediaSize || null,
    mediaDuration: m.mediaDuration || null,
    voice: m.mediaKind === 'voice'
      ? {
          duration: durStr,
          durationSec: dur,
          bars: [28, 52, 74, 88, 60, 42, 78, 92, 66, 48, 36, 72, 86, 70, 50, 34, 62, 82, 46, 30, 56, 68, 40, 26],
        }
      : undefined,
    edited: m.edited,
    editHistory: m.editHistory || [],
    deleted: m.deleted,
    deletedAt: m.deletedAt || undefined,
    deletedBy: m.deletedBy || undefined,
    reactions: [],
  };
}
