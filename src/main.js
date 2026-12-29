import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';

const PEER_COLORS = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#0891b2'];
const STATUSES = ['proposed', 'accepted', 'rejected'];
const PRIORITIES = ['P0', 'P1', 'P2'];
const LOCAL_BOARD_ORIGIN = 'local-board';
const LOCAL_TEXT_ORIGIN = 'local-textarea';
const NAME_SESSION_KEY = 'archsync:deviceName';
const NAME_LOCAL_KEY = 'archsync:defaultName';
const VOTER_STORAGE_KEY = 'archsync:voterId';
const MAX_WIRE_LOG = 80;
const TYPING_TTL_MS = 2800;

const EOL = String.fromCharCode(36);
const BT = String.fromCharCode(96);
const FENCE_MARK = BT + BT + BT;

const RE_FENCE = new RegExp('^\\s*' + FENCE_MARK + '(.*)' + EOL);
const RE_HEADING = new RegExp('^(#{1,6})\\s+(.*)' + EOL);
const RE_HR = new RegExp('^\\s*([-*_])(?:\\s*\\1){2,}\\s*' + EOL);
const RE_TASK = new RegExp('^\\[([ xX])\\]\\s+(.*)' + EOL);
const RE_INLINE_SRC =
  '(' + BT + '[^' + BT + '\\n]+' + BT + ')|' +
  '(\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\))|' +
  '(\\*\\*([^\\*\\n]+)\\*\\*)|' +
  '(~~([^~\\n]+)~~)|' +
  '(\\*([^\\*\\n]+)\\*)|' +
  '(_([^_\\n]+)_)';
const RE_TRIM_DASH = new RegExp('^-|-' + EOL, 'g');

function makeId(len = 6) {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID().slice(0, len);
  }
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(Math.ceil(len / 2));
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, len);
  }
  return Math.random().toString(36).slice(2, 2 + len);
}

function readStorage(store, key) {
  try {
    return store.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeStorage(store, key, value) {
  try {
    store.setItem(key, value);
  } catch {
    /* ignore storage errors */
  }
}

function detectDeviceInfo() {
  const u = (navigator.userAgent || '').toLowerCase();
  let kind = 'desktop';
  if (u.includes('ipad') || u.includes('tablet') || (u.includes('android') && !u.includes('mobile'))) {
    kind = 'tablet';
  } else if (u.includes('iphone') || u.includes('ipod') || u.includes('android') || u.includes('mobile')) {
    kind = 'mobile';
  }

  let os = 'Unknown OS';
  if (u.includes('iphone') || u.includes('ipad') || u.includes('ipod')) os = 'iOS';
  else if (u.includes('android')) os = 'Android';
  else if (u.includes('windows')) os = 'Windows';
  else if (u.includes('mac os x') || u.includes('macintosh')) os = 'macOS';
  else if (u.includes('cros')) os = 'ChromeOS';
  else if (u.includes('linux')) os = 'Linux';

  let browser = 'Browser';
  if (u.includes('edg/') || u.includes('edge/')) browser = 'Edge';
  else if (u.includes('opr/') || u.includes('opera')) browser = 'Opera';
  else if (u.includes('firefox/') || u.includes('fxios/')) browser = 'Firefox';
  else if (u.includes('chrome/') || u.includes('crios/')) browser = 'Chrome';
  else if (u.includes('safari/')) browser = 'Safari';

  return {
    kind,
    os,
    browser,
    viewport: window.innerWidth + '×' + window.innerHeight,
    joinedAt: Date.now(),
  };
}

function makeDeviceFallbackName(dev, clientID) {
  const suffix = String(clientID).slice(-4);
  return (dev.browser || 'Device') + ' · ' + (dev.os || 'Web') + ' (#' + suffix + ')';
}

function formatTime(ts, withSeconds = false) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      ...(withSeconds ? { second: '2-digit' } : {}),
    });
  } catch {
    return '';
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function hashFnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0').toUpperCase();
}

function colorForName(name) {
  let h = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PEER_COLORS[h % PEER_COLORS.length];
}

function makeBiIcon(cls) {
  const i = document.createElement('i');
  i.className = 'bi ' + cls;
  i.setAttribute('aria-hidden', 'true');
  return i;
}

/* 1. Resolve room ID and optional ?ws= / ?name= params */
const params = new URLSearchParams(window.location.search);
const roomName = params.get('room') || 'arch-demo-1';
if (!params.get('room')) {
  params.set('room', roomName);
  window.history.replaceState({}, '', window.location.pathname + '?' + params.toString());
}

const rawWsParam = (params.get('ws') || '').trim();
const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const wsHost = window.location.hostname || 'localhost';
const wsUrl = /^wss?:\/\//i.test(rawWsParam)
  ? rawWsParam.replace(/\/+$/, '')
  : wsProtocol + '//' + wsHost + ':1234';

/* 2. Shared CRDT state + selective per-client UndoManager */
const doc = new Y.Doc();
const yProposals = doc.getMap('proposals');
const yTasks = doc.getMap('tasks');
const ySpec = doc.getText('spec');

const undoManager = new Y.UndoManager([yProposals, yTasks, ySpec], {
  captureTimeout: 500,
  trackedOrigins: new Set([LOCAL_BOARD_ORIGIN, LOCAL_TEXT_ORIGIN]),
});

const idbProvider = new IndexeddbPersistence(roomName, doc);
const wsProvider = new WebsocketProvider(wsUrl, roomName, doc, { disableBc: true });

/* Per-tab voter ID + real-name resolution */
let voterId = readStorage(sessionStorage, VOTER_STORAGE_KEY);
if (!voterId) {
  voterId = makeId(8);
  writeStorage(sessionStorage, VOTER_STORAGE_KEY, voterId);
}

const localDevice = detectDeviceInfo();
const queryName = (params.get('name') || '').trim().slice(0, 28);
const sessionName = readStorage(sessionStorage, NAME_SESSION_KEY).trim();
const savedDefaultName = readStorage(localStorage, NAME_LOCAL_KEY).trim();
const resolvedName = queryName || sessionName || savedDefaultName;
const needsJoinPrompt = !resolvedName;

const localUser = {
  name: resolvedName || makeDeviceFallbackName(localDevice, doc.clientID),
  color: PEER_COLORS[doc.clientID % PEER_COLORS.length],
};

let currentTab = 'decisions';
let currentActivity = 'Decisions';

wsProvider.awareness.setLocalStateField('user', { ...localUser });
wsProvider.awareness.setLocalStateField('device', { ...localDevice });
wsProvider.awareness.setLocalStateField('activity', currentActivity);
wsProvider.awareness.setLocalStateField('typing', { scope: '', at: 0 });

function setActivity(next) {
  if (currentActivity === next) return;
  currentActivity = next;
  wsProvider.awareness.setLocalStateField('activity', next);
}

/* 3. DOM references (matching index.html exactly) */
const appEl = document.querySelector('.app');
const railEl = document.querySelector('.rail');
const railCollapseBtn = document.querySelector('.rail-collapse');
const railToggleBtn = document.getElementById('railToggleBtn');
const railBackdrop = document.getElementById('railBackdrop');

const roomLabel = document.getElementById('roomLabel');
const copyRoomBtn = document.getElementById('copyRoomBtn');
const topbarChannelName = document.getElementById('topbarChannelName');
const topbarTopicText = document.getElementById('topbarTopicText');
const stateDigestPill = document.getElementById('stateDigestPill');
const stateDigestVal = document.getElementById('stateDigestVal');

