// Telecord State & Tauri-ready Backend Adapter (2026 Visual Refresh)
import { CURRENT_USER, SERVERS, USERS, INITIAL_CHATS, INITIAL_MESSAGES } from './mockData.js';
import { detectDefaultLang } from './i18n.js';

const STORAGE_KEY = 'telecord_v3_settings';

const DEFAULT_SETTINGS = {
  lang: detectDefaultLang(),
  theme: 'dark', // 'dark' | 'ash' | 'onyx' | 'light'
  font: 'inter', // 'inter' | 'manrope' | 'jakarta' | 'grotesk' | 'mono'
  density: 'default', // 'compact' | 'default' | 'spacious'
  sidebarWidth: 240,
  ghostMode: false,
  mutedApp: false,
  ghostNoRead: true,
  ghostNoTyping: true,
  ghostNoOnline: true,
  saveDeletedOthers: true,
  saveDeletedSelf: true,
  saveEditHistory: true,
  strikeDeletedText: false,
  showMembers: window.innerWidth > 1080,
  customColors: {
    rail: '',
    sidebar: '',
    chat: '',
    members: '',
  },
  customCss: '',
  apiId: '',
  apiHash: '',
};

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

const IS_TAURI = Boolean(window.__TAURI__?.core?.invoke);

const TAURI_SERVERS = [
  { id: 'home', name: 'Личные сообщения', icon: 'home', isHome: true },
  { id: 'srv-dev', name: 'Группы', initials: 'ГР', color: '#5865f2', icon: 'members' },
  { id: 'srv-channels', name: 'Каналы', initials: 'КН', color: '#ea580c', icon: 'announce' },
  { id: 'srv-all', name: 'Все чаты', initials: 'TG', color: '#2aabee', icon: 'folder' },
];

const INITIAL_ME = IS_TAURI
  ? { id: 'me', tgId: null, name: 'Вы', handle: '@me', initials: 'ВЫ', color: '#5865f2', banner: '#3b42a8', status: 'online', activity: '', bio: '' }
  : CURRENT_USER;

export const state = {
  user: INITIAL_ME,
  servers: IS_TAURI ? TAURI_SERVERS : SERVERS,
  users: IS_TAURI ? { me: INITIAL_ME } : USERS,
  chats: IS_TAURI ? [] : structuredClone(INITIAL_CHATS),
  messagesByChat: IS_TAURI ? {} : structuredClone(INITIAL_MESSAGES),
  avatars: {},     // peerId -> dataUrl | null
  mediaCache: {},  // `${chatId}:${msgId}` -> MediaPayload | 'loading' | 'error'
  pendingFile: null, // { name, base64, mime, size, isPhoto, previewUrl }
  settings: loadSettings(),

  activeServerId: IS_TAURI ? 'srv-all' : 'srv-dev',
  activeChatId: IS_TAURI ? null : 'ch-gentoo',
  folderOpen: false,
  searchQuery: '',
  searchFilter: 'all',
  inboxTab: 'deleted',
  activePopover: null,
  silentSend: false,
  replyToMsg: null,
  editingMsg: null,
  expandedHistoryIds: new Set(),
  playingVoiceId: null,
  settingsTab: 'appearance',
  userNotes: {},
  lastSentMsgId: null,
  lastDeletedMsgId: null,
  lastReactedKey: null,
};

export function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.settings));
  } catch { /* ignore */ }
}

const FONT_STACKS = {
  inter: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  manrope: "'Manrope', 'Inter', sans-serif",
  jakarta: "'Plus Jakarta Sans', 'Inter', sans-serif",
  grotesk: "'Space Grotesk', 'Inter', sans-serif",
  mono: "'JetBrains Mono', ui-monospace, monospace",
};

