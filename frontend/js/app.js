import { Icons, renderAvatarSVG } from './icons.js';
import { state, backend, saveSettings, applyVisualSettings } from './state.js';
import { isTauriRuntime, invoke, listenTelecordEvents, mapRustChat, mapRustMessage } from './tauriBridge.js';

let authState = { step: 'disconnected', phone: '', hint: '', error: '', busy: false };

const EMOJIS = ['😂', '🔥', '❤️', '👀', '🦀', '⚡', '💀', '👍', '👎', '🤔', '🎉', '🚀', '😎', '🙏', '✅', '❌', '🤡', '💯', '👾', '👻', '✨'];
const HOVER_FACES = ['😀', '😎', '🥳', '🤩', '😂', '😈', '👻', '🔥', '🦀', '👾', '🫠', '🫡', '😏', '🤯'];

// Smooth 60fps rAF Voice Player (ZERO DOM re-renders while playing!)
const voicePlayer = {
  msgId: null,
  progress: 0, // 0..1
  durationSec: 24,
  rafId: null,
  lastTs: 0,
};

function stopVoiceLoop() {
  if (voicePlayer.rafId) {
    cancelAnimationFrame(voicePlayer.rafId);
    voicePlayer.rafId = null;
  }
}

function updateVoiceDOM(msgId) {
  const card = document.querySelector(`.dc-voice[data-voice-card="${msgId}"]`);
  if (!card) return;
  const isPlaying = voicePlayer.msgId === msgId && voicePlayer.rafId !== null;
  const pct = voicePlayer.msgId === msgId ? voicePlayer.progress * 100 : 0;
  card.style.setProperty('--voice-pct', `${pct.toFixed(2)}%`);
  const btn = card.querySelector('.dc-voice-play');
  if (btn) btn.innerHTML = isPlaying ? Icons.pause : Icons.play;
  const dur = card.querySelector('.dc-voice-dur');
  if (dur) {
    const sec = isPlaying || pct > 0
      ? Math.min(voicePlayer.durationSec, Math.floor(voicePlayer.progress * voicePlayer.durationSec))
      : voicePlayer.durationSec;
    dur.textContent = `0:${String(sec).padStart(2, '0')}`;
  }
}

function toggleVoicePlayback(msgId) {
  // Pause current if same
  if (voicePlayer.msgId === msgId && voicePlayer.rafId !== null) {
    stopVoiceLoop();
    updateVoiceDOM(msgId);
    return;
  }
  // Stop previous message if different
  const prevId = voicePlayer.msgId;
  stopVoiceLoop();
  if (prevId && prevId !== msgId) {
    voicePlayer.msgId = null;
    voicePlayer.progress = 0;
    updateVoiceDOM(prevId);
  }

  voicePlayer.msgId = msgId;
  if (voicePlayer.progress >= 1) voicePlayer.progress = 0;
  voicePlayer.lastTs = performance.now();

  const tick = (now) => {
    const dt = (now - voicePlayer.lastTs) / 1000;
    voicePlayer.lastTs = now;
    voicePlayer.progress = Math.min(1, voicePlayer.progress + dt / voicePlayer.durationSec);
    updateVoiceDOM(msgId);
    if (voicePlayer.progress >= 1) {
      stopVoiceLoop();
      voicePlayer.progress = 0;
      voicePlayer.msgId = null;
      updateVoiceDOM(msgId);
      return;
    }
    voicePlayer.rafId = requestAnimationFrame(tick);
  };

  voicePlayer.rafId = requestAnimationFrame(tick);
  updateVoiceDOM(msgId);
}

function scrubVoice(msgId, ratio) {
  const clamped = Math.max(0, Math.min(1, ratio));
  voicePlayer.msgId = msgId;
  voicePlayer.progress = clamped;
  updateVoiceDOM(msgId);
}

const THEMES = [
  { id: 'ash', name: 'Пепельная (Classic)', desc: '#2b2d31 / #313338', side: '#2b2d31', bg: '#313338' },
  { id: 'dark', name: 'Тёмная (Refresh)', desc: '#161619 / #1c1d22', side: '#161619', bg: '#1c1d22' },
  { id: 'onyx', name: 'Оникс (OLED)', desc: '#000 / #0e0e11', side: '#070709', bg: '#0e0e11' },
  { id: 'light', name: 'Светлая', desc: '#f2f3f5 / #fff', side: '#f2f3f5', bg: '#ffffff' },
];