const localAvatar = document.getElementById('localAvatar');
const localNameEl = document.getElementById('localName');
const userStatusDot = document.getElementById('userStatusDot');
const userStatusText = document.getElementById('userStatusText');
const composerAvatarDecisions = document.getElementById('composerAvatarDecisions');
const composerAvatarTasks = document.getElementById('composerAvatarTasks');

const peersBtn = document.getElementById('peersBtn');
const peerCount = document.getElementById('peerCount');
const deviceListRail = document.getElementById('deviceList');
const devicesPanel = document.getElementById('devicesPanel');
const devicesCloseBtn = devicesPanel?.querySelector('.devices-close');
const devicesSummary = document.getElementById('devicesSummary');
const devicesOfflineNote = document.getElementById('devicesOfflineNote');
const devicesOfflineText = document.getElementById('devicesOfflineText');
const deviceNameForm = document.getElementById('deviceNameForm');
const deviceNameInput = document.getElementById('deviceNameInput');
const saveDeviceNameBtn = document.getElementById('saveDeviceNameBtn');
const deviceListPanel = document.getElementById('deviceListPanel');

const syncBadge = document.getElementById('syncBadge');
const syncText = document.getElementById('syncText');
const toggleOfflineBtn = document.getElementById('toggleOfflineBtn');
const offlineIcon = document.getElementById('offlineIcon');
const offlineBtnText = document.getElementById('offlineBtnText');
const undoBtn = document.getElementById('undoBtn');
const redoBtn = document.getElementById('redoBtn');
const exportBtn = document.getElementById('exportBtn');
const exportMenu = document.getElementById('exportMenu');
const exportMdBtn = document.getElementById('exportMdBtn');
const exportJsonBtn = document.getElementById('exportJsonBtn');
const pulseBtnGroup = document.getElementById('pulseBtnGroup');
const pulseToastLayer = document.getElementById('pulseToastLayer');

const tabDecisions = document.getElementById('tabDecisions');
const tabTasks = document.getElementById('tabTasks');
const tabSpec = document.getElementById('tabSpec');
const tabWire = document.getElementById('tabWire');
const countDecisions = document.getElementById('countDecisions');
const countTasks = document.getElementById('countTasks');
const countWire = document.getElementById('countWire');
const panelDecisions = document.getElementById('panelDecisions');
const panelTasks = document.getElementById('panelTasks');
const panelSpec = document.getElementById('panelSpec');
const panelWire = document.getElementById('panelWire');

const proposalForm = document.getElementById('proposalForm');
const proposalTitleInput = document.getElementById('proposalTitleInput');
const proposalSummaryInput = document.getElementById('proposalSummaryInput');
const proposalList = document.getElementById('proposalList');
const proposalEmpty = document.getElementById('proposalEmpty');
const typingIndicatorDecisions = document.getElementById('typingIndicatorDecisions');

const taskForm = document.getElementById('taskForm');
const taskInput = document.getElementById('taskInput');
const taskPrioritySelect = document.getElementById('taskPrioritySelect');
const taskProgressFill = document.getElementById('taskProgressFill');
const taskProgressText = document.getElementById('taskProgressText');
const taskList = document.getElementById('taskList');
const taskEmpty = document.getElementById('taskEmpty');
const typingIndicatorTasks = document.getElementById('typingIndicatorTasks');

const wireStatPackets = document.getElementById('wireStatPackets');
const wireStatBytes = document.getElementById('wireStatBytes');
const wireStatQueued = document.getElementById('wireStatQueued');
const wireStatHash = document.getElementById('wireStatHash');
const clearWireBtn = document.getElementById('clearWireBtn');
const svClockList = document.getElementById('svClockList');
const wireLogList = document.getElementById('wireLogList');
const wireEmpty = document.getElementById('wireEmpty');

const specWriteBtn = document.getElementById('specWriteBtn');
const specPreviewBtn = document.getElementById('specPreviewBtn');
const specEditor = document.getElementById('specEditor');
const specPreview = document.getElementById('specPreview');
const specStats = document.getElementById('specStats');
const typingIndicatorSpec = document.getElementById('typingIndicator');
const idbStatus = document.getElementById('idbStatus');
const localIdentity = document.getElementById('localIdentity');

const joinModal = document.getElementById('joinModal');
const joinForm = document.getElementById('joinForm');
const joinNameInput = document.getElementById('joinNameInput');
const joinRoomLabel = document.getElementById('joinRoomLabel');
const joinSkipBtn = document.getElementById('joinSkipBtn');

function refreshLocalLabel() {
  const initial = localUser.name.charAt(0).toUpperCase() || '?';
  if (localIdentity) {
    localIdentity.textContent = localUser.name + ' · client #' + String(doc.clientID).slice(-4) + ' · ' + wsUrl + '/' + roomName;
  }
  if (localNameEl) localNameEl.textContent = localUser.name;
  [localAvatar, composerAvatarDecisions, composerAvatarTasks].forEach((el) => {
    if (!el) return;
    el.textContent = initial;
    el.style.background = localUser.color;
  });
}

function applyDisplayName(rawName, persistGlobal = true) {
  const cleaned = String(rawName || '').trim().slice(0, 28);
  const nextName = cleaned || makeDeviceFallbackName(localDevice, doc.clientID);
  localUser.name = nextName;
  if (deviceNameInput) deviceNameInput.value = cleaned || nextName;
  if (cleaned) {
    writeStorage(sessionStorage, NAME_SESSION_KEY, cleaned);
    if (persistGlobal) writeStorage(localStorage, NAME_LOCAL_KEY, cleaned);
  }
  wsProvider.awareness.setLocalStateField('user', { ...localUser });
  refreshLocalLabel();
  renderDeviceList(true);
}

roomLabel.textContent = roomName;
deviceNameInput.value = resolvedName;
refreshLocalLabel();

copyRoomBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    roomLabel.textContent = 'Copied URL';
    setTimeout(() => {
      roomLabel.textContent = roomName;
    }, 1300);
  } catch {
    roomLabel.textContent = roomName;
  }
});

/* Sidebar collapse & mobile drawer */
function setMobileRailOpen(open) {
  railEl?.classList.toggle('open', open);
  if (railBackdrop) railBackdrop.hidden = !open;
}

railCollapseBtn?.addEventListener('click', () => {
  if (window.innerWidth <= 900) {
    setMobileRailOpen(false);
  } else {
    appEl?.classList.toggle('rail-collapsed');
  }
});

railToggleBtn?.addEventListener('click', () => {
  if (window.innerWidth <= 900) {
    setMobileRailOpen(!railEl?.classList.contains('open'));
  } else {
    appEl?.classList.toggle('rail-collapsed');
  }
});

railBackdrop?.addEventListener('click', () => setMobileRailOpen(false));

/* First-visit real-name prompt */
if (needsJoinPrompt && joinModal) {
  if (joinRoomLabel) joinRoomLabel.textContent = roomName;
  joinModal.hidden = false;
  setTimeout(() => joinNameInput?.focus(), 60);

  joinForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const entered = joinNameInput.value.trim();
    if (!entered) return;
    applyDisplayName(entered, true);
    joinModal.hidden = true;
  });

  joinSkipBtn?.addEventListener('click', () => {
    joinModal.hidden = true;
  });
}

