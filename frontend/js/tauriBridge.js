// Tauri v2 IPC Bridge (real Rust MTProto + SQLite when running inside Tauri)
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

export function mapRustChat(c) {
  const id = `tg-${c.id}`;
  const isDm = c.chatType === 'dm';
  const isChannel = c.chatType === 'channel';
  const serverIds = isDm
    ? ['home', 'srv-all']
    : isChannel
      ? ['srv-channels', 'srv-all']
      : ['srv-dev', 'srv-all'];
  const category = isDm ? 'ЛИЧНЫЕ СООБЩЕНИЯ' : isChannel ? 'КАНАЛЫ' : 'ГРУППЫ И ТОПИКИ';

  // Ensure user entry exists for DM right profile panel
  const userId = `tg-u-${c.id}`;
  if (isDm && !state.users[userId]) {
    state.users[userId] = {
      id: userId,
      name: c.name,
      handle: c.handle,
      initials: c.initials,
      color: c.color,
      status: 'online',
      banner: c.color,
      bio: 'Telegram контакт',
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
    topic: c.lastMessage || c.handle,
    unread: c.unread || 0,
    muted: false,
  };
}

export function mapRustMessage(m) {
  const chatId = `tg-${m.chatId}`;
  const authorId = m.outgoing ? 'me' : `tg-u-${m.authorId}`;
  if (!m.outgoing && !state.users[authorId]) {
    state.users[authorId] = {
      id: authorId,
      name: m.authorName,
      handle: `id:${m.authorId}`,
      initials: m.authorInitials,
      color: m.authorColor,
      status: 'online',
      banner: m.authorColor,
      bio: '',
    };
  }
  return {
    id: `tg-m-${m.id}`,
    tgMsgId: m.id,
    chatId,
    tgChatId: m.chatId,
    authorId,
    time: m.time,
    shortTime: m.shortTime,
    date: m.date,
    text: m.text || '[Медиа]',
    replyTo: m.replyToId ? { id: `tg-m-${m.replyToId}`, authorId, snippet: 'Ответ на сообщение' } : undefined,
    edited: m.edited,
    editHistory: m.editHistory || [],
    deleted: m.deleted,
    deletedAt: m.deletedAt || undefined,
    deletedBy: m.deletedBy || undefined,
    reactions: [],
  };
}