function esc(s = '') {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatText(raw = '') {
  let html = esc(raw);
  html = html.replace(/`([^`]+)`/g, '<code class="inline">$1</code>');
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|\s)(@[a-zA-Z0-9_]+)/g, '$1<span class="mention">$2</span>');
  return html;
}

function getUser(id) {
  return state.users[id] || { id, name: 'Unknown', handle: '@unknown', initials: '?', color: '#5865f2', status: 'offline' };
}

function getActiveChat() {
  return state.chats.find(c => c.id === state.activeChatId) || state.chats[0];
}

function getActiveServer() {
  return state.servers.find(s => s.id === state.activeServerId) || state.servers[0];
}

function toast(text) {
  const box = document.getElementById('dc-toasts');
  const el = document.createElement('div');
  el.className = 'dc-toast';
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 240);
  }, 2400);
}

// ---------- 0. Render 2025/2026 Top App Bar (Centered Server + Right Inbox) ----------
function renderTopbar({ animate = false } = {}) {
  const el = document.getElementById('dc-topbar');
  const srv = getActiveServer();
  const delCount = backend.getAllDeleted().length;

  el.innerHTML = `
    <div class="dc-topbar-brand">
      ${Icons.home}
      <span>Telecord</span>
    </div>
    <div class="dc-topbar-center ${animate ? 'anim-in' : ''}">
      <span class="dc-topbar-srv-dot" style="background:${srv.color || 'var(--brand)'}">${Icons[srv.icon] || Icons.home}</span>
      <span>${esc(srv.name)}</span>
    </div>
    <div class="dc-topbar-right">
      <button class="dc-topbar-btn ${state.activePopover === 'inbox' ? 'active' : ''}" id="btn-inbox" title="Входящие и архив удалёнок (${delCount})">
        ${Icons.inbox}
        ${delCount > 0 ? '<span class="mini-dot"></span>' : ''}
      </button>
    </div>
  `;
}

// ---------- 1. Render Guilds Rail (+ Expandable Discord Server Folder!) ----------
function renderGuilds() {
  const el = document.getElementById('dc-guilds');
  const homeSrv = state.servers[0];
  const devSrv = state.servers[1];
  const folderServers = state.servers.slice(2); // Channels & All TG inside a Discord expandable folder!

  const renderServerBtn = (srv) => {
    const active = state.activeServerId === srv.id;
    const unreadSum = state.chats
      .filter(c => c.serverIds.includes(srv.id) && !c.muted)
      .reduce((acc, c) => acc + (c.unread || 0), 0);
    const cls = ['dc-guild-item', active ? 'active' : '', unreadSum > 0 ? 'unread' : ''].filter(Boolean).join(' ');
    return `
      <div class="${cls}" data-tooltip="${esc(srv.name)}">
        <div class="dc-guild-pill"></div>
        <button class="dc-guild-btn ${srv.isHome ? 'home-btn' : ''}" data-server-id="${srv.id}" aria-label="${esc(srv.name)}">
          ${Icons[srv.icon] || esc(srv.initials || '?')}
          ${unreadSum > 0 ? `<span class="dc-guild-badge">${unreadSum > 99 ? '99+' : unreadSum}</span>` : ''}
        </button>
      </div>
    `;
  };

  el.innerHTML = `
    ${renderServerBtn(homeSrv)}
    <div class="dc-guild-sep"></div>
    ${renderServerBtn(devSrv)}
    <div class="dc-folder-wrap ${state.folderOpen ? 'open' : ''}" id="dc-folder-wrap">
      <button class="dc-folder-toggle" id="btn-toggle-folder" title="Папка Telegram">
        <span class="dc-folder-icon-open">${Icons.folder}</span>
        <div class="dc-folder-mini-grid">
          <span class="dc-folder-mini-dot" style="background:#ea580c">К</span>
          <span class="dc-folder-mini-dot" style="background:#2aabee">T</span>
          <span class="dc-folder-mini-dot" style="background:#5865f2">R</span>
          <span class="dc-folder-mini-dot" style="background:#23a55a">+</span>
        </div>
      </button>
      <div class="dc-folder-children-wrap">
        <div class="dc-folder-children">
          ${folderServers.map(renderServerBtn).join('')}
        </div>
      </div>
    </div>
    <div class="dc-guild-item" data-tooltip="Добавить папку Telegram">
      <div class="dc-guild-pill"></div>
      <button class="dc-guild-btn green-btn" id="btn-add-folder">${Icons.plus}</button>
    </div>
  `;
}

// ---------- 2. Render Channel / DM Sidebar + Floating Dock ----------
function renderSidebar({ animate = false } = {}) {
  const srv = getActiveServer();
  const sidebarEl = document.getElementById('dc-sidebar');
  const headerEl = document.getElementById('dc-sidebar-header');
  const listEl = document.getElementById('dc-channels');

  sidebarEl.classList.toggle('anim-in', animate);
  listEl.classList.toggle('anim-in', animate);

  if (srv.isHome) {
    headerEl.innerHTML = `<button class="dc-sidebar-search-btn" id="btn-qs-open">Найти или начать беседу</button>`;
  } else {
    headerEl.innerHTML = `
      <span class="dc-sidebar-title">${esc(srv.name)}</span>
      <span style="color:var(--interactive-normal);display:flex;width:16px;height:16px">${Icons.chevron}</span>
    `;
  }

  const chats = state.chats.filter(c => c.serverIds.includes(srv.id));
  const map = new Map();
  for (const c of chats) {
    if (!map.has(c.category)) map.set(c.category, []);
    map.get(c.category).push(c);
  }

  let html = '';
  let rowIdx = 0;
  for (const [catName, items] of map.entries()) {
    html += `
      <div class="dc-cat">
        <div class="dc-cat-head" data-toggle-cat="1">
          <div class="dc-cat-left">
            <span class="dc-cat-chevron">${Icons.chevron}</span>
            <span>${esc(catName)}</span>
          </div>
        </div>
        <div class="dc-cat-list-wrap">
          <div class="dc-cat-list">
            ${items.map(item => renderSidebarRow(item, rowIdx++)).join('')}
          </div>
        </div>
      </div>
    `;
  }
  listEl.innerHTML = html;

  renderDock();
}

function renderSidebarRow(chat, idx = 0) {
  const active = state.activeChatId === chat.id;
  if (chat.type === 'dm' || chat.type === 'saved') {
    const u = getUser(chat.userId);
    const av = chat.type === 'saved'
      ? renderAvatarSVG({ initials: '★', color: '#5865f2', size: 32 })
      : renderAvatarSVG({ initials: u.initials, color: u.color, status: u.status, size: 32 });
    return `
      <div class="dc-dm-row ${active ? 'active' : ''} ${chat.unread > 0 ? 'unread' : ''}" style="--i:${idx}" data-chat-id="${chat.id}">
        <div class="dc-avatar-box">${av}</div>
        <div class="dc-dm-info">
          <div class="dc-dm-name">${esc(chat.name)}</div>
          ${chat.topic ? `<div class="dc-dm-sub">${esc(chat.topic)}</div>` : ''}
        </div>
        ${chat.unread > 0 ? `<span class="dc-mention-badge">${chat.unread}</span>` : ''}
      </div>
    `;
  }

  const icon = chat.type === 'channel' ? Icons.announce : Icons.hash;
  return `
    <div class="dc-ch-row ${active ? 'active' : ''} ${chat.unread > 0 && !chat.muted ? 'unread' : ''} ${chat.muted ? 'muted' : ''}" style="--i:${idx}" data-chat-id="${chat.id}">
      <span class="dc-ch-icon">${icon}</span>
      <span class="dc-ch-name">${esc(chat.name)}</span>
      ${chat.unread > 0 && !chat.muted ? `<span class="dc-mention-badge">${chat.unread}</span>` : ''}
    </div>
  `;
}

function renderDock({ animateGhost = false } = {}) {
  const dock = document.getElementById('dc-dock');
  const ghost = state.settings.ghostMode;
  dock.classList.toggle('ghost-glow', ghost);
  const muted = state.settings.mutedApp;
  const av = renderAvatarSVG({
    initials: state.user.initials,
    color: state.user.color,
    status: ghost ? 'ghost' : state.user.status,
    size: 32,
  });

  dock.innerHTML = `
    ${ghost ? `
      <div class="dc-ghost-bar ${animateGhost ? 'anim-in' : ''}">
        <div>
          <div class="dc-ghost-bar-title">Ghost Mode активен</div>
          <div class="dc-ghost-bar-sub">Чтение, онлайн и набор скрыты</div>
        </div>
        <button class="dc-icon-btn" id="btn-ghost-off" title="Выключить Ghost Mode" style="width:28px;height:28px">${Icons.close}</button>
      </div>
    ` : ''}
    <div class="dc-user-bar">
      <div class="dc-user-me" data-user-popout="me" title="Профиль">
        <div class="dc-avatar-box">${av}</div>
        <div class="dc-user-me-text">
          <div class="dc-user-me-name">${esc(state.user.name)}</div>
          <div class="dc-sub-flip">
            <div class="dc-sub-flip-track">
              <span class="dc-sub-line">${ghost ? 'Призрак' : 'В сети'}</span>
              <span class="dc-sub-line">${esc(state.user.handle)}</span>
            </div>
          </div>
        </div>
      </div>
      <div class="dc-user-btns">
        <button class="dc-icon-btn ${ghost ? 'ghost-on' : ''}" id="btn-toggle-ghost" title="Режим призрака (Ghost Mode)">${Icons.ghost}</button>
        <button class="dc-icon-btn ${muted ? 'muted-on' : ''}" id="btn-toggle-mute" title="${muted ? 'Включить звуки' : 'Отключить звуки'}">${muted ? Icons.bellOff : Icons.bell}</button>
        <button class="dc-icon-btn" id="btn-open-settings" title="Настройки пользователя">${Icons.settings}</button>
      </div>
    </div>
  `;
}

// ---------- 3. Render 48px Channel Header ----------
function renderHeader({ animate = false } = {}) {
  const chat = getActiveChat();
  const header = document.getElementById('dc-header');
  const icon = chat.type === 'dm' ? Icons.at
    : chat.type === 'channel' ? Icons.announce
    : chat.type === 'saved' ? Icons.bookmark
    : Icons.hash;

  header.innerHTML = `
    <div class="dc-header-left ${animate ? 'anim-in' : ''}">
      <span class="dc-header-icon">${icon}</span>
      <span class="dc-header-title">${esc(chat.name)}</span>
      ${chat.topic ? `<div class="dc-header-sep"></div><span class="dc-header-topic">${esc(chat.topic)}</span>` : ''}
    </div>
    <div class="dc-header-right">
      ${state.settings.ghostMode && chat.unread > 0 ? `
        <button class="dc-icon-btn" id="btn-mark-read" title="Отправить галочки прочтения вручную (${chat.unread})">
          ${Icons.checkDouble}
        </button>
      ` : ''}
      <button class="dc-icon-btn ${state.activePopover === 'pins' ? 'active' : ''}" id="btn-pins" title="Закреплённые сообщения">
        ${Icons.pin}
      </button>
      <button class="dc-icon-btn ${state.settings.showMembers && !state.searchQuery ? 'active' : ''}" id="btn-toggle-members" title="Список участников / профиль">
        ${Icons.members}
      </button>
      <div class="dc-search-box ${state.searchQuery ? 'has-query' : ''}">
        <input type="text" id="dc-header-search" class="dc-search-input" placeholder="Поиск" value="${esc(state.searchQuery)}" />
        ${state.searchQuery
          ? `<button class="dc-search-clear" id="btn-search-clear" title="Очистить">${Icons.close}</button>`
          : `<span class="dc-search-icon">${Icons.search}</span>`
        }
      </div>
    </div>
  `;
}

// ---------- 4. Render Messages ----------
function renderMessages({ scrollToBottom = false, animateFeed = false } = {}) {
  const chat = getActiveChat();
  const list = state.messagesByChat[chat.id] || [];
  const inner = document.getElementById('dc-messages-inner');
  const scroller = document.getElementById('dc-messages-scroller');

  inner.classList.remove('anim-in');
  if (animateFeed) {
    void inner.offsetWidth;
    inner.classList.add('anim-in');
  }

  const input = document.getElementById('dc-input');
  input.placeholder = chat.type === 'dm'
    ? `Написать @${chat.name}`
    : chat.type === 'saved'
      ? 'Написать в Избранное'
      : `Написать в #${chat.name}`;

  const typingEl = document.getElementById('dc-typing');
  typingEl.innerHTML = chat.typing
    ? `<span class="dc-dots"><span></span><span></span><span></span></span><span><strong>${esc(chat.typing)}</strong> печатает...</span>`
    : '';

  const welcomeIcon = chat.type === 'dm'
    ? `<div class="dc-welcome-avatar">${renderAvatarSVG({ initials: getUser(chat.userId).initials, color: getUser(chat.userId).color, size: 80 })}</div>`
    : `<div class="dc-welcome-icon">${chat.type === 'channel' ? Icons.announce : chat.type === 'saved' ? Icons.bookmark : Icons.hash}</div>`;

  let html = `
    <div class="dc-welcome">
      ${welcomeIcon}
      <h2>${chat.type === 'group' ? `Добро пожаловать в #${esc(chat.name)}!` : esc(chat.name)}</h2>
      <p>${esc(chat.topic || 'Это самое начало истории сообщений.')}</p>
    </div>
  `;

  let lastDate = null;
  let lastAuthor = null;

  for (const m of list) {
    if (m.date && m.date !== lastDate) {
      html += `<div class="dc-divider"><span>${esc(m.date)}</span></div>`;
      lastDate = m.date;
      lastAuthor = null;
    }
    if (m.isFirstUnread && chat.unread > 0) {
      html += `<div class="dc-divider new-unread"><span class="new-pill">НОВОЕ</span></div>`;
      lastAuthor = null;
    }
    const isStart = m.authorId !== lastAuthor || Boolean(m.replyTo);
    html += renderMessageRow(m, isStart);
    lastAuthor = m.authorId;
  }

  inner.innerHTML = html;
  state.lastSentMsgId = null;
  state.lastDeletedMsgId = null;
  state.lastReactedKey = null;

  if (scrollToBottom) {
    requestAnimationFrame(() => {
      scroller.scrollTop = scroller.scrollHeight;
    });
  }
}

function renderMessageRow(m, isStart) {
  const author = getUser(m.authorId);
  const strike = m.deleted && state.settings.strikeDeletedText ? 'strike' : '';
  const expanded = state.expandedHistoryIds.has(m.id);

  const rowCls = [
    'dc-msg',
    isStart ? 'group-start' : '',
    m.deleted ? 'deleted' : '',
    m.replyTo ? 'has-reply' : '',
    state.lastSentMsgId === m.id ? 'just-sent' : '',
    state.lastDeletedMsgId === m.id ? 'just-deleted' : '',
    strike,
  ].filter(Boolean).join(' ');

  let replyHtml = '';
  if (m.replyTo) {
    const ru = getUser(m.replyTo.authorId);
    replyHtml = `
      <div class="dc-reply-ref" data-scroll-msg="${m.replyTo.id}">
        <span class="dc-reply-mini-av" style="background:${ru.color}">${esc(ru.initials)}</span>
        <span class="dc-reply-user" style="color:${ru.roleColor || 'var(--header-primary)'}">@${esc(ru.name)}</span>
        <span class="dc-reply-text">${esc(m.replyTo.snippet)}</span>
      </div>
    `;
  }

  const avatarHtml = isStart
    ? `<div class="dc-msg-avatar" data-user-popout="${author.id}">${renderAvatarSVG({ initials: author.initials, color: author.color, size: 40 })}</div>`
    : `<span class="dc-msg-mini-time">${esc(m.shortTime)}</span>`;

  const headHtml = isStart ? `
    <div class="dc-msg-head">
      <span class="dc-msg-author" data-user-popout="${author.id}" style="${author.roleColor ? `color:${author.roleColor}` : ''}">${esc(author.name)}</span>
      ${author.isBot ? `<span class="dc-bot-tag">APP</span>` : ''}
      <span class="dc-msg-time">${esc(m.time)}</span>
      ${m.silent ? `<span class="dc-msg-time" title="Тихое сообщение">🔕</span>` : ''}
    </div>
  ` : '';

  const editedTag = m.edited
    ? `<button class="dc-edited-tag" data-toggle-hist="${m.id}" title="История правок">(изменено)</button>`
    : '';
  const deletedTag = m.deleted
    ? `<span class="dc-deleted-tag" title="Сохранено локальным кэшем">(удалено · ${esc(m.deletedAt || m.shortTime)})</span>`
    : '';

  const codeHtml = m.codeBlock ? `
    <div class="dc-codeblock">
      <div class="dc-codeblock-top">
        <span>${esc(m.codeBlock.lang)}</span>
        <button data-copy-code="${m.id}" style="color:var(--interactive-normal);font-size:11px">Копировать</button>
      </div>
      <pre><code>${esc(m.codeBlock.code)}</code></pre>
    </div>
  ` : '';

  const imgHtml = m.mediaImage ? `
    <div class="dc-embed-img" data-lightbox="${m.id}">
      <div class="dc-embed-img-box" style="background:${m.mediaImage.gradient}">
        <div style="font-weight:700;color:#fff;font-size:16px">${esc(m.mediaImage.subtitle)}</div>
        <div style="font-size:12px;color:rgba(255,255,255,0.8)">${esc(m.mediaImage.title)} · ${esc(m.mediaImage.size)}</div>
      </div>
    </div>
  ` : '';

  const isVoicePlaying = voicePlayer.msgId === m.id && voicePlayer.rafId !== null;
  const voicePct = voicePlayer.msgId === m.id ? (voicePlayer.progress * 100).toFixed(2) : '0';
  const barsHtml = m.voice ? m.voice.bars.map(h => `<span style="height:${Math.max(18, h)}%"></span>`).join('') : '';
  const voiceHtml = m.voice ? `
    <div class="dc-voice" data-voice-card="${m.id}" style="--voice-pct:${voicePct}%">
      <button type="button" class="dc-voice-play" data-voice="${m.id}" aria-label="Воспроизвести">${isVoicePlaying ? Icons.pause : Icons.play}</button>
      <div class="dc-voice-wave-box" data-voice-scrub="${m.id}" title="Кликните для перемотки">
        <div class="dc-voice-wave-layer">${barsHtml}</div>
        <div class="dc-voice-wave-layer fill">${barsHtml}</div>
      </div>
      <span class="dc-voice-dur">${esc(m.voice.duration)}</span>
    </div>
  ` : '';

  const histHtml = expanded && m.editHistory?.length ? `
    <div class="dc-edit-log">
      ${m.editHistory.map(h => `
        <div class="dc-edit-log-item">
          <span class="dc-edit-log-time">${esc(h.time)}</span>
          <span class="dc-edit-log-text">${esc(h.text)}</span>
        </div>
      `).join('')}
    </div>
  ` : '';

  const reactsHtml = m.reactions?.length ? `
    <div class="dc-reactions">
      ${m.reactions.map(r => {
        const pop = state.lastReactedKey === `${m.id}:${r.emoji}` ? 'pop' : '';
        return `
          <button class="dc-reaction ${r.me ? 'me' : ''} ${pop}" data-react-msg="${m.id}" data-react-emoji="${esc(r.emoji)}">
            <span>${r.emoji}</span>
            <span class="cnt">${r.count}</span>
          </button>
        `;
      }).join('')}
    </div>
  ` : '';

  return `
    <div class="${rowCls}" id="msg-${m.id}" data-msg-id="${m.id}" data-chat-id="${m.chatId}">
      <div class="dc-msg-toolbar">
        <button class="dc-tb-btn" data-react-msg="${m.id}" data-react-emoji="😂" title="😂">😂</button>
        <button class="dc-tb-btn" data-react-msg="${m.id}" data-react-emoji="🔥" title="🔥">🔥</button>
        <button class="dc-tb-btn" data-react-msg="${m.id}" data-react-emoji="❤️" title="❤️">❤️</button>
        <div class="dc-tb-sep"></div>
        <button class="dc-tb-btn" data-reply-msg="${m.id}" title="Ответить">${Icons.reply}</button>
        ${m.authorId === 'me' && !m.deleted ? `<button class="dc-tb-btn" data-edit-msg="${m.id}" title="Изменить">${Icons.edit}</button>` : ''}
        <button class="dc-tb-btn" data-open-more="${m.id}" title="Ещё">${Icons.more}</button>
      </div>
      ${replyHtml}
      ${avatarHtml}
      ${headHtml}
      <div class="dc-msg-body">${formatText(m.text)}${editedTag}${deletedTag}</div>
      ${codeHtml}
      ${imgHtml}
      ${voiceHtml}
      ${histHtml}
      ${reactsHtml}
    </div>
  `;
}

// ---------- 5. Right Panel ----------
function renderRightPanel({ animate = false } = {}) {
  const el = document.getElementById('dc-members');
  el.classList.toggle('anim-in', animate);
  if (state.searchQuery.trim()) {
    el.classList.remove('hidden-panel');
    el.classList.add('wide');
    renderSearchPanel(el);
    return;
  }

  el.classList.remove('wide');
  if (!state.settings.showMembers) {
    el.classList.add('hidden-panel');
    return;
  }
  el.classList.remove('hidden-panel');

  const chat = getActiveChat();
  if (chat.type === 'group' && chat.memberIds) {
    const members = chat.memberIds.map(getUser);
    const online = members.filter(u => u.status !== 'offline');
    const offline = members.filter(u => u.status === 'offline');

    let mIdx = 0;
    const groupHtml = (title, arr, isOff = false) => arr.length ? `
      <div class="dc-member-cat">${title} — ${arr.length}</div>
      ${arr.map(u => `
        <div class="dc-member-row ${isOff ? 'offline' : ''}" style="--i:${mIdx++}" data-user-popout="${u.id}">
          <div class="dc-avatar-box">${renderAvatarSVG({ initials: u.initials, color: u.color, status: u.status, size: 32 })}</div>
          <div style="min-width:0">
            <div class="dc-member-name" style="color:${u.roleColor || 'var(--header-primary)'}">${esc(u.name)} ${u.isBot ? '<span class="dc-bot-tag">APP</span>' : ''}</div>
            ${u.activity ? `<div class="dc-member-activity">${esc(u.activity)}</div>` : ''}
          </div>
        </div>
      `).join('')}
    ` : '';

    el.innerHTML = groupHtml('В сети', online) + groupHtml('Не в сети', offline, true);
    return;
  }

  const u = chat.userId ? getUser(chat.userId) : null;
  if (u) {
    el.innerHTML = `
      <div class="dc-dm-profile">
        <div class="dc-dm-banner" style="background:linear-gradient(135deg, ${u.banner || u.color}, ${u.color})"></div>
        <div class="dc-dm-head-row">
          <div class="dc-dm-avatar-wrap">${renderAvatarSVG({ initials: u.initials, color: u.color, status: u.status, size: 70 })}</div>
          <div class="dc-popout-badges" title="Значки Telecord">
            <span>🦀</span><span>⚡</span>
          </div>
        </div>
        <div class="dc-dm-body">
          <div class="dc-dm-display">${esc(u.name)}</div>
          <div class="dc-dm-handle">${esc(u.handle)}</div>
        </div>
        <div class="dc-dm-card">
          <div class="dc-dm-section-label">О себе</div>
          <div class="dc-dm-bio">${esc(u.bio || 'Пользователь Telegram')}</div>
          ${u.activity ? `
            <div class="dc-popout-sep"></div>
            <div class="dc-dm-section-label">Активность</div>
            <div class="dc-dm-bio">${esc(u.activity)}</div>
          ` : ''}
        </div>
      </div>
    `;
  } else {
    el.innerHTML = `
      <div class="dc-dm-card" style="margin:0">
        <div class="dc-dm-display">#${esc(chat.name)}</div>
        <div class="dc-dm-handle" style="margin-top:4px">${esc(chat.topic || '')}</div>
      </div>
    `;
  }
}

function renderSearchPanel(el) {
  const q = state.searchQuery.trim().toLowerCase();
  const chat = getActiveChat();
  const all = state.messagesByChat[chat.id] || [];
  const hits = all.filter(m => {
    if (state.searchFilter === 'deleted' && !m.deleted) return false;
    if (state.searchFilter === 'edited' && !m.edited) return false;
    if (q === 'удалено' || q === 'del') return Boolean(m.deleted);
    if (q === 'изменено') return Boolean(m.edited);
    const author = getUser(m.authorId).name.toLowerCase();
    return m.text.toLowerCase().includes(q) || author.includes(q);
  });

  el.innerHTML = `
    <div class="dc-search-pane-head">
      <div class="dc-search-pane-top">
        <span>Найдено: ${hits.length}</span>
        <button id="btn-search-clear" style="color:var(--text-muted);font-size:12px">Закрыть</button>
      </div>
      <div class="dc-search-chips">
        <button class="dc-chip ${state.searchFilter === 'all' ? 'active' : ''}" data-sfilter="all">Все</button>
        <button class="dc-chip ${state.searchFilter === 'deleted' ? 'active' : ''}" data-sfilter="deleted">Удалённые</button>
        <button class="dc-chip ${state.searchFilter === 'edited' ? 'active' : ''}" data-sfilter="edited">Изменённые</button>
      </div>
    </div>
    <div>
      ${hits.length === 0
        ? `<div style="padding:32px 16px;text-align:center;color:var(--text-muted);font-size:13.5px">Совпадений не найдено</div>`
        : hits.map((m, i) => {
            const u = getUser(m.authorId);
            return `
              <div class="dc-search-hit" style="--i:${i}" data-scroll-msg="${m.id}">
                <div class="dc-search-hit-head">
                  <strong style="color:${u.roleColor || 'var(--header-primary)'}">${esc(u.name)}</strong>
                  <span style="color:${m.deleted ? 'var(--danger-text)' : 'var(--text-muted)'}">${m.deleted ? 'удалено · ' : ''}${esc(m.shortTime)}</span>
                </div>
                <div class="dc-search-hit-text">${esc(m.text)}</div>
              </div>
            `;
          }).join('')
      }
    </div>
  `;
}

// ---------- 6. Popovers (Pins & Topbar Inbox) ----------
function renderHeaderPopover() {
  const pop = document.getElementById('dc-header-popover');
  if (!state.activePopover) {
    pop.classList.add('hidden');
    return;
  }
  pop.classList.remove('hidden');
  pop.style.top = state.activePopover === 'inbox' ? '36px' : '82px';

  if (state.activePopover === 'pins') {
    const chat = getActiveChat();
    const pins = (state.messagesByChat[chat.id] || []).filter(m => m.pinned);
    pop.innerHTML = `
      <div class="dc-popover-head"><span class="dc-popover-title">Закреплённые сообщения</span></div>
      <div class="dc-popover-body scroller">
        ${pins.length === 0
          ? `<div style="padding:32px;text-align:center;color:var(--text-muted);font-size:14px">В этом чате пока нет закрепов.</div>`
          : pins.map(m => {
              const u = getUser(m.authorId);
              return `
                <div class="dc-popover-card" data-jump-chat="${chat.id}" data-jump-msg="${m.id}">
                  <div style="display:flex;justify-content:space-between;margin-bottom:4px;font-size:13px">
                    <strong style="color:${u.roleColor || 'var(--header-primary)'}">${esc(u.name)}</strong>
                    <span style="color:var(--text-muted)">${esc(m.shortTime)}</span>
                  </div>
                  <div style="font-size:13.5px;color:var(--text-default)">${esc(m.text)}</div>
                </div>
              `;
            }).join('')
        }
      </div>
    `;
    return;
  }

  const deleted = backend.getAllDeleted();
  const edited = backend.getAllEdited();
  const items = state.inboxTab === 'deleted' ? deleted : edited;
  pop.innerHTML = `
    <div class="dc-popover-head">
      <div class="dc-popover-tabs">
        <button class="dc-popover-tab ${state.inboxTab === 'deleted' ? 'active' : ''}" data-inbox-tab="deleted">Удалёнки (${deleted.length})</button>
        <button class="dc-popover-tab ${state.inboxTab === 'edited' ? 'active' : ''}" data-inbox-tab="edited">Правки (${edited.length})</button>
      </div>
    </div>
    <div class="dc-popover-body scroller">
      ${items.length === 0
        ? `<div style="padding:32px;text-align:center;color:var(--text-muted);font-size:14px">Пока пусто.</div>`
        : items.map((m, i) => {
            const u = getUser(m.authorId);
            return `
              <div class="dc-popover-card ${m.deleted ? 'deleted' : ''}" style="--i:${i}" data-jump-chat="${m._chatId}" data-jump-msg="${m.id}">
                <div style="display:flex;justify-content:space-between;margin-bottom:4px;font-size:12.5px">
                  <span><strong style="color:${u.roleColor || 'var(--header-primary)'}">${esc(u.name)}</strong> <span style="color:var(--text-muted)">в ${m._chatType === 'dm' ? '@' : '#'}${esc(m._chatName)}</span></span>
                  <span style="color:${m.deleted ? 'var(--danger-text)' : 'var(--text-muted)'}">${m.deleted ? `удалено · ${esc(m.deletedAt)}` : esc(m.shortTime)}</span>
                </div>
                <div style="font-size:13.5px;color:var(--text-default)">${esc(m.text)}</div>
              </div>
            `;
          }).join('')
      }
    </div>
  `;
}

// ---------- 7. Authentic 2025/2026 Discord User Popout ----------
function openUserPopout(userId, anchorEl) {
  const u = getUser(userId);
  const pop = document.getElementById('dc-user-popout');
  const note = state.userNotes[userId] || '';

  pop.innerHTML = `
    <div class="dc-popout-banner" style="background:linear-gradient(135deg, ${u.banner || u.color}, ${u.color})">
      <div class="dc-popout-banner-actions">
        <button class="dc-banner-pill-btn" data-copy-handle="${esc(u.handle)}" title="Скопировать ${esc(u.handle)}">${Icons.copy}</button>
      </div>
    </div>
    <div class="dc-popout-top-row">
      <div class="dc-popout-av">${renderAvatarSVG({ initials: u.initials, color: u.color, status: u.status, size: 76 })}</div>
      ${u.activity
        ? `<div class="dc-status-bubble">${esc(u.activity)}</div>`
        : `<div class="dc-popout-badges"><span>🦀</span><span>⚡</span></div>`
      }
    </div>
    <div class="dc-popout-body">
      <div class="dc-popout-name-row">
        <span class="dc-popout-name">${esc(u.name)}</span>
        ${u.isBot ? '<span class="dc-bot-tag">APP</span>' : ''}
      </div>
      <div class="dc-popout-handle">${esc(u.handle)}</div>
      <div class="dc-popout-sep"></div>
      ${u.bio ? `<div class="dc-popout-bio">${esc(u.bio)}</div>` : ''}
      ${u.role ? `
        <div class="dc-popout-label">Роли</div>
        <div style="margin-bottom:10px;display:flex;gap:4px;flex-wrap:wrap">
          <span class="dc-role-pill"><span class="dc-role-dot" style="background:${u.roleColor || '#5865f2'}"></span>${esc(u.role)}</span>
        </div>
      ` : ''}
      <div class="dc-popout-label">Заметка</div>
      <input class="dc-popout-note" data-user-note="${u.id}" value="${esc(note)}" placeholder="Нажмите, чтобы добавить заметку" />
      ${u.id !== 'me' ? `<input class="dc-popout-msg-input" data-quick-dm="${u.id}" placeholder="Написать @${esc(u.name)}" />` : ''}
    </div>
  `;

  pop.classList.remove('hidden', 'from-left', 'from-right');
  const rect = anchorEl.getBoundingClientRect();
  const popW = 300;
  const popH = pop.offsetHeight || 340;
  const opensToRight = rect.right + 12 + popW < window.innerWidth;
  const left = opensToRight ? rect.right + 12 : Math.max(12, rect.left - popW - 12);
  const top = Math.min(Math.max(40, rect.top), window.innerHeight - popH - 12);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  void pop.offsetWidth;
  pop.classList.add(opensToRight ? 'from-left' : 'from-right');
}

// ---------- 8. Context Menu ----------
function openContextMenu(e, msg) {
  e.preventDefault();
  const menu = document.getElementById('dc-ctx-menu');
  const actions = [
    { label: 'Ответить', icon: Icons.reply, fn: () => { state.replyToMsg = msg; state.editingMsg = null; renderComposerBar({ animate: true }); document.getElementById('dc-input').focus(); } },
    { label: 'Копировать текст', icon: Icons.copy, fn: () => { navigator.clipboard?.writeText(msg.text); toast('Текст скопирован'); } },
    { label: msg.pinned ? 'Открепить сообщение' : 'Закрепить сообщение', icon: Icons.pin, fn: () => { backend.togglePin(msg.chatId, msg.id); toast(msg.pinned ? 'Закреплено' : 'Откреплено'); } },
  ];

  if (msg.authorId === 'me' && !msg.deleted) {
    actions.push({
      label: 'Изменить сообщение',
      icon: Icons.edit,
      fn: () => {
        state.editingMsg = msg;
        state.replyToMsg = null;
        const inp = document.getElementById('dc-input');
        inp.value = msg.text;
        autoResizeInput();
        inp.focus();
        renderComposerBar({ animate: true });
      },
    });
  }

  if (msg.editHistory?.length) {
    actions.push({
      label: 'История редактирований',
      icon: Icons.history,
      fn: () => {
        if (state.expandedHistoryIds.has(msg.id)) state.expandedHistoryIds.delete(msg.id);
        else state.expandedHistoryIds.add(msg.id);
        renderMessages();
      },
    });
  }

  if (!msg.deleted) {
    actions.push({ sep: true });
    actions.push({
      label: msg.authorId === 'me' ? 'Удалить сообщение' : 'Симулировать удаление',
      icon: Icons.trash,
      danger: true,
      fn: async () => {
        if (isTauriRuntime() && msg.tgChatId && msg.tgMsgId && msg.authorId === 'me') {
          try {
            const deletedAt = await invoke('delete_message', { chatId: msg.tgChatId, msgId: msg.tgMsgId });
            msg.deleted = true;
            msg.deletedBy = 'me';
            msg.deletedAt = deletedAt;
            state.lastDeletedMsgId = msg.id;
          } catch (err) {
            toast(`Ошибка удаления: ${err}`);
            return;
          }
        } else {
          backend.markDeleted(msg.chatId, msg.id, msg.authorId === 'me' ? 'me' : 'other');
        }
        renderMessages();
        renderTopbar();
        toast('Удаление перехвачено — сообщение оставлено в кэше');
      },
    });
  }

  menu.innerHTML = `
    <div class="dc-ctx-reacts">
      ${['😂', '🔥', '❤️', '👀'].map(em => `<button class="dc-ctx-react-btn" data-ctx-react="${em}">${em}</button>`).join('')}
    </div>
    ${actions.map((a, i) => a.sep
      ? '<div class="dc-ctx-sep"></div>'
      : `<button class="dc-ctx-item ${a.danger ? 'danger' : ''}" data-ctx-i="${i}"><span>${a.label}</span>${a.icon}</button>`
    ).join('')}
  `;

  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(e.clientX, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(e.clientY, window.innerHeight - rect.height - 8)}px`;

  menu.onclick = (ev) => {
    const rb = ev.target.closest('[data-ctx-react]');
    if (rb) {
      backend.toggleReaction(msg.chatId, msg.id, rb.dataset.ctxReact);
      menu.classList.add('hidden');
      renderMessages();
      return;
    }
    const ib = ev.target.closest('[data-ctx-i]');
    if (ib) {
      const act = actions[Number(ib.dataset.ctxI)];
      menu.classList.add('hidden');
      act?.fn();
    }
  };
}