/* 4. Channels / Tabs (all 4 including #spec-notes) */
const TAB_META = {
  decisions: {
    tab: tabDecisions,
    panel: panelDecisions,
    label: 'Decisions',
    channel: 'decisions',
    topic: 'Post architecture proposals and vote with your team',
  },
  tasks: {
    tab: tabTasks,
    panel: panelTasks,
    label: 'Tasks',
    channel: 'tasks',
    topic: 'Shared action checklist — toggle completion and cycle priorities',
  },
  spec: {
    tab: tabSpec,
    panel: panelSpec,
    label: 'Spec Notes',
    channel: 'spec-notes',
    topic: 'Collaborative Y.Text document merged character-by-character',
  },
  wire: {
    tab: tabWire,
    panel: panelWire,
    label: 'Wire Log',
    channel: 'wire-log',
    topic: 'Live inspector of Yjs binary delta packets and state vectors',
  },
};

function setActiveTab(name) {
  if (!TAB_META[name]) return;
  currentTab = name;
  Object.entries(TAB_META).forEach(([key, meta]) => {
    const active = key === name;
    meta.tab.classList.toggle('active', active);
    meta.tab.setAttribute('aria-selected', String(active));
    meta.panel.hidden = !active;
  });
  const activeMeta = TAB_META[name];
  if (topbarChannelName) topbarChannelName.textContent = activeMeta.channel;
  if (topbarTopicText) topbarTopicText.textContent = activeMeta.topic;
  if (document.activeElement !== specEditor) {
    setActivity(activeMeta.label);
  }
  if (window.innerWidth <= 900) setMobileRailOpen(false);
}

tabDecisions.addEventListener('click', () => setActiveTab('decisions'));
tabTasks.addEventListener('click', () => setActiveTab('tasks'));
tabSpec.addEventListener('click', () => setActiveTab('spec'));
tabWire.addEventListener('click', () => setActiveTab('wire'));

/* 5. Connection status, offline simulator & Undo/Redo */
let wsStatus = 'connecting';
let manualOffline = false;
let packetCount = 0;
let totalBytes = 0;
let queuedPackets = 0;
let queuedBytes = 0;
const wireLog = [];
const pendingScopes = new Set();

function updateStatusUI(status) {
  wsStatus = status;
  const label = status.charAt(0).toUpperCase() + status.slice(1);
  syncBadge.className = 'top-status status-pill ' + status;
  syncText.textContent = label;
  if (userStatusText) userStatusText.textContent = status === 'connected' ? 'Online' : label;
  if (userStatusDot) {
    userStatusDot.className =
      status === 'connected'
        ? 'user-dot online'
        : status === 'disconnected'
          ? 'user-dot offline'
          : 'user-dot';
  }
  renderDeviceList(true);
}

function updateUndoRedoButtons() {
  undoBtn.disabled = undoManager.undoStack.length === 0;
  redoBtn.disabled = undoManager.redoStack.length === 0;
}

undoManager.on('stack-item-added', updateUndoRedoButtons);
undoManager.on('stack-item-popped', updateUndoRedoButtons);
undoManager.on('stack-cleared', updateUndoRedoButtons);
undoBtn.addEventListener('click', () => {
  if (undoManager.canUndo()) undoManager.undo();
});
redoBtn.addEventListener('click', () => {
  if (undoManager.canRedo()) undoManager.redo();
});
updateUndoRedoButtons();

function addWireEntry(dir, bytes, detail) {
  wireLog.unshift({ dir, bytes, detail, ts: Date.now() });
  if (wireLog.length > MAX_WIRE_LOG) wireLog.length = MAX_WIRE_LOG;
  renderWireLog();
}

function updateStateDigest(flash = false) {
  const svMap = Y.decodeStateVector(Y.encodeStateVector(doc));
  const sorted = Array.from(svMap.entries()).sort((a, b) => a[0] - b[0]);
  const canonical = sorted.map(([cid, clock]) => cid + ':' + clock).join(';');
  const digest = sorted.length > 0 ? hashFnv1a(canonical) : '00000000';

  stateDigestVal.textContent = digest;
  wireStatHash.textContent = digest;
  if (flash) {
    stateDigestPill.classList.add('flash');
    setTimeout(() => stateDigestPill.classList.remove('flash'), 350);
  }

  svClockList.textContent = '';
  if (sorted.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'sv-chip';
    empty.textContent = 'Empty document (no ops yet)';
    svClockList.appendChild(empty);
    return;
  }
  sorted.forEach(([cid, clock]) => {
    const chip = document.createElement('span');
    chip.className = cid === doc.clientID ? 'sv-chip self' : 'sv-chip';
    chip.textContent = '#' + String(cid).slice(-4) + ' → ' + clock + (cid === doc.clientID ? ' (you)' : '');
    svClockList.appendChild(chip);
  });
}

function renderWireLog() {
  wireStatPackets.textContent = String(packetCount);
  wireStatBytes.textContent = formatBytes(totalBytes);
  wireStatQueued.textContent = queuedPackets > 0 ? queuedPackets + ' (' + formatBytes(queuedBytes) + ')' : '0';
  countWire.textContent = String(packetCount);

  wireEmpty.hidden = wireLog.length > 0;
  wireLogList.textContent = '';
  wireLog.forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'wire-entry';

    const dirEl = document.createElement('span');
    dirEl.className = 'dir-badge ' + entry.dir;
    dirEl.textContent = entry.dir;

    const timeEl = document.createElement('span');
    timeEl.className = 'wire-time';
    timeEl.textContent = formatTime(entry.ts, true);

    const bytesEl = document.createElement('span');
    bytesEl.className = 'wire-bytes';
    bytesEl.textContent = entry.bytes > 0 ? entry.bytes + ' B' : '—';

    const detailEl = document.createElement('span');
    detailEl.textContent = entry.detail;

    li.append(dirEl, timeEl, bytesEl, detailEl);
    wireLogList.appendChild(li);
  });
}

clearWireBtn.addEventListener('click', () => {
  wireLog.length = 0;
  renderWireLog();
});

wsProvider.on('status', ({ status }) => {
  updateStatusUI(status);
});

wsProvider.on('sync', (isSynced) => {
  if (isSynced && queuedPackets > 0) {
    addWireEntry('FLUSH', queuedBytes, 'Reconnected — merged ' + queuedPackets + ' local edit(s)');
    queuedPackets = 0;
    queuedBytes = 0;
    renderWireLog();
    updateStateDigest(true);
  }
});

idbProvider.on('synced', () => {
  idbStatus.textContent = 'IndexedDB synced';
  updateStateDigest(false);
});

toggleOfflineBtn.addEventListener('click', () => {
  manualOffline = !manualOffline;
  if (manualOffline) {
    wsProvider.disconnect();
    offlineBtnText.textContent = 'Reconnect';
    if (offlineIcon) offlineIcon.className = 'bi bi-cloud-check';
  } else {
    wsProvider.connect();
    offlineBtnText.textContent = 'Offline';
    if (offlineIcon) offlineIcon.className = 'bi bi-cloud-slash';
  }
  renderDeviceList(true);
});

doc.on('update', (update, origin) => {
  packetCount += 1;
  totalBytes += update.byteLength;

  let dir = 'SYNC';
  if (origin === LOCAL_BOARD_ORIGIN || origin === LOCAL_TEXT_ORIGIN) {
    dir = wsStatus === 'connected' ? 'OUT' : 'QUEUE';
  } else if (origin === undoManager) {
    dir = wsStatus === 'connected' ? 'UNDO' : 'QUEUE';
  } else if (origin === wsProvider) {
    dir = 'IN';
  } else if (origin === idbProvider) {
    dir = 'IDB';
  }

  if (dir === 'QUEUE') {
    queuedPackets += 1;
    queuedBytes += update.byteLength;
  }

  const scope = pendingScopes.size > 0 ? Array.from(pendingScopes).join(' + ') : 'doc';
  pendingScopes.clear();
  addWireEntry(dir, update.byteLength, scope + ' update');
  updateStateDigest(true);
});