export function applyVisualSettings() {
  const root = document.documentElement;
  root.setAttribute('lang', state.settings.lang || 'en');
  root.setAttribute('data-theme', state.settings.theme);
  root.setAttribute('data-density', state.settings.density);
  root.style.setProperty('--font-primary', FONT_STACKS[state.settings.font] || FONT_STACKS.inter);
  if (state.settings.sidebarWidth) {
    root.style.setProperty('--sidebar-width', `${state.settings.sidebarWidth}px`);
  }
  const c = state.settings.customColors || {};
  const setOrRemove = (prop, val) => {
    if (val) root.style.setProperty(prop, val);
    else root.style.removeProperty(prop);
  };
  setOrRemove('--bg-base-lowest', c.rail);
  setOrRemove('--bg-sidebar', c.sidebar);
  setOrRemove('--bg-base-lower', c.chat);
  setOrRemove('--bg-members', c.members);

  const customEl = document.getElementById('user-custom-css');
  if (customEl) customEl.textContent = state.settings.customCss || '';
}

export const backend = {
  isTauri: () => Boolean(window.__TAURI__),

  getAllDeleted() {
    const res = [];
    for (const chat of state.chats) {
      for (const m of state.messagesByChat[chat.id] || []) {
        if (m.deleted) res.push({ ...m, _chatName: chat.name, _chatId: chat.id, _chatType: chat.type });
      }
    }
    return res;
  },

  getAllEdited() {
    const res = [];
    for (const chat of state.chats) {
      for (const m of state.messagesByChat[chat.id] || []) {
        if (m.edited) res.push({ ...m, _chatName: chat.name, _chatId: chat.id, _chatType: chat.type });
      }
    }
    return res;
  },

  sendMessage(chatId, text, { replyTo, silent }) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const msg = {
      id: `m-${Date.now()}`,
      chatId,
      authorId: state.user.id,
      time: `Сегодня, в ${hh}:${mm}`,
      shortTime: `${hh}:${mm}`,
      date: '19 декабря 2026 г.',
      text,
      silent: Boolean(silent),
      replyTo: replyTo ? { id: replyTo.id, authorId: replyTo.authorId, snippet: replyTo.text.slice(0, 90) } : undefined,
      reactions: [],
    };
    if (!state.messagesByChat[chatId]) state.messagesByChat[chatId] = [];
    state.messagesByChat[chatId].push(msg);
    state.lastSentMsgId = msg.id;
    return msg;
  },

  editMessage(chatId, msgId, newText) {
    const msg = (state.messagesByChat[chatId] || []).find(m => m.id === msgId);
    if (!msg || msg.text === newText) return null;
    if (state.settings.saveEditHistory) {
      if (!msg.editHistory) msg.editHistory = [];
      msg.editHistory.push({ time: msg.shortTime, text: msg.text });
    }
    msg.text = newText;
    msg.edited = true;
    return msg;
  },

  markDeleted(chatId, msgId, deletedBy = 'me') {
    const list = state.messagesByChat[chatId] || [];
    const idx = list.findIndex(m => m.id === msgId);
    if (idx === -1) return null;
    const msg = list[idx];
    const keep = (deletedBy === 'me' && state.settings.saveDeletedSelf)
      || (deletedBy === 'other' && state.settings.saveDeletedOthers);
    if (!keep) {
      list.splice(idx, 1);
      return { removed: true };
    }
    const now = new Date();
    msg.deleted = true;
    msg.deletedBy = deletedBy;
    msg.deletedAt = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    state.lastDeletedMsgId = msg.id;
    return { removed: false, msg };
  },

  togglePin(chatId, msgId) {
    const msg = (state.messagesByChat[chatId] || []).find(m => m.id === msgId);
    if (msg) msg.pinned = !msg.pinned;
  },

  toggleReaction(chatId, msgId, emoji) {
    const msg = (state.messagesByChat[chatId] || []).find(m => m.id === msgId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = [];
    const found = msg.reactions.find(r => r.emoji === emoji);
    if (found) {
      if (found.me) {
        found.me = false;
        found.count -= 1;
        if (found.count <= 0) msg.reactions = msg.reactions.filter(r => r.emoji !== emoji);
      } else {
        found.me = true;
        found.count += 1;
        state.lastReactedKey = `${msgId}:${emoji}`;
      }
    } else {
      msg.reactions.push({ emoji, count: 1, me: true });
      state.lastReactedKey = `${msgId}:${emoji}`;
    }
  },
};