// ---------- 9. Composer Bar ----------
function renderComposerBar({ animate = false } = {}) {
  const bar = document.getElementById('dc-reply-bar');
  const silentBtn = document.getElementById('btn-silent');
  silentBtn.innerHTML = state.silentSend ? Icons.bellOff : Icons.bell;
  silentBtn.classList.toggle('active', state.silentSend);

  bar.classList.remove('anim-in');
  if (state.editingMsg) {
    bar.classList.remove('hidden');
    if (animate) { void bar.offsetWidth; bar.classList.add('anim-in'); }
    bar.innerHTML = `
      <span>Редактирование сообщения <span style="opacity:0.65">· ESC для отмены</span></span>
      <button type="button" id="btn-cancel-bar" style="color:var(--interactive-normal);display:inline-flex;align-items:center;gap:4px;font-size:12px" title="Отменить редактирование (ESC)">
        <span>Отмена</span>
        <span style="width:16px;height:16px;display:inline-flex">${Icons.close}</span>
      </button>
    `;
  } else if (state.replyToMsg) {
    const u = getUser(state.replyToMsg.authorId);
    bar.classList.remove('hidden');
    if (animate) { void bar.offsetWidth; bar.classList.add('anim-in'); }
    bar.innerHTML = `
      <span>Ответ пользователю <strong>${esc(u.name)}</strong></span>
      <button type="button" id="btn-cancel-bar" style="color:var(--interactive-normal);width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center" title="Отменить ответ (ESC)">${Icons.close}</button>
    `;
  } else {
    bar.classList.add('hidden');
  }
}