/* 6. Popovers (Connected devices + Export menu) */
function setDevicesPanelOpen(open) {
  devicesPanel.hidden = !open;
  peersBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    setExportMenuOpen(false);
    renderDeviceList(true);
  }
}

function setExportMenuOpen(open) {
  exportMenu.hidden = !open;
  exportBtn.setAttribute('aria-expanded', String(open));
  if (open) setDevicesPanelOpen(false);
}

peersBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setDevicesPanelOpen(devicesPanel.hidden);
});
devicesCloseBtn?.addEventListener('click', () => setDevicesPanelOpen(false));
devicesPanel.addEventListener('click', (e) => e.stopPropagation());

exportBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  setExportMenuOpen(exportMenu.hidden);
});
exportMenu.addEventListener('click', (e) => e.stopPropagation());

document.addEventListener('click', () => {
  if (!devicesPanel.hidden) setDevicesPanelOpen(false);
  if (!exportMenu.hidden) setExportMenuOpen(false);
});

deviceNameForm.addEventListener('submit', (e) => {
  e.preventDefault();
  applyDisplayName(deviceNameInput.value, true);
  saveDeviceNameBtn.textContent = 'Saved';
  setTimeout(() => {
    saveDeviceNameBtn.textContent = 'Save';
  }, 1100);
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    localDevice.viewport = window.innerWidth + '×' + window.innerHeight;
    wsProvider.awareness.setLocalStateField('device', { ...localDevice });
  }, 250);
});

/* 7. Scoped Live Typing Indicator (decisions, tasks, spec) */
const typingTimers = new Map();

function markTyping(scope) {
  wsProvider.awareness.setLocalStateField('typing', { scope, at: Date.now() });
  clearTimeout(typingTimers.get(scope));
  typingTimers.set(
    scope,
    setTimeout(() => {
      const cur = wsProvider.awareness.getLocalState()?.typing;
      if (cur && cur.scope === scope) {
        wsProvider.awareness.setLocalStateField('typing', { scope: '', at: 0 });
      }
    }, 2200)
  );
}

function clearTyping(scope) {
  if (scope) {
    clearTimeout(typingTimers.get(scope));
    typingTimers.delete(scope);
    const cur = wsProvider.awareness.getLocalState()?.typing;
    if (cur && cur.scope === scope) {
      wsProvider.awareness.setLocalStateField('typing', { scope: '', at: 0 });
    }
  } else {
    typingTimers.forEach((t) => clearTimeout(t));
    typingTimers.clear();
    wsProvider.awareness.setLocalStateField('typing', { scope: '', at: 0 });
  }
}

function formatTypingNames(names) {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0] + ' is typing…';
  if (names.length === 2) return names[0] + ' & ' + names[1] + ' are typing…';
  return names[0] + ' +' + (names.length - 1) + ' are typing…';
}

function renderTypingIndicators() {
  const selfId = wsProvider.awareness.clientID;
  const now = Date.now();
  const byScope = { decisions: [], tasks: [], spec: [] };

  wsProvider.awareness.getStates().forEach((state, cid) => {
    if (cid === selfId) return;
    const typing = state.typing;
    const name = state.user?.name;
    if (!typing || !typing.at || !name) return;
    if (now - typing.at < TYPING_TTL_MS && byScope[typing.scope]) {
      byScope[typing.scope].push(name);
    }
  });

  if (typingIndicatorDecisions) typingIndicatorDecisions.textContent = formatTypingNames(byScope.decisions);
  if (typingIndicatorTasks) typingIndicatorTasks.textContent = formatTypingNames(byScope.tasks);
  if (typingIndicatorSpec) typingIndicatorSpec.textContent = formatTypingNames(byScope.spec);
}

setInterval(() => {
  renderTypingIndicators();
  renderDeviceList(false);
}, 1000);

/* 8. Live Pulse Reactions / Ping Broadcast */
let localPulseSeq = 0;
const lastPulseSeen = new Map();

function showToast(emoji, text, color) {
  const el = document.createElement('div');
  el.className = 'pulse-toast';
  el.style.borderLeft = '4px solid ' + (color || '#f97316');
  const icon = document.createElement('span');
  icon.textContent = emoji === 'PING' ? '📡' : emoji;
  const label = document.createElement('span');
  label.textContent = text;
  el.append(icon, label);
  pulseToastLayer.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

pulseBtnGroup.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-pulse]');
  if (!btn) return;
  localPulseSeq += 1;
  wsProvider.awareness.setLocalStateField('pulse', {
    emoji: btn.dataset.pulse,
    label: btn.dataset.label,
    by: localUser.name,
    color: localUser.color,
    seq: localPulseSeq,
    ts: Date.now(),
  });
});

function checkIncomingPulses() {
  const now = Date.now();
  wsProvider.awareness.getStates().forEach((state, clientID) => {
    const pulse = state.pulse;
    if (!pulse || typeof pulse.seq !== 'number') return;
    const prev = lastPulseSeen.get(clientID) || 0;
    if (pulse.seq <= prev) return;
    lastPulseSeen.set(clientID, pulse.seq);
    if (now - pulse.ts > 8000) return;

    const who = clientID === wsProvider.awareness.clientID ? pulse.by + ' (you)' : pulse.by;
    const msg = pulse.emoji === 'PING' ? who + ' pinged the room' : who + ': ' + pulse.label;
    showToast(pulse.emoji, msg, pulse.color);
    addWireEntry('PULSE', 0, msg);
  });
}

/* 9. Decisions & Concurrent Voting (chat-bubble markup matching style.css) */
function createProposal(title, summary) {
  const id = makeId(6);
  undoManager.stopCapturing();
  doc.transact(() => {
    const p = new Y.Map();
    p.set('id', id);
    p.set('title', title);
    p.set('summary', summary);
    p.set('status', 'proposed');
    p.set('author', localUser.name);
    p.set('authorColor', localUser.color);
    p.set('createdAt', Date.now());
    p.set('votesUp', new Y.Map());
    p.set('votesDown', new Y.Map());
    yProposals.set(id, p);
  }, LOCAL_BOARD_ORIGIN);
}

function toggleVote(id, dir) {
  const p = yProposals.get(id);
  if (!p) return;
  const up = p.get('votesUp');
  const down = p.get('votesDown');
  if (!up || !down) return;

  undoManager.stopCapturing();
  doc.transact(() => {
    if (dir === 'up') {
      if (up.has(voterId)) up.delete(voterId);
      else {
        up.set(voterId, localUser.name);
        down.delete(voterId);
      }
    } else if (down.has(voterId)) {
      down.delete(voterId);
    } else {
      down.set(voterId, localUser.name);
      up.delete(voterId);
    }
  }, LOCAL_BOARD_ORIGIN);
}

function cycleProposalStatus(id) {
  const p = yProposals.get(id);
  if (!p) return;
  const cur = p.get('status') || 'proposed';
  const next = STATUSES[(STATUSES.indexOf(cur) + 1) % STATUSES.length];
  undoManager.stopCapturing();
  doc.transact(() => {
    p.set('status', next);
  }, LOCAL_BOARD_ORIGIN);
}

function deleteProposal(id) {
  undoManager.stopCapturing();
  doc.transact(() => {
    yProposals.delete(id);
  }, LOCAL_BOARD_ORIGIN);
}