// ---------- 10. Quick Switcher ----------
function openQuickSwitcher() {
  const bd = document.getElementById('dc-qs-backdrop');
  const inp = document.getElementById('dc-qs-input');
  bd.classList.remove('hidden');
  inp.value = '';
  renderQS('');
  setTimeout(() => inp.focus(), 10);
}

function renderQS(query) {
  const q = query.trim().toLowerCase();
  const box = document.getElementById('dc-qs-results');
  const rows = [];

  if (q.startsWith('!del')) {
    const sub = q.replace('!del', '').trim();
    for (const m of backend.getAllDeleted()) {
      const u = getUser(m.authorId);
      if (!sub || m.text.toLowerCase().includes(sub) || u.name.toLowerCase().includes(sub)) {
        rows.push({ chatId: m._chatId, msgId: m.id, title: `${u.name} · ${m._chatName}`, sub: m.text, tag: 'удалено' });
      }
    }
  } else {
    for (const c of state.chats) {
      if (q.startsWith('@') && c.type !== 'dm') continue;
      if (q.startsWith('#') && c.type === 'dm') continue;
      const clean = q.replace(/^[@#]/, '');
      if (!clean || c.name.toLowerCase().includes(clean)) {
        rows.push({ chatId: c.id, title: `${c.type === 'dm' ? '@' : '#'}${c.name}`, sub: c.topic || '', tag: c.category });
      }
    }
  }

  box.innerHTML = rows.slice(0, 10).map((r, i) => `
    <button class="dc-qs-row ${i === 0 ? 'first' : ''}" style="--i:${i}" data-qs-chat="${r.chatId}" data-qs-msg="${r.msgId || ''}">
      <div style="min-width:0">
        <div style="font-size:14.5px;font-weight:600;color:var(--header-primary)">${esc(r.title)}</div>
        <div style="font-size:12.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:380px">${esc(r.sub)}</div>
      </div>
      <span style="font-size:11px;color:var(--text-muted)">${esc(r.tag)}</span>
    </button>
  `).join('') || `<div style="padding:20px;text-align:center;color:var(--text-muted)">Ничего не найдено</div>`;
}

// ---------- 11. Settings Layer (Iconic Discord Zoom Transition!) ----------
function openSettings(tab = state.settingsTab) {
  state.settingsTab = tab;
  renderSettings();
  document.body.classList.add('settings-open');
  const el = document.getElementById('dc-settings');
  el.classList.add('open');
  el.setAttribute('aria-hidden', 'false');
}

function closeSettings() {
  document.body.classList.remove('settings-open');
  const el = document.getElementById('dc-settings');
  el.classList.remove('open');
  el.setAttribute('aria-hidden', 'true');
}

function renderSettings() {
  const el = document.getElementById('dc-settings');
  const s = state.settings;
  let body = '';

  if (state.settingsTab === 'appearance') {
    body = `
      <h2 class="dc-s-h2">Внешний вид</h2>
      <p class="dc-s-lead">Все 4 официальные темы Discord 2026 (Dark, Ash, Onyx, Light) + 3 пресета плотности UI и живой CSS.</p>
      <div class="dc-s-card">
        <div class="dc-s-title" style="margin-bottom:10px">Тема</div>
        <div class="dc-theme-grid">
          ${THEMES.map(t => `
            <button class="dc-theme-opt ${s.theme === t.id ? 'active' : ''}" data-theme-set="${t.id}">
              <div style="display:flex;gap:5px;margin-bottom:8px">
                <span style="width:20px;height:20px;border-radius:50%;background:${t.side};border:1px solid rgba(128,128,128,0.35)"></span>
                <span style="width:20px;height:20px;border-radius:50%;background:${t.bg};border:1px solid rgba(128,128,128,0.35)"></span>
              </div>
              <div style="font-weight:600;color:var(--header-primary);font-size:13.5px">${t.name}</div>
              <div style="font-size:11.5px;color:var(--text-muted);margin-top:2px">${t.desc}</div>
            </button>
          `).join('')}
        </div>
      </div>
      <div class="dc-s-card">
        <div class="dc-s-title" style="margin-bottom:10px">Плотность интерфейса (UI Density)</div>
        <div class="dc-density-grid">
          <button class="dc-density-btn ${s.density === 'compact' ? 'active' : ''}" data-density-set="compact">Компактная</button>
          <button class="dc-density-btn ${s.density === 'default' ? 'active' : ''}" data-density-set="default">Обычная</button>
          <button class="dc-density-btn ${s.density === 'spacious' ? 'active' : ''}" data-density-set="spacious">Просторная</button>
        </div>
      </div>
      <div class="dc-s-card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <div class="dc-s-title">Точная подстройка цветов панелей</div>
          <button id="btn-reset-colors" style="font-size:12px;color:var(--text-link)">Сбросить</button>
        </div>
        <div class="dc-color-grid">
          <label class="dc-color-tile"><span>Рельса / верх</span><input type="color" data-color-key="rail" value="${s.customColors?.rail || '#121214'}" /></label>
          <label class="dc-color-tile"><span>Левый сайдбар</span><input type="color" data-color-key="sidebar" value="${s.customColors?.sidebar || '#121214'}" /></label>
          <label class="dc-color-tile"><span>Фон чата</span><input type="color" data-color-key="chat" value="${s.customColors?.chat || '#1a1a1e'}" /></label>
          <label class="dc-color-tile"><span>Правый сайдбар</span><input type="color" data-color-key="members" value="${s.customColors?.members || '#1a1a1e'}" /></label>
        </div>
      </div>
      <div class="dc-s-card">
        <div class="dc-s-title" style="margin-bottom:8px">Кастомный CSS</div>
        <textarea class="dc-css-area" id="dc-css-input" placeholder="/* Любой CSS применяется мгновенно */">${esc(s.customCss)}</textarea>
      </div>
    `;
  } else if (state.settingsTab === 'logger') {
    body = `
      <h2 class="dc-s-h2">Удалёнки и история правок</h2>
      <p class="dc-s-lead">Локальный SQLite-кэш в стиле Vencord MessageLogger / AyuGram.</p>
      <div class="dc-s-card">
        <div class="dc-s-row">
          <div><div class="dc-s-title">Сохранять удалённые сообщения собеседников</div><div class="dc-s-desc">Лёгкая красная подсветка и тег (удалено).</div></div>
          <button class="dc-switch ${s.saveDeletedOthers ? 'on' : ''}" data-set-bool="saveDeletedOthers"></button>
        </div>
        <div class="dc-s-row">
          <div><div class="dc-s-title">Сохранять свои удалённые сообщения</div><div class="dc-s-desc">Оставляет в ленте сообщения, удалённые вами.</div></div>
          <button class="dc-switch ${s.saveDeletedSelf ? 'on' : ''}" data-set-bool="saveDeletedSelf"></button>
        </div>
        <div class="dc-s-row">
          <div><div class="dc-s-title">История редактирований</div><div class="dc-s-desc">Клик по (изменено) раскрывает прошлые версии.</div></div>
          <button class="dc-switch ${s.saveEditHistory ? 'on' : ''}" data-set-bool="saveEditHistory"></button>
        </div>
        <div class="dc-s-row">
          <div><div class="dc-s-title">Зачёркивать текст удалёнок</div><div class="dc-s-desc">Линия зачёркивания поверх текста удалённых сообщений.</div></div>
          <button class="dc-switch ${s.strikeDeletedText ? 'on' : ''}" data-set-bool="strikeDeletedText"></button>
        </div>
      </div>
    `;
  } else if (state.settingsTab === 'ghost') {
    body = `
      <h2 class="dc-s-h2">Режим призрака (Ghost Mode)</h2>
      <p class="dc-s-lead">Скрывает статус прочтения, «печатает...» и онлайн в Telegram.</p>
      <div class="dc-s-card">
        <div class="dc-s-row">
          <div><div class="dc-s-title">Включить Ghost Mode</div><div class="dc-s-desc">Дублируется кнопкой призрака в плавающем доке.</div></div>
          <button class="dc-switch purple ${s.ghostMode ? 'on' : ''}" data-set-bool="ghostMode"></button>
        </div>
        <div class="dc-s-row">
          <div><div class="dc-s-title">Не читать сообщения автоматически</div><div class="dc-s-desc">В шапке чата появляется кнопка ручного прочтения.</div></div>
          <button class="dc-switch purple ${s.ghostNoRead ? 'on' : ''}" data-set-bool="ghostNoRead"></button>
        </div>
        <div class="dc-s-row">
          <div><div class="dc-s-title">Не отправлять статус «печатает...»</div><div class="dc-s-desc">Блокирует отправку typing actions.</div></div>
          <button class="dc-switch purple ${s.ghostNoTyping ? 'on' : ''}" data-set-bool="ghostNoTyping"></button>
        </div>
      </div>
    `;
  } else {
    body = `
      <h2 class="dc-s-h2">Telegram MTProto (Rust + Tauri)</h2>
      <p class="dc-s-lead">Подключаем <code>grammers-client</code> и <code>rusqlite</code> в <code>src-tauri</code>.</p>
      <div class="dc-s-card">
        <div style="margin-bottom:12px">
          <div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:6px">API ID</div>
          <input id="inp-api-id" class="dc-popout-msg-input" style="margin:0" value="${esc(s.apiId)}" placeholder="12345678" />
        </div>
        <div style="margin-bottom:14px">
          <div style="font-size:12px;font-weight:700;color:var(--text-muted);margin-bottom:6px">API HASH</div>
          <input id="inp-api-hash" type="password" class="dc-popout-msg-input" style="margin:0" value="${esc(s.apiHash)}" placeholder="32-символьный хэш с my.telegram.org" />
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="dc-btn-primary" id="btn-save-api">Сохранить</button>
          <button class="dc-btn-primary" id="btn-open-auth" style="background:var(--bg-surface-highest)">Войти в Telegram</button>
          <span style="font-size:12px;color:var(--text-muted)">${isTauriRuntime() ? 'Tauri IPC активен' : 'Режим браузерного превью'}</span>
        </div>
      </div>
    `;
  }

  el.innerHTML = `
    <div class="dc-settings-nav scroller">
      <div class="dc-settings-nav-box">
        <div class="dc-settings-cat">Telecord</div>
        <button class="dc-settings-tab ${state.settingsTab === 'appearance' ? 'active' : ''}" data-stab="appearance">Внешний вид</button>
        <button class="dc-settings-tab ${state.settingsTab === 'logger' ? 'active' : ''}" data-stab="logger">Удалёнки и правки</button>
        <button class="dc-settings-tab ${state.settingsTab === 'ghost' ? 'active' : ''}" data-stab="ghost">Режим призрака</button>
        <div class="dc-settings-cat">Подключение</div>
        <button class="dc-settings-tab ${state.settingsTab === 'mtproto' ? 'active' : ''}" data-stab="mtproto">Telegram API</button>
      </div>
    </div>
    <div class="dc-settings-main scroller">
      <div class="dc-settings-body">${body}</div>
      <div class="dc-settings-close-col">
        <button class="dc-settings-x" id="btn-close-settings">${Icons.close}</button>
        <span style="font-size:11px;font-weight:700;color:var(--text-muted)">ESC</span>
      </div>
    </div>
  `;
}

// ---------- Resizable Sidebar Drag Logic (Discord 2025/2026) ----------
function initSidebarResizer() {
  const handle = document.getElementById('dc-resizer');
  let dragging = false;

  handle.addEventListener('mousedown', (e) => {
    dragging = true;
    handle.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const width = Math.max(190, Math.min(360, e.clientX - 72));
    state.settings.sidebarWidth = width;
    document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.style.cursor = '';
    saveSettings();
  });
}

// ---------- Navigation & Render All ----------
function selectChat(chatId, { serverChanged = false } = {}) {
  const chatChanged = state.activeChatId !== chatId || serverChanged;
  state.activeChatId = chatId;
  state.searchQuery = '';
  state.replyToMsg = null;
  state.editingMsg = null;
  state.activePopover = null;
  const chat = getActiveChat();
  if (chat && (!state.settings.ghostMode || !state.settings.ghostNoRead)) {
    chat.unread = 0;
    if (isTauriRuntime() && chat.tgId) {
      invoke('mark_read', { chatId: chat.tgId }).catch(() => {});
    }
  }
  renderAll({
    scrollToBottom: true,
    animateServer: serverChanged,
    animateChat: chatChanged,
  });

  if (isTauriRuntime() && chat?.tgId) {
    invoke('get_messages', { chatId: chat.tgId, limit: 80 })
      .then((msgs) => {
        state.messagesByChat[chat.id] = msgs.map(mapRustMessage);
        if (state.activeChatId === chat.id) {
          renderMessages({ scrollToBottom: true });
        }
      })
      .catch((err) => toast(`Ошибка загрузки чата: ${err}`));
  }
}

function jumpToMessage(chatId, msgId) {
  let serverChanged = false;
  const targetChat = state.chats.find(c => c.id === chatId);
  if (targetChat && !targetChat.serverIds.includes(state.activeServerId)) {
    state.activeServerId = targetChat.serverIds[0];
    serverChanged = true;
  }
  selectChat(chatId, { serverChanged });
  setTimeout(() => {
    const el = document.getElementById(`msg-${msgId}`);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    }
  }, 60);
}

function renderAll(opts = {}) {
  applyVisualSettings();
  renderTopbar({ animate: Boolean(opts.animateServer) });
  renderGuilds();
  renderSidebar({ animate: Boolean(opts.animateServer) });
  renderHeader({ animate: Boolean(opts.animateChat) });
  renderMessages({ scrollToBottom: Boolean(opts.scrollToBottom), animateFeed: Boolean(opts.animateChat) });
  renderRightPanel({ animate: Boolean(opts.animateChat) });
  renderHeaderPopover();
  renderComposerBar();
}

function initStatic() {
  document.getElementById('btn-attach').innerHTML = Icons.plusCircle;
  const emojiBtn = document.getElementById('btn-emoji');
  emojiBtn.innerHTML = `<span class="dc-emoji-morph">😀</span>`;
  emojiBtn.addEventListener('mouseenter', () => {
    const face = HOVER_FACES[Math.floor(Math.random() * HOVER_FACES.length)];
    emojiBtn.innerHTML = `<span class="dc-emoji-morph">${face}</span>`;
  });
  document.getElementById('dc-emoji-picker').innerHTML = `
    <div style="font-size:11px;font-weight:700;color:var(--text-muted);text-transform:uppercase">Эмодзи</div>
    <div class="dc-emoji-grid">
      ${EMOJIS.map(em => `<button type="button" class="dc-emoji-cell" data-ins-emoji="${em}">${em}</button>`).join('')}
    </div>
  `;
}

function autoResizeInput() {
  const el = document.getElementById('dc-input');
  if (!el) return;
  if (!el.value) {
    el.style.height = '46px';
    el.style.overflowY = 'hidden';
    return;
  }
  const maxH = Math.min(Math.floor(window.innerHeight * 0.48), 360);
  el.style.height = '1px';
  const nextH = Math.max(46, Math.min(el.scrollHeight, maxH));
  el.style.height = `${nextH}px`;
  el.style.overflowY = el.scrollHeight > maxH ? 'auto' : 'hidden';
}

async function sendCurrentMessage() {
  const inp = document.getElementById('dc-input');
  const text = inp.value.trim();
  if (!text) return;
  const chat = getActiveChat();
  const editing = state.editingMsg;
  const replyTo = state.replyToMsg;
  const silent = state.silentSend;

  state.editingMsg = null;
  state.replyToMsg = null;
  inp.value = '';
  autoResizeInput();

  const shell = document.querySelector('.dc-input-shell');
  if (shell) {
    shell.classList.remove('sent-pulse');
    void shell.offsetWidth;
    shell.classList.add('sent-pulse');
  }

  if (isTauriRuntime() && chat?.tgId) {
    try {
      if (editing && editing.tgMsgId) {
        const updated = await invoke('edit_message', {
          chatId: chat.tgId,
          msgId: editing.tgMsgId,
          newText: text,
        });
        if (updated) {
          const mapped = mapRustMessage(updated);
          const list = state.messagesByChat[chat.id] || [];
          const idx = list.findIndex(m => m.id === mapped.id);
          if (idx !== -1) list[idx] = mapped;
        }
      } else {
        const sent = await invoke('send_message', {
          chatId: chat.tgId,
          text,
          replyTo: replyTo?.tgMsgId || null,
          silent,
        });
        if (!state.messagesByChat[chat.id]) state.messagesByChat[chat.id] = [];
        const mapped = mapRustMessage(sent);
        state.lastSentMsgId = mapped.id;
        state.messagesByChat[chat.id].push(mapped);
      }
    } catch (err) {
      toast(`Ошибка отправки: ${err}`);
    }
  } else {
    if (editing) {
      backend.editMessage(chat.id, editing.id, text);
    } else {
      backend.sendMessage(chat.id, text, { replyTo, silent });
    }
  }

  renderMessages({ scrollToBottom: true });
  renderComposerBar();
}

function bindEvents() {
  document.getElementById('dc-form').addEventListener('submit', (e) => e.preventDefault());

  document.addEventListener('click', (e) => {
    const ctx = document.getElementById('dc-ctx-menu');
    if (!ctx.contains(e.target)) ctx.classList.add('hidden');

    const popout = document.getElementById('dc-user-popout');
    if (!popout.classList.contains('hidden') && !popout.contains(e.target) && !e.target.closest('[data-user-popout]')) {
      popout.classList.add('hidden');
    }

    const hpop = document.getElementById('dc-header-popover');
    if (state.activePopover && !hpop.contains(e.target) && !e.target.closest('#btn-pins') && !e.target.closest('#btn-inbox')) {
      state.activePopover = null;
      renderTopbar();
      renderHeader();
      renderHeaderPopover();
    }

    const ep = document.getElementById('dc-emoji-picker');
    if (!ep.classList.contains('hidden') && !ep.contains(e.target) && !e.target.closest('#btn-emoji')) {
      ep.classList.add('hidden');
    }

    // Expandable Server Folder toggle (toggle class in-place so CSS slide plays smoothly!)
    if (e.target.closest('#btn-toggle-folder')) {
      state.folderOpen = !state.folderOpen;
      document.getElementById('dc-folder-wrap')?.classList.toggle('open', state.folderOpen);
      return;
    }

    const srvBtn = e.target.closest('[data-server-id]');
    if (srvBtn) {
      if (state.activeServerId === srvBtn.dataset.serverId) return;
      state.activeServerId = srvBtn.dataset.serverId;
      const firstChat = state.chats.find(c => c.serverIds.includes(state.activeServerId));
      if (firstChat) selectChat(firstChat.id, { serverChanged: true });
      else renderAll({ animateServer: true });
      return;
    }

    if (e.target.closest('#btn-add-folder')) {
      toast('Синхронизация папок Telegram подключится через grammers');
      return;
    }

    const catHead = e.target.closest('[data-toggle-cat]');
    if (catHead) {
      catHead.closest('.dc-cat')?.classList.toggle('collapsed');
      return;
    }

    const chatRow = e.target.closest('[data-chat-id].dc-ch-row, [data-chat-id].dc-dm-row');
    if (chatRow) {
      selectChat(chatRow.dataset.chatId);
      return;
    }

    if (e.target.closest('#btn-toggle-ghost') || e.target.closest('#btn-ghost-off')) {
      state.settings.ghostMode = !state.settings.ghostMode;
      saveSettings();
      syncConfigToTauri();
      renderDock({ animateGhost: state.settings.ghostMode });
      renderHeader();
      toast(state.settings.ghostMode ? 'Ghost Mode включён' : 'Ghost Mode выключен');
      return;
    }

    if (e.target.closest('#btn-toggle-mute')) {
      state.settings.mutedApp = !state.settings.mutedApp;
      saveSettings();
      renderDock();
      toast(state.settings.mutedApp ? 'Звуки уведомлений выключены' : 'Звуки уведомлений включены');
      return;
    }

    if (e.target.closest('#btn-mark-read')) {
      const chat = getActiveChat();
      chat.unread = 0;
      if (isTauriRuntime() && chat.tgId) {
        invoke('mark_read', { chatId: chat.tgId }).catch((err) => toast(`Ошибка: ${err}`));
      }
      renderAll();
      toast('Сообщения отмечены прочитанными');
      return;
    }

    if (e.target.closest('#btn-pins')) {
      state.activePopover = state.activePopover === 'pins' ? null : 'pins';
      renderTopbar();
      renderHeader();
      renderHeaderPopover();
      return;
    }
    if (e.target.closest('#btn-inbox')) {
      state.activePopover = state.activePopover === 'inbox' ? null : 'inbox';
      renderTopbar();
      renderHeader();
      renderHeaderPopover();
      return;
    }
    if (e.target.closest('#btn-toggle-members')) {
      state.settings.showMembers = !state.settings.showMembers;
      saveSettings();
      renderHeader();
      renderRightPanel();
      return;
    }
    if (e.target.closest('#btn-search-clear')) {
      state.searchQuery = '';
      renderHeader();
      renderRightPanel();
      return;
    }

    const itab = e.target.closest('[data-inbox-tab]');
    if (itab) {
      state.inboxTab = itab.dataset.inboxTab;
      renderHeaderPopover();
      return;
    }

    const sfilt = e.target.closest('[data-sfilter]');
    if (sfilt) {
      state.searchFilter = sfilt.dataset.sfilter;
      renderRightPanel();
      return;
    }

    const jbtn = e.target.closest('[data-jump-chat]');
    if (jbtn) {
      jumpToMessage(jbtn.dataset.jumpChat, jbtn.dataset.jumpMsg);
      return;
    }

    const sref = e.target.closest('[data-scroll-msg]');
    if (sref) {
      const el = document.getElementById(`msg-${sref.dataset.scrollMsg}`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.classList.remove('flash');
        void el.offsetWidth;
        el.classList.add('flash');
      }
      return;
    }

    const copyHandleBtn = e.target.closest('[data-copy-handle]');
    if (copyHandleBtn) {
      navigator.clipboard?.writeText(copyHandleBtn.dataset.copyHandle);
      toast(`Скопировано ${copyHandleBtn.dataset.copyHandle}`);
      return;
    }

    const popTrigger = e.target.closest('[data-user-popout]');
    if (popTrigger) {
      openUserPopout(popTrigger.dataset.userPopout, popTrigger);
      return;
    }

    const reactBtn = e.target.closest('[data-react-msg]');
    if (reactBtn) {
      const row = reactBtn.closest('[data-chat-id]');
      backend.toggleReaction(row?.dataset.chatId || state.activeChatId, reactBtn.dataset.reactMsg, reactBtn.dataset.reactEmoji);
      renderMessages();
      return;
    }

    const repBtn = e.target.closest('[data-reply-msg]');
    if (repBtn) {
      const msg = (state.messagesByChat[state.activeChatId] || []).find(m => m.id === repBtn.dataset.replyMsg);
      if (msg) {
        state.replyToMsg = msg;
        state.editingMsg = null;
        renderComposerBar({ animate: true });
        document.getElementById('dc-input').focus();
      }
      return;
    }

    const edBtn = e.target.closest('[data-edit-msg]');
    if (edBtn) {
      const msg = (state.messagesByChat[state.activeChatId] || []).find(m => m.id === edBtn.dataset.editMsg);
      if (msg) {
        state.editingMsg = msg;
        state.replyToMsg = null;
        const inp = document.getElementById('dc-input');
        inp.value = msg.text;
        autoResizeInput();
        inp.focus();
        renderComposerBar({ animate: true });
      }
      return;
    }

    const moreBtn = e.target.closest('[data-open-more]');
    if (moreBtn) {
      const msg = (state.messagesByChat[state.activeChatId] || []).find(m => m.id === moreBtn.dataset.openMore);
      if (msg) openContextMenu(e, msg);
      return;
    }

    const histBtn = e.target.closest('[data-toggle-hist]');
    if (histBtn) {
      const id = histBtn.dataset.toggleHist;
      if (state.expandedHistoryIds.has(id)) state.expandedHistoryIds.delete(id);
      else state.expandedHistoryIds.add(id);
      renderMessages();
      return;
    }

    const copyBtn = e.target.closest('[data-copy-code]');
    if (copyBtn) {
      const msg = (state.messagesByChat[state.activeChatId] || []).find(m => m.id === copyBtn.dataset.copyCode);
      if (msg?.codeBlock) {
        navigator.clipboard?.writeText(msg.codeBlock.code);
        toast('Код скопирован');
      }
      return;
    }

    const voiceBtn = e.target.closest('[data-voice]');
    if (voiceBtn) {
      toggleVoicePlayback(voiceBtn.dataset.voice);
      return;
    }

    const voiceScrub = e.target.closest('[data-voice-scrub]');
    if (voiceScrub) {
      const rect = voiceScrub.getBoundingClientRect();
      scrubVoice(voiceScrub.dataset.voiceScrub, (e.clientX - rect.left) / rect.width);
      return;
    }

    const lbTrigger = e.target.closest('[data-lightbox]');
    if (lbTrigger) {
      const msg = (state.messagesByChat[state.activeChatId] || []).find(m => m.id === lbTrigger.dataset.lightbox);
      if (msg?.mediaImage) {
        document.getElementById('dc-lightbox').innerHTML = `
          <div style="height:360px;background:${msg.mediaImage.gradient};display:flex;flex-direction:column;justify-content:flex-end;padding:24px">
            <div style="font-size:22px;font-weight:700;color:#fff">${esc(msg.mediaImage.subtitle)}</div>
            <div style="font-size:13px;color:rgba(255,255,255,0.8)">${esc(msg.mediaImage.title)} · ${esc(msg.mediaImage.size)}</div>
          </div>
        `;
        document.getElementById('dc-lightbox-backdrop').classList.remove('hidden');
      }
      return;
    }
    if (e.target.id === 'dc-lightbox-backdrop') {
      document.getElementById('dc-lightbox-backdrop').classList.add('hidden');
      return;
    }

    if (e.target.closest('#btn-cancel-bar')) {
      const wasEditing = Boolean(state.editingMsg);
      state.replyToMsg = null;
      state.editingMsg = null;
      if (wasEditing) {
        const inp = document.getElementById('dc-input');
        inp.value = '';
        autoResizeInput();
      }
      renderComposerBar();
      return;
    }
    if (e.target.closest('#btn-silent')) {
      state.silentSend = !state.silentSend;
      renderComposerBar();
      return;
    }
    if (e.target.closest('#btn-emoji')) {
      document.getElementById('dc-emoji-picker').classList.toggle('hidden');
      return;
    }
    const insEm = e.target.closest('[data-ins-emoji]');
    if (insEm) {
      const inp = document.getElementById('dc-input');
      inp.value += insEm.dataset.insEmoji;
      autoResizeInput();
      inp.focus();
      document.getElementById('dc-emoji-picker').classList.add('hidden');
      return;
    }
    if (e.target.closest('#btn-attach')) {
      toast('Выбор файлов подключится через Tauri Dialog');
      return;
    }

    if (e.target.closest('#dc-jump-bar')) {
      const scroller = document.getElementById('dc-messages-scroller');
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      return;
    }

    if (e.target.closest('#btn-qs-open')) {
      openQuickSwitcher();
      return;
    }
    if (e.target.id === 'dc-qs-backdrop') {
      document.getElementById('dc-qs-backdrop').classList.add('hidden');
      return;
    }
    const qsRow = e.target.closest('[data-qs-chat]');
    if (qsRow) {
      document.getElementById('dc-qs-backdrop').classList.add('hidden');
      if (qsRow.dataset.qsMsg) jumpToMessage(qsRow.dataset.qsChat, qsRow.dataset.qsMsg);
      else {
        const targetChat = state.chats.find(c => c.id === qsRow.dataset.qsChat);
        if (targetChat) state.activeServerId = targetChat.serverIds[0];
        selectChat(qsRow.dataset.qsChat);
      }
      return;
    }

    if (e.target.closest('#btn-open-settings')) {
      openSettings();
      return;
    }
    if (e.target.closest('#btn-close-settings')) {
      closeSettings();
      return;
    }
    const stab = e.target.closest('[data-stab]');
    if (stab) {
      state.settingsTab = stab.dataset.stab;
      renderSettings();
      return;
    }
    if (e.target.closest('#btn-reset-colors')) {
      state.settings.customColors = { rail: '', sidebar: '', chat: '', members: '' };
      saveSettings();
      applyVisualSettings();
      renderSettings();
      toast('Цвета панелей сброшены к теме');
      return;
    }
    const thBtn = e.target.closest('[data-theme-set]');
    if (thBtn) {
      state.settings.theme = thBtn.dataset.themeSet;
      state.settings.customColors = { rail: '', sidebar: '', chat: '', members: '' };
      saveSettings();
      applyVisualSettings();
      renderSettings();
      return;
    }
    const densBtn = e.target.closest('[data-density-set]');
    if (densBtn) {
      state.settings.density = densBtn.dataset.densitySet;
      saveSettings();
      applyVisualSettings();
      renderSettings();
      return;
    }
    const boolBtn = e.target.closest('[data-set-bool]');
    if (boolBtn) {
      const k = boolBtn.dataset.setBool;
      state.settings[k] = !state.settings[k];
      saveSettings();
      syncConfigToTauri();
      renderAll();
      renderSettings();
      return;
    }
    if (e.target.closest('#btn-open-auth')) {
      closeSettings();
      openAuthModal();
      return;
    }
    if (e.target.id === 'dc-auth-backdrop' && !isTauriRuntime()) {
      closeAuthModal();
      return;
    }
    if (e.target.closest('#btn-auth-close')) {
      closeAuthModal();
      return;
    }
    if (e.target.closest('#btn-auth-submit')) {
      handleAuthSubmit();
      return;
    }
    if (e.target.closest('#btn-save-api')) {
      state.settings.apiId = document.getElementById('inp-api-id')?.value.trim() || '';
      state.settings.apiHash = document.getElementById('inp-api-hash')?.value.trim() || '';
      saveSettings();
      toast('Данные API сохранены');
      return;
    }
  });

  document.addEventListener('input', (e) => {
    if (e.target.dataset.colorKey) {
      if (!state.settings.customColors) state.settings.customColors = {};
      state.settings.customColors[e.target.dataset.colorKey] = e.target.value;
      saveSettings();
      applyVisualSettings();
      return;
    }
    if (e.target.id === 'dc-header-search') {
      const wasEmpty = !state.searchQuery.trim();
      state.searchQuery = e.target.value;
      renderRightPanel({ animate: wasEmpty && Boolean(state.searchQuery.trim()) });
      return;
    }
    if (e.target.id === 'dc-qs-input') {
      renderQS(e.target.value);
      return;
    }
    if (e.target.id === 'dc-css-input') {
      state.settings.customCss = e.target.value;
      saveSettings();
      applyVisualSettings();
      return;
    }
    if (e.target.id === 'dc-input') {
      autoResizeInput();
      return;
    }
    if (e.target.dataset.userNote) {
      state.userNotes[e.target.dataset.userNote] = e.target.value;
    }
  });

  document.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.dc-msg');
    if (!row) return;
    const msg = (state.messagesByChat[row.dataset.chatId] || []).find(m => m.id === row.dataset.msgId);
    if (msg) openContextMenu(e, msg);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openQuickSwitcher();
      return;
    }
    if (e.key === 'Escape') {
      document.getElementById('dc-qs-backdrop').classList.add('hidden');
      closeSettings();
      document.getElementById('dc-lightbox-backdrop').classList.add('hidden');
      document.getElementById('dc-user-popout').classList.add('hidden');
      document.getElementById('dc-ctx-menu').classList.add('hidden');
      document.getElementById('dc-emoji-picker').classList.add('hidden');
      state.activePopover = null;
      renderTopbar();
      renderHeader();
      renderHeaderPopover();
      if (state.replyToMsg || state.editingMsg) {
        const wasEditing = Boolean(state.editingMsg);
        state.replyToMsg = null;
        state.editingMsg = null;
        if (wasEditing) {
          const inp = document.getElementById('dc-input');
          inp.value = '';
          autoResizeInput();
        }
        renderComposerBar();
      }
      return;
    }
    if (e.target.id === 'dc-input' && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendCurrentMessage();
      return;
    }
    if (e.target.dataset.quickDm && e.key === 'Enter' && e.target.value.trim()) {
      const uid = e.target.dataset.quickDm;
      const dmChat = state.chats.find(c => c.type === 'dm' && c.userId === uid);
      if (dmChat) {
        backend.sendMessage(dmChat.id, e.target.value.trim(), {});
        document.getElementById('dc-user-popout').classList.add('hidden');
        state.activeServerId = 'home';
        selectChat(dmChat.id);
        toast(`Отправлено ${dmChat.name}`);
      } else {
        toast('ЛС с этим пользователем откроется после подключения MTProto');
      }
    }
  });

  const scroller = document.getElementById('dc-messages-scroller');
  scroller.addEventListener('scroll', () => {
    const dist = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    document.getElementById('dc-jump-bar').classList.toggle('hidden', dist < 180);
  });
}

// ---------- Discord-style Telegram Auth Modal & Tauri Live Boot ----------
function openAuthModal(step = authState.step) {
  authState.step = step;
  authState.error = '';
  document.getElementById('dc-auth-backdrop').classList.remove('hidden');
  renderAuthModal();
}

function closeAuthModal() {
  document.getElementById('dc-auth-backdrop').classList.add('hidden');
}

function renderAuthModal() {
  const card = document.getElementById('dc-auth-card');
  const s = state.settings;
  let body = '';

  if (authState.step === 'disconnected') {
    body = `
      <div class="dc-auth-title">Подключение к Telegram</div>
      <div class="dc-auth-sub">Получи бесплатные <code>api_id</code> и <code>api_hash</code> на <strong>my.telegram.org</strong></div>
      <label class="dc-auth-label" for="auth-api-id">API ID</label>
      <input class="dc-popout-msg-input" style="margin:0" id="auth-api-id" value="${esc(s.apiId)}" placeholder="12345678" />
      <label class="dc-auth-label" for="auth-api-hash">API Hash</label>
      <input class="dc-popout-msg-input" style="margin:0" id="auth-api-hash" type="password" value="${esc(s.apiHash)}" placeholder="32-символьный хэш" />
      <button class="dc-auth-btn-full" id="btn-auth-submit" ${authState.busy ? 'disabled' : ''}>${authState.busy ? 'Подключение...' : 'Продолжить'}</button>
    `;
  } else if (authState.step === 'needPhone') {
    body = `
      <div class="dc-auth-title">Вход по номеру</div>
      <div class="dc-auth-sub">Введи номер телефона в международном формате, чтобы получить код в Telegram.</div>
      <label class="dc-auth-label" for="auth-phone">Номер телефона</label>
      <input class="dc-popout-msg-input" style="margin:0" id="auth-phone" value="${esc(authState.phone)}" placeholder="+7 999 123 45 67" />
      <button class="dc-auth-btn-full" id="btn-auth-submit" ${authState.busy ? 'disabled' : ''}>${authState.busy ? 'Отправка кода...' : 'Получить код'}</button>
    `;
  } else if (authState.step === 'needCode') {
    body = `
      <div class="dc-auth-title">Введи код из Telegram</div>
      <div class="dc-auth-sub">Код отправлен на <strong>${esc(authState.phone)}</strong></div>
      <label class="dc-auth-label" for="auth-code">Код подтверждения</label>
      <input class="dc-popout-msg-input" style="margin:0" id="auth-code" placeholder="12345" />
      <button class="dc-auth-btn-full" id="btn-auth-submit" ${authState.busy ? 'disabled' : ''}>${authState.busy ? 'Проверка...' : 'Войти'}</button>
    `;
  } else if (authState.step === 'needPassword') {
    body = `
      <div class="dc-auth-title">Облачный пароль (2FA)</div>
      <div class="dc-auth-sub">${authState.hint ? `Подсказка: ${esc(authState.hint)}` : 'Введи пароль двухфакторной аутентификации'}</div>
      <label class="dc-auth-label" for="auth-pw">Пароль</label>
      <input class="dc-popout-msg-input" style="margin:0" id="auth-pw" type="password" placeholder="••••••••" />
      <button class="dc-auth-btn-full" id="btn-auth-submit" ${authState.busy ? 'disabled' : ''}>${authState.busy ? 'Проверка...' : 'Подтвердить'}</button>
    `;
  }

  card.innerHTML = `
    ${body}
    ${authState.error ? `<div class="dc-auth-error">${esc(authState.error)}</div>` : ''}
    ${!isTauriRuntime() ? `<button type="button" id="btn-auth-close" style="width:100%;margin-top:10px;font-size:12.5px;color:var(--text-muted)">Закрыть превью (реальный вход работает в сборке Tauri)</button>` : ''}
  `;
}