[proposalTitleInput, proposalSummaryInput].forEach((input) => {
  input.addEventListener('input', () => markTyping('decisions'));
  input.addEventListener('blur', () => clearTyping('decisions'));
});

proposalForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const title = proposalTitleInput.value.trim();
  if (!title) return;
  createProposal(title, proposalSummaryInput.value.trim());
  proposalTitleInput.value = '';
  proposalSummaryInput.value = '';
  clearTyping('decisions');
});

function renderProposals() {
  const entries = Array.from(yProposals.values()).map((p) => {
    const up = p.get('votesUp');
    const down = p.get('votesDown');
    const upCount = up ? up.size : 0;
    const downCount = down ? down.size : 0;
    return { p, up, down, upCount, downCount, score: upCount - downCount };
  });

  entries.sort(
    (a, b) =>
      b.score - a.score ||
      (a.p.get('createdAt') || 0) - (b.p.get('createdAt') || 0) ||
      String(a.p.get('id')).localeCompare(String(b.p.get('id')))
  );

  countDecisions.textContent = String(entries.length);
  proposalEmpty.hidden = entries.length > 0;
  proposalList.textContent = '';

  entries.forEach(({ p, up, down, upCount, downCount }) => {
    const id = p.get('id');
    const status = p.get('status') || 'proposed';
    const author = p.get('author') || 'Member';
    const authorColor = p.get('authorColor') || colorForName(author);
    const totalVotes = upCount + downCount;
    const pct = totalVotes === 0 ? 0 : Math.round((upCount / totalVotes) * 100);
    const upNames = up ? Array.from(up.values()).join(', ') : '';
    const downNames = down ? Array.from(down.values()).join(', ') : '';

    const card = document.createElement('li');
    card.className = 'proposal-card';

    const avatar = document.createElement('div');
    avatar.className = 'prop-avatar';
    avatar.style.background = authorColor;
    avatar.textContent = author.charAt(0).toUpperCase();

    const main = document.createElement('div');
    main.className = 'prop-main';

    const header = document.createElement('div');
    header.className = 'prop-header';
    const authorEl = document.createElement('span');
    authorEl.className = 'prop-author';
    authorEl.textContent = author;
    const timeEl = document.createElement('span');
    timeEl.className = 'prop-time';
    timeEl.textContent = formatTime(p.get('createdAt'));
    const statusBtn = document.createElement('button');
    statusBtn.type = 'button';
    statusBtn.className = 'prop-status ' + status;
    statusBtn.textContent = status;
    statusBtn.title = 'Click to cycle status';
    statusBtn.addEventListener('click', () => cycleProposalStatus(id));
    header.append(authorEl, timeEl, statusBtn);

    const bubble = document.createElement('div');
    bubble.className = 'prop-bubble';

    const titleEl = document.createElement('div');
    titleEl.className = 'prop-title';
    titleEl.textContent = p.get('title') || 'Untitled decision';
    bubble.appendChild(titleEl);

    const summary = p.get('summary') || '';
    if (summary) {
      const sumEl = document.createElement('div');
      sumEl.className = 'prop-summary';
      sumEl.textContent = summary;
      bubble.appendChild(sumEl);
    }

    const votesRow = document.createElement('div');
    votesRow.className = 'prop-votes';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = up && up.has(voterId) ? 'vote-btn active-up' : 'vote-btn';
    upBtn.title = upNames ? 'Upvoted by: ' + upNames : 'Upvote this decision';
    upBtn.append(makeBiIcon('bi-hand-thumbs-up'), document.createTextNode(' ' + upCount));
    upBtn.addEventListener('click', () => toggleVote(id, 'up'));

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = down && down.has(voterId) ? 'vote-btn active-down' : 'vote-btn';
    downBtn.title = downNames ? 'Downvoted by: ' + downNames : 'Downvote this decision';
    downBtn.append(makeBiIcon('bi-hand-thumbs-down'), document.createTextNode(' ' + downCount));
    downBtn.addEventListener('click', () => toggleVote(id, 'down'));

    const track = document.createElement('div');
    track.className = totalVotes === 0 ? 'consensus-track empty' : 'consensus-track';
    const fill = document.createElement('div');
    fill.className = 'consensus-fill';
    fill.style.width = pct + '%';
    track.appendChild(fill);

    const consensusLabel = document.createElement('span');
    consensusLabel.className = 'consensus-label';
    consensusLabel.textContent = totalVotes === 0 ? 'No votes' : pct + '% agree';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-del';
    delBtn.title = 'Delete decision';
    delBtn.setAttribute('aria-label', 'Delete decision');
    delBtn.appendChild(makeBiIcon('bi-trash3'));
    delBtn.addEventListener('click', () => deleteProposal(id));

    votesRow.append(upBtn, downBtn, track, consensusLabel, delBtn);
    bubble.appendChild(votesRow);

    main.append(header, bubble);
    card.append(avatar, main);
    proposalList.appendChild(card);
  });
}

/* 10. Shared Action Checklist (chat-bubble markup matching style.css) */
function createTask(text, priority) {
  const id = makeId(6);
  undoManager.stopCapturing();
  doc.transact(() => {
    const t = new Y.Map();
    t.set('id', id);
    t.set('text', text);
    t.set('priority', priority);
    t.set('done', false);
    t.set('owner', localUser.name);
    t.set('ownerColor', localUser.color);
    t.set('createdAt', Date.now());
    yTasks.set(id, t);
  }, LOCAL_BOARD_ORIGIN);
}

function toggleTask(id) {
  const t = yTasks.get(id);
  if (!t) return;
  undoManager.stopCapturing();
  doc.transact(() => {
    t.set('done', !t.get('done'));
  }, LOCAL_BOARD_ORIGIN);
}

function cycleTaskPriority(id) {
  const t = yTasks.get(id);
  if (!t) return;
  const cur = t.get('priority') || 'P1';
  const next = PRIORITIES[(PRIORITIES.indexOf(cur) + 1) % PRIORITIES.length];
  undoManager.stopCapturing();
  doc.transact(() => {
    t.set('priority', next);
  }, LOCAL_BOARD_ORIGIN);
}

function deleteTask(id) {
  undoManager.stopCapturing();
  doc.transact(() => {
    yTasks.delete(id);
  }, LOCAL_BOARD_ORIGIN);
}

taskInput.addEventListener('input', () => markTyping('tasks'));
taskInput.addEventListener('blur', () => clearTyping('tasks'));

taskForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = taskInput.value.trim();
  if (!text) return;
  createTask(text, taskPrioritySelect.value);
  taskInput.value = '';
  clearTyping('tasks');
});

function renderTasks() {
  const rank = { P0: 0, P1: 1, P2: 2 };
  const items = Array.from(yTasks.values()).sort((a, b) => {
    const doneDiff = Number(Boolean(a.get('done'))) - Number(Boolean(b.get('done')));
    if (doneDiff !== 0) return doneDiff;
    const pDiff = (rank[a.get('priority')] ?? 1) - (rank[b.get('priority')] ?? 1);
    if (pDiff !== 0) return pDiff;
    return (a.get('createdAt') || 0) - (b.get('createdAt') || 0);
  });

  const doneCount = items.filter((t) => Boolean(t.get('done'))).length;
  const pct = items.length > 0 ? Math.round((doneCount / items.length) * 100) : 0;
  countTasks.textContent = String(items.length);
  taskEmpty.hidden = items.length > 0;
  taskProgressFill.style.width = pct + '%';
  taskProgressText.textContent = doneCount + ' / ' + items.length + ' done (' + pct + '%)';
  taskList.textContent = '';

  items.forEach((t) => {
    const id = t.get('id');
    const done = Boolean(t.get('done'));
    const prio = t.get('priority') || 'P1';
    const owner = t.get('owner') || 'Member';
    const ownerColor = t.get('ownerColor') || colorForName(owner);

    const row = document.createElement('li');
    row.className = done ? 'task-row done' : 'task-row';

    const avatar = document.createElement('div');
    avatar.className = 'task-avatar';
    avatar.style.background = ownerColor;
    avatar.textContent = owner.charAt(0).toUpperCase();

    const main = document.createElement('div');
    main.className = 'task-main';

    const header = document.createElement('div');
    header.className = 'task-header';
    const ownerEl = document.createElement('span');
    ownerEl.className = 'task-owner';
    ownerEl.textContent = owner;
    const timeEl = document.createElement('span');
    timeEl.className = 'task-time';
    timeEl.textContent = formatTime(t.get('createdAt'));
    header.append(ownerEl, timeEl);

    const bubble = document.createElement('div');
    bubble.className = 'task-bubble';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'task-check';
    cb.checked = done;
    cb.addEventListener('change', () => toggleTask(id));

    const prioBtn = document.createElement('button');
    prioBtn.type = 'button';
    prioBtn.className = 'prio-chip ' + prio;
    prioBtn.textContent = prio;
    prioBtn.title = 'Click to cycle priority';
    prioBtn.addEventListener('click', () => cycleTaskPriority(id));

    const textEl = document.createElement('span');
    textEl.className = 'task-text';
    textEl.textContent = t.get('text') || '';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-del';
    delBtn.title = 'Delete task';
    delBtn.setAttribute('aria-label', 'Delete task');
    delBtn.appendChild(makeBiIcon('bi-trash3'));
    delBtn.addEventListener('click', () => deleteTask(id));

    bubble.append(cb, prioBtn, textEl, delBtn);
    main.append(header, bubble);
    row.append(avatar, main);
    taskList.appendChild(row);
  });
}

/* Seed sample war room */
function seedSampleRoom() {
  undoManager.stopCapturing();
  doc.transact(() => {
    if (yProposals.size === 0) {
      const samples = [
        [
          'Persist Yjs room snapshots to SQLite/LevelDB',
          'Prevents losing room history when all peers disconnect or the Node WebSocket server restarts.',
          'accepted',
        ],
        [
          'Use Redis Streams for webhook retries',
          'Replaces ad-hoc setTimeout retries with durable consumer groups and dead-letter visibility.',
          'proposed',
        ],
        [
          'Rate-limit WebSocket awareness broadcasts',
          'Throttle high-frequency awareness updates per client to keep mobile fan-out lean.',
          'proposed',
        ],
      ];
      samples.forEach(([title, summary, status], idx) => {
        const id = makeId(6);
        const p = new Y.Map();
        p.set('id', id);
        p.set('title', title);
        p.set('summary', summary);
        p.set('status', status);
        p.set('author', localUser.name);
        p.set('authorColor', localUser.color);
        p.set('createdAt', Date.now() + idx);
        const up = new Y.Map();
        up.set(voterId, localUser.name);
        p.set('votesUp', up);
        p.set('votesDown', new Y.Map());
        yProposals.set(id, p);
      });
    }
    if (yTasks.size === 0) {
      const tasks = [
        ['Verify both tabs converge to the same SV hash after Offline → Reconnect', 'P0', false],
        ['Test concurrent Upvote/Downvote toggles from phone + laptop on Wi-Fi', 'P1', false],
        ['Wire durable server-side persistence behind setPersistence()', 'P1', false],
        ['Confirm Ctrl+Z reverts only your own edits across panes', 'P2', true],
      ];
      tasks.forEach(([text, priority, done], idx) => {
        const id = makeId(6);
        const t = new Y.Map();
        t.set('id', id);
        t.set('text', text);
        t.set('priority', priority);
        t.set('done', done);
        t.set('owner', localUser.name);
        t.set('ownerColor', localUser.color);
        t.set('createdAt', Date.now() + idx);
        yTasks.set(id, t);
      });
    }
    if (ySpec.length === 0) {
      ySpec.insert(
        0,
        [
          '# Incident & RFC Spec',
          '',
          'Open this same ?room= URL in a second window (or on your phone).',
          '',
          '## Try These Real WebSocket Tests',
          '',
          '- Type here simultaneously in both windows — cursors stay put while **Y.Text** merges edits.',
          '- Click **Offline**, vote and edit notes, then check **Wire Log** to see queued edits.',
          '- Click **Reconnect** and watch both windows snap back to the exact same **SV** hash.',
          '',
          '## Status',
          '',
          '- [x] Real-time decision voting via nested ' + BT + 'Y.Map' + BT + ' voter sets',
          '- [x] Binary packet & state-vector clock inspector',
          '- [x] Ephemeral live Ping / reaction broadcasts',
          '- [ ] Durable server-side snapshot store',
          '',
        ].join('\n')
      );
    }
  }, LOCAL_BOARD_ORIGIN);
}

document.querySelectorAll('[data-seed]').forEach((btn) => {
  btn.addEventListener('click', seedSampleRoom);
});

yProposals.observeDeep(() => {
  pendingScopes.add('decisions');
  renderProposals();
});
yTasks.observeDeep(() => {
  pendingScopes.add('tasks');
  renderTasks();
});

/* 11. Connected devices (rail #deviceList + popover #deviceListPanel) */
let lastDeviceSig = '';