async function handleAuthSubmit() {
  if (!isTauriRuntime()) {
    authState.error = 'В браузере работает превью дизайна. Собери Tauri через GitHub Actions для живого входа в Telegram!';
    renderAuthModal();
    return;
  }

  authState.busy = true;
  authState.error = '';
  renderAuthModal();

  try {
    let res;
    if (authState.step === 'disconnected') {
      const apiId = Number(document.getElementById('auth-api-id')?.value.trim());
      const apiHash = document.getElementById('auth-api-hash')?.value.trim() || '';
      if (!apiId || !apiHash) throw new Error('Заполни API ID и API Hash');
      state.settings.apiId = String(apiId);
      state.settings.apiHash = apiHash;
      saveSettings();
      res = await invoke('tg_connect', { apiId, apiHash });
    } else if (authState.step === 'needPhone') {
      const phone = document.getElementById('auth-phone')?.value.trim() || '';
      if (!phone) throw new Error('Введи номер телефона');
      authState.phone = phone;
      res = await invoke('tg_request_code', { phone });
    } else if (authState.step === 'needCode') {
      const code = document.getElementById('auth-code')?.value.trim() || '';
      if (!code) throw new Error('Введи код из Telegram');
      res = await invoke('tg_sign_in', { code });
    } else if (authState.step === 'needPassword') {
      const password = document.getElementById('auth-pw')?.value || '';
      res = await invoke('tg_check_password', { password });
    }
    await applyAuthStatus(res);
  } catch (err) {
    authState.error = String(err);
  } finally {
    authState.busy = false;
    if (!document.getElementById('dc-auth-backdrop').classList.contains('hidden')) {
      renderAuthModal();
    }
  }
}

async function applyAuthStatus(status) {
  if (!status) return;
  if (status.state === 'authorized') {
    state.user = {
      ...state.user,
      name: status.name,
      handle: status.handle,
      initials: status.name.slice(0, 2).toUpperCase(),
    };
    closeAuthModal();
    await loadRealChats();
    toast(`Подключено к Telegram как ${status.name}`);
  } else {
    authState.step = status.state;
    if (status.hint) authState.hint = status.hint;
    if (status.phone) authState.phone = status.phone;
    openAuthModal(status.state);
  }
}

async function loadRealChats() {
  try {
    const raw = await invoke('get_chats', { limit: 60 });
    state.chats = raw.map(mapRustChat);
    state.messagesByChat = {};
    state.activeServerId = 'srv-all';
    if (state.chats[0]) {
      selectChat(state.chats[0].id, { serverChanged: true });
    } else {
      renderAll();
    }
  } catch (err) {
    toast(`Ошибка загрузки диалогов: ${err}`);
  }
}

function syncConfigToTauri() {
  if (!isTauriRuntime()) return;
  const s = state.settings;
  invoke('save_config', {
    config: {
      apiId: s.apiId ? Number(s.apiId) : null,
      apiHash: s.apiHash || null,
      ghostMode: s.ghostMode,
      ghostNoRead: s.ghostNoRead,
      ghostNoTyping: s.ghostNoTyping,
      saveDeletedOthers: s.saveDeletedOthers,
      saveDeletedSelf: s.saveDeletedSelf,
      saveEditHistory: s.saveEditHistory,
    },
  }).catch(() => {});
}