function renderDeviceList(force = false) {
  const selfId = wsProvider.awareness.clientID;
  const now = Date.now();
  const entries = Array.from(wsProvider.awareness.getStates().entries()).sort(([a, sa], [b, sb]) => {
    if (a === selfId) return -1;
    if (b === selfId) return 1;
    return (sa.device?.joinedAt || 0) - (sb.device?.joinedAt || 0) || a - b;
  });

  const sig = [
    wsStatus,
    ...entries.map(([cid, s]) => {
      const typingActive = s.typing?.at && now - s.typing.at < TYPING_TTL_MS ? s.typing.scope : '';
      return [cid, s.user?.name || '', s.user?.color || '', s.device?.os || '', s.device?.browser || '', s.device?.viewport || '', s.activity || '', typingActive].join('|');
    }),
  ].join(';;');

  if (!force && sig === lastDeviceSig) return;
  lastDeviceSig = sig;

  if (deviceListRail) deviceListRail.textContent = '';
  if (deviceListPanel) deviceListPanel.textContent = '';
  peerCount.textContent = String(entries.length);

  const online = wsStatus === 'connected';
  devicesSummary.textContent = online ? entries.length + ' online' : entries.length + ' local';
  devicesSummary.classList.toggle('offline', !online);
  devicesOfflineNote.hidden = online;
  if (!online) {
    devicesOfflineText.textContent = manualOffline
      ? 'Simulated offline mode — BroadcastChannel is disabled so edits truly partition.'
      : 'Disconnected from WebSocket server (' + wsUrl + ') — check that y-websocket is running.';
  }

  entries.forEach(([cid, state]) => {
    const isSelf = cid === selfId;
    const user = state.user || { name: 'Peer #' + String(cid).slice(-4), color: '#64748b' };
    const dev = state.device || {};
    const activity = state.activity || 'Idle';
    const isTyping = Boolean(!isSelf && state.typing?.at && now - state.typing.at < TYPING_TTL_MS);

    /* Compact rail item */
    if (deviceListRail) {
      const railRow = document.createElement('div');
      railRow.className = 'rail-device';

      const rAv = document.createElement('div');
      rAv.className = 'rail-device-avatar';
      rAv.style.background = user.color;
      rAv.textContent = user.name.charAt(0).toUpperCase();

      const rDot = document.createElement('span');
      rDot.className = isSelf && !online ? 'rail-device-dot offline' : 'rail-device-dot';
      rAv.appendChild(rDot);

      const rName = document.createElement('span');
      rName.className = 'rail-device-name';
      rName.textContent = isSelf ? user.name + ' (You)' : user.name;

      railRow.append(rAv, rName);
      if (isTyping) {
        const badge = document.createElement('span');
        badge.className = 'rail-device-typing';
        badge.textContent = 'typing…';
        railRow.appendChild(badge);
      }
      deviceListRail.appendChild(railRow);
    }

    /* Full popover card */
    if (deviceListPanel) {
      const card = document.createElement('li');
      card.className = isSelf ? 'device-card is-self' : 'device-card';

      const avatar = document.createElement('div');
      avatar.className = 'device-avatar';
      avatar.style.background = user.color;
      avatar.textContent = user.name.charAt(0).toUpperCase();
      const statusDot = document.createElement('span');
      statusDot.className = isSelf && !online ? 'device-dot offline' : 'device-dot';
      avatar.appendChild(statusDot);

      const info = document.createElement('div');
      info.className = 'device-info';

      const row = document.createElement('div');
      row.className = 'device-row';
      const nameEl = document.createElement('span');
      nameEl.className = 'device-name';
      nameEl.textContent = isSelf ? user.name + ' (You)' : user.name;
      const cidEl = document.createElement('span');
      cidEl.className = 'device-cid mono';
      cidEl.textContent = '#' + String(cid).slice(-4);
      row.append(nameEl, cidEl);

      const meta = document.createElement('div');
      meta.className = 'device-meta';
      meta.textContent = (dev.os || 'OS') + ' · ' + (dev.browser || 'Browser') + (dev.viewport ? ' (' + dev.viewport + ')' : '');

      const tags = document.createElement('div');
      tags.className = 'device-tags';
      const actPill = document.createElement('span');
      actPill.className = isSelf && !online ? 'mini-pill' : 'mini-pill live';
      actPill.textContent = isSelf && !online ? 'Offline (local)' : isTyping ? 'Typing in #' + state.typing.scope : activity;
      tags.appendChild(actPill);

      const joined = formatTime(dev.joinedAt);
      if (joined) {
        const jp = document.createElement('span');
        jp.className = 'mini-pill mono';
        jp.textContent = 'Joined ' + joined;
        tags.appendChild(jp);
      }

      info.append(row, meta, tags);
      card.append(avatar, info);
      deviceListPanel.appendChild(card);
    }
  });
}

wsProvider.awareness.on('change', () => {
  renderDeviceList(false);
  renderTypingIndicators();
  checkIncomingPulses();
});

/* 12. Collaborative Spec Notes (Y.Text) + safe DOM Markdown preview */
let specMode = 'write';

function updateSpecStats(text) {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  specStats.textContent = text.length > 0 ? text.length + ' chars · ' + words + ' words' : '0 chars';
}

function isSafeUrl(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith('#')) return true;
  return /^(https?:\/\/|mailto:)/i.test(s);
}

function appendInlineMarkdown(parent, text) {
  const re = new RegExp(RE_INLINE_SRC, 'g');
  let lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > lastIndex) parent.appendChild(document.createTextNode(text.slice(lastIndex, m.index)));
    if (m[1] !== undefined) {
      const code = document.createElement('code');
      code.textContent = m[1].slice(1, -1);
      parent.appendChild(code);
    } else if (m[2] !== undefined) {
      if (isSafeUrl(m[4])) {
        const a = document.createElement('a');
        a.href = m[4];
        if (!m[4].startsWith('#')) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        appendInlineMarkdown(a, m[3]);
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(m[0]));
      }
    } else if (m[6] !== undefined) {
      const strong = document.createElement('strong');
      appendInlineMarkdown(strong, m[6]);
      parent.appendChild(strong);
    } else if (m[8] !== undefined) {
      const del = document.createElement('del');
      appendInlineMarkdown(del, m[8]);
      parent.appendChild(del);
    } else if (m[10] !== undefined) {
      const em = document.createElement('em');
      appendInlineMarkdown(em, m[10]);
      parent.appendChild(em);
    } else if (m[12] !== undefined) {
      const prev = m.index > 0 ? text[m.index - 1] : '';
      const next = text[m.index + m[0].length] || '';
      if (/[a-zA-Z0-9]/.test(prev) || /[a-zA-Z0-9]/.test(next)) {
        parent.appendChild(document.createTextNode(m[0]));
      } else {
        const em = document.createElement('em');
        appendInlineMarkdown(em, m[12]);
        parent.appendChild(em);
      }
    }
    lastIndex = re.lastIndex;
  }
  if (lastIndex < text.length) parent.appendChild(document.createTextNode(text.slice(lastIndex)));
}

function isBlockStart(line) {
  return (
    RE_FENCE.test(line) ||
    RE_HEADING.test(line) ||
    RE_HR.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line)
  );
}

function renderMarkdownPreview() {
  const source = ySpec.toString();
  specPreview.textContent = '';
  if (!source.trim()) {
    const empty = document.createElement('p');
    empty.className = 'md-empty';
    empty.textContent = 'Nothing in spec notes yet. Switch to Write to start drafting.';
    specPreview.appendChild(empty);
    return;
  }

  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    const fence = line.match(RE_FENCE);
    if (fence) {
      const lang = fence[1].trim();
      const buf = [];
      i++;
      while (i < lines.length && !RE_FENCE.test(lines[i])) buf.push(lines[i++]);
      if (i < lines.length) i++;
      const block = document.createElement('div');
      block.className = 'md-codeblock';
      if (lang) {
        const bar = document.createElement('div');
        bar.className = 'md-code-lang mono';
        bar.textContent = lang;
        block.appendChild(bar);
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = buf.join('\n');
      pre.appendChild(code);
      block.appendChild(pre);
      specPreview.appendChild(block);
      continue;
    }
    const heading = line.match(RE_HEADING);
    if (heading) {
      const h = document.createElement('h' + heading[1].length);
      appendInlineMarkdown(h, heading[2].trim());
      specPreview.appendChild(h);
      i++;
      continue;
    }
    if (RE_HR.test(line)) {
      specPreview.appendChild(document.createElement('hr'));
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i++].replace(/^\s*>\s?/, ''));
      }
      const bq = document.createElement('blockquote');
      const p = document.createElement('p');
      qLines.forEach((ql, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineMarkdown(p, ql);
      });
      bq.appendChild(p);
      specPreview.appendChild(bq);
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const item = lines[i++].replace(/^\s*[-*+]\s+/, '');
        const task = item.match(RE_TASK);
        const li = document.createElement('li');
        if (task) {
          li.className = 'md-task';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = task[1].toLowerCase() === 'x';
          cb.disabled = true;
          const span = document.createElement('span');
          appendInlineMarkdown(span, task[2]);
          li.append(cb, span);
        } else {
          appendInlineMarkdown(li, item);
        }
        ul.appendChild(li);
      }
      specPreview.appendChild(ul);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li');
        appendInlineMarkdown(li, lines[i++].replace(/^\s*\d+\.\s+/, ''));
        ol.appendChild(li);
      }
      specPreview.appendChild(ol);
      continue;
    }
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
      para.push(lines[i++]);
    }
    const p = document.createElement('p');
    para.forEach((pl, idx) => {
      if (idx > 0) p.appendChild(document.createElement('br'));
      appendInlineMarkdown(p, pl);
    });
    specPreview.appendChild(p);
  }
}