async function bootTauri() {
  if (!isTauriRuntime()) return;

  await listenTelecordEvents((ev) => {
    if (ev.kind === 'newMessage') {
      const m = mapRustMessage(ev.message);
      if (!state.messagesByChat[m.chatId]) state.messagesByChat[m.chatId] = [];
      if (!state.messagesByChat[m.chatId].some(x => x.id === m.id)) {
        state.lastSentMsgId = m.id;
        state.messagesByChat[m.chatId].push(m);
        if (state.activeChatId === m.chatId) renderMessages({ scrollToBottom: true });
      }
    } else if (ev.kind === 'messageEdited') {
      const m = mapRustMessage(ev.message);
      const list = state.messagesByChat[m.chatId] || [];
      const idx = list.findIndex(x => x.id === m.id);
      if (idx !== -1) list[idx] = m;
      if (state.activeChatId === m.chatId) renderMessages();
    } else if (ev.kind === 'messagesDeleted') {
      const ids = new Set(ev.msgIds.map(id => `tg-m-${id}`));
      for (const [cid, list] of Object.entries(state.messagesByChat)) {
        if (ev.chatId && cid !== `tg-${ev.chatId}`) continue;
        for (const msg of list) {
          if (ids.has(msg.id)) {
            msg.deleted = true;
            msg.deletedAt = ev.deletedAt;
            msg.deletedBy = 'other';
            state.lastDeletedMsgId = msg.id;
          }
        }
      }
      renderMessages();
      renderTopbar();
      toast(`Перехвачено удаление (${ev.msgIds.length}) — сохранено в кэше`);
    }
  });

  try {
    const status = await invoke('tg_status');
    await applyAuthStatus(status);
  } catch (err) {
    toast(`Ошибка подключения MTProto: ${err}`);
    openAuthModal('disconnected');
  }
}

initStatic();
if (window.innerWidth <= 1080) state.settings.showMembers = false;
initSidebarResizer();
bindEvents();
renderAll({ scrollToBottom: true });
bootTauri();