function setSpecMode(mode) {
  specMode = mode;
  const preview = mode === 'preview';
  specWriteBtn.classList.toggle('active', !preview);
  specWriteBtn.setAttribute('aria-selected', String(!preview));
  specPreviewBtn.classList.toggle('active', preview);
  specPreviewBtn.setAttribute('aria-selected', String(preview));
  specEditor.hidden = preview;
  specPreview.hidden = !preview;
  if (preview) {
    renderMarkdownPreview();
    setActivity('Previewing spec');
  } else {
    setActivity(document.activeElement === specEditor ? 'Typing in spec' : TAB_META[currentTab].label);
  }
}

specWriteBtn.addEventListener('click', () => setSpecMode('write'));
specPreviewBtn.addEventListener('click', () => setSpecMode('preview'));

function adjustCursor(origPos, delta) {
  let oldIdx = 0;
  let newIdx = 0;
  for (const op of delta) {
    if (op.retain !== undefined) {
      if (origPos <= oldIdx + op.retain) return newIdx + (origPos - oldIdx);
      oldIdx += op.retain;
      newIdx += op.retain;
    } else if (op.insert !== undefined) {
      const len = typeof op.insert === 'string' ? op.insert.length : 1;
      if (origPos <= oldIdx) return newIdx;
      newIdx += len;
    } else if (op.delete !== undefined) {
      if (origPos <= oldIdx + op.delete) return newIdx;
      oldIdx += op.delete;
    }
  }
  return newIdx + (origPos - oldIdx);
}

specEditor.addEventListener('focus', () => setActivity('Typing in spec'));
specEditor.addEventListener('blur', () => {
  clearTyping('spec');
  setActivity(specMode === 'preview' ? 'Previewing spec' : TAB_META[currentTab].label);
});

specEditor.addEventListener('input', () => {
  const prev = ySpec.toString();
  const next = specEditor.value;
  if (prev === next) return;

  markTyping('spec');

  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let endPrev = prev.length;
  let endNext = next.length;
  while (endPrev > start && endNext > start && prev[endPrev - 1] === next[endNext - 1]) {
    endPrev--;
    endNext--;
  }

  doc.transact(() => {
    if (endPrev > start) ySpec.delete(start, endPrev - start);
    if (endNext > start) ySpec.insert(start, next.slice(start, endNext));
  }, LOCAL_TEXT_ORIGIN);
  updateSpecStats(ySpec.toString());
});

ySpec.observe((event, transaction) => {
  pendingScopes.add('spec');
  const updated = ySpec.toString();
  updateSpecStats(updated);
  if (specMode === 'preview') renderMarkdownPreview();
  if (transaction.origin === LOCAL_TEXT_ORIGIN) return;

  const focused = document.activeElement === specEditor;
  const nextStart = focused ? adjustCursor(specEditor.selectionStart, event.changes.delta) : 0;
  const nextEnd = focused ? adjustCursor(specEditor.selectionEnd, event.changes.delta) : 0;
  specEditor.value = updated;
  if (focused) specEditor.setSelectionRange(nextStart, nextEnd);
});

/* 13. Exports (.md RFC report & .json snapshot) */
function safeStem(name) {
  return String(name || 'archsync').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(RE_TRIM_DASH, '') || 'archsync';
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

exportMdBtn.addEventListener('click', () => {
  setExportMenuOpen(false);
  const lines = [
    '# ArchSync Report — ' + roomName,
    '',
    '- Exported: ' + new Date().toISOString(),
    '- State Vector Hash: ' + BT + stateDigestVal.textContent + BT,
    '',
    '## Decisions',
    '',
  ];
  if (yProposals.size === 0) {
    lines.push('_No decisions recorded._');
  } else {
    yProposals.forEach((p) => {
      const up = p.get('votesUp')?.size || 0;
      const down = p.get('votesDown')?.size || 0;
      lines.push(
        '- **[' + (p.get('status') || 'proposed').toUpperCase() + ']** ' +
        p.get('title') + ' (▲ ' + up + ' / ▼ ' + down + ')'
      );
      const sum = p.get('summary');
      if (sum) lines.push('  - ' + sum);
    });
  }
  lines.push('', '## Action Checklist', '');
  if (yTasks.size === 0) {
    lines.push('_No tasks recorded._');
  } else {
    yTasks.forEach((t) => {
      const box = t.get('done') ? 'x' : ' ';
      lines.push(
        '- [' + box + '] **' + (t.get('priority') || 'P1') + '** ' +
        t.get('text') + ' _(' + (t.get('owner') || 'Member') + ')_'
      );
    });
  }
  const spec = ySpec.toString().trim();
  if (spec) {
    lines.push('', '## Spec Notes', '', spec);
  }
  downloadFile(safeStem(roomName) + '-report.md', lines.join('\n') + '\n', 'text/markdown;charset=utf-8');
});

exportJsonBtn.addEventListener('click', () => {
  setExportMenuOpen(false);
  const snapshot = {
    room: roomName,
    stateVectorHash: stateDigestVal.textContent,
    exportedAt: new Date().toISOString(),
    decisions: Array.from(yProposals.values()).map((p) => ({
      id: p.get('id'),
      title: p.get('title'),
      summary: p.get('summary') || '',
      status: p.get('status') || 'proposed',
      author: p.get('author') || '',
      createdAt: p.get('createdAt'),
      votesUp: p.get('votesUp') ? Object.fromEntries(p.get('votesUp').entries()) : {},
      votesDown: p.get('votesDown') ? Object.fromEntries(p.get('votesDown').entries()) : {},
    })),
    tasks: Array.from(yTasks.values()).map((t) => ({
      id: t.get('id'),
      text: t.get('text'),
      priority: t.get('priority') || 'P1',
      done: Boolean(t.get('done')),
      owner: t.get('owner') || '',
      createdAt: t.get('createdAt'),
    })),
    spec: ySpec.toString(),
  };
  downloadFile(safeStem(roomName) + '-snapshot.json', JSON.stringify(snapshot, null, 2) + '\n', 'application/json;charset=utf-8');
});

/* 14. Keyboard shortcuts */
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!devicesPanel.hidden) setDevicesPanelOpen(false);
    if (!exportMenu.hidden) setExportMenuOpen(false);
    if (railEl?.classList.contains('open')) setMobileRailOpen(false);
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  const tag = document.activeElement?.tagName;
  const inOtherInput = (tag === 'INPUT' || tag === 'TEXTAREA') && document.activeElement !== specEditor;
  if (mod && !e.altKey && !inOtherInput) {
    const key = e.key.toLowerCase();
    if (key === 'z') {
      e.preventDefault();
      if (e.shiftKey) {
        if (undoManager.canRedo()) undoManager.redo();
      } else if (undoManager.canUndo()) {
        undoManager.undo();
      }
    } else if (key === 'y') {
      e.preventDefault();
      if (undoManager.canRedo()) undoManager.redo();
    }
  }
});

/* Initial render */
specEditor.value = ySpec.toString();
updateSpecStats(specEditor.value);
renderProposals();
renderTasks();
renderWireLog();
updateStateDigest(false);
renderDeviceList(true);
renderTypingIndicators();