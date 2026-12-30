const STORAGE_KEY = 'shopping-memo-items';
const API_KEY_STORAGE = 'shopping-memo-gemini-key';
const FLYER_PROXY_STORAGE = 'shopping-memo-flyer-proxy';
const FLYER_PROXY_SECRET_STORAGE = 'shopping-memo-flyer-proxy-secret';
const TAB_STORAGE_KEY = 'shopping-memo-active-tab';
const UNSET_STORE_LABEL = '未設定';
/**
 * チラシ機能（解析・献立）は 2026-11-29 から一時的に止めている。コードは残し、
 * true に戻すとタブごと復活する。
 */
const FLYER_ENABLED = false;
const DEFAULT_FLYER_PROXY_URL = 'https://shopping-memo-flyer-proxy.momonga3594.workers.dev';

/** Built-in store flyer pages (resolved by the flyer proxy). */
const FLYER_PRESETS = [
  {
    id: 'uoroku-kandoji',
    url: 'https://www.uoroku.co.jp/shop/flyer/kandoji.html',
  },
  {
    id: 'aeon-toyano',
    url: 'https://www.aeon.com/store/%E3%82%A4%E3%82%AA%E3%83%B3/%E3%82%A4%E3%82%AA%E3%83%B3%E3%81%A8%E3%82%84%E3%81%AE%E5%BA%97/?is_browser=true',
  },
  {
    id: 'harashin-kurosaki',
    url: 'https://www.harashinnarus.jp/shops/kurosaki/',
  },
];

/**
 * Primary + fallbacks if a model name is unavailable (free tier, text+image in, JSON out).
 * Checked 2026-10-27 against ai.google.dev/gemini-api/docs/models, /pricing, /deprecations.
 */
const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
];

/**
 * 「AIで整理」専用の順番。短い文から品名を拾うだけなので、いちばん軽くて速い
 * 3.5 Flash-Lite（thinking minimal）を先に呼ぶ。2026-11-29 に aistudio.google.com/docs
 * の models / thinking で 3 つとも無料枠・minimal の可否を確認。
 */
const GEMINI_ORGANIZE_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
];

/** One Gemini call gives up after this long, so the button never spins forever. */
const GEMINI_TIMEOUT_MS = 25000;

/** Models whose thinking_level supports 'minimal' (gemini-3.8-flash: low/medium/high only). */
const GEMINI_MINIMAL_THINKING = new Set(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);

/**
 * @param {string} model
 * @param {'text' | 'vision'} kind text = organize/meal (as light as possible), vision = low
 */
function thinkingLevelFor(model, kind) {
  if (kind === 'vision') return 'low';
  return GEMINI_MINIMAL_THINKING.has(model) ? 'minimal' : 'low';
}

/** @typedef {{ id: string, name: string, qty: string, store: string, done: boolean }} Item */

const els = {
  app: document.getElementById('app'),
  appTitle: document.getElementById('app-title'),
  listToolbar: document.getElementById('list-toolbar'),
  flyerSubtitle: document.getElementById('flyer-subtitle'),
  panelMemo: document.getElementById('panel-memo'),
  panelFlyer: document.getElementById('panel-flyer'),
  tabMemo: document.getElementById('tab-memo'),
  tabFlyer: document.getElementById('tab-flyer'),
  form: document.getElementById('add-form'),
  input: document.getElementById('item-input'),
  qty: document.getElementById('qty-input'),
  store: document.getElementById('store-input'),
  storeSuggestions: document.getElementById('store-suggestions'),
  list: document.getElementById('item-list'),
  empty: document.getElementById('empty-state'),
  count: document.getElementById('item-count'),
  clearDone: document.getElementById('clear-done-btn'),
  mic: document.getElementById('mic-btn'),
  voiceStatus: document.getElementById('voice-status'),
  voiceNote: document.getElementById('voice-note'),
  settingsBtn: document.getElementById('settings-btn'),
  settingsDialog: document.getElementById('settings-dialog'),
  apiKeyInput: document.getElementById('api-key-input'),
  proxyUrlInput: document.getElementById('proxy-url-input'),
  proxySecretInput: document.getElementById('proxy-secret-input'),
  saveKeyBtn: document.getElementById('save-key-btn'),
  clearKeyBtn: document.getElementById('clear-key-btn'),
  settingsStatus: document.getElementById('settings-status'),
  aiBtn: document.getElementById('ai-organize-btn'),
  flyerFileInput: document.getElementById('flyer-file-input'),
  flyerUrlInput: document.getElementById('flyer-url-input'),
  flyerUrlBtn: document.getElementById('flyer-url-btn'),
  flyerPreviewWrap: document.getElementById('flyer-preview-wrap'),
  flyerPreview: document.getElementById('flyer-preview'),
  flyerPagePicker: document.getElementById('flyer-page-picker'),
  flyerPageList: document.getElementById('flyer-page-list'),
  flyerStatus: document.getElementById('flyer-status'),
  flyerReview: document.getElementById('flyer-review'),
  flyerCandidateList: document.getElementById('flyer-candidate-list'),
  flyerSelectAll: document.getElementById('flyer-select-all'),
  flyerDeselectAll: document.getElementById('flyer-deselect-all'),
  flyerAddBtn: document.getElementById('flyer-add-btn'),
  flyerClearBtn: document.getElementById('flyer-clear-btn'),
  flyerMealBtn: document.getElementById('flyer-meal-btn'),
  flyerMeals: document.getElementById('flyer-meals'),
  flyerMealList: document.getElementById('flyer-meal-list'),
};

/** @type {Item[]} */
let items = loadItems();
let recognition = null;
let listening = false;
/** Text already in the box when the mic was started; speech is appended to it. */
let voiceBaseText = '';
let aiBusy = false;
let flyerBusy = false;
let mealBusy = false;
/** Bumped when the flyer review is cleared so an in-flight meal response is dropped. */
let mealEpoch = 0;
/** @type {{ mimeType: string, data: string } | null} */
let flyerImagePayload = null;
/** @type {string | null} */
let flyerPreviewUrl = null;
/** @type {'memo' | 'flyer'} */
let activeTab = loadActiveTab();
/** List before the last delete / clear-done, while 「元に戻す」 is offered. @type {Item[] | null} */
let undoSnapshot = null;
let undoTimer = 0;
/** Row being edited and its unsaved text. @type {{ id: string, name: string, qty: string, store: string } | null} */
let editDraft = null;

function loadActiveTab() {
  if (!FLYER_ENABLED) return 'memo';
  try {
    const v = localStorage.getItem(TAB_STORAGE_KEY);
    return v === 'flyer' ? 'flyer' : 'memo';
  } catch {
    return 'memo';
  }
}

function saveActiveTab(tab) {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab);
  } catch {
    /* ignore */
  }
}

/**
 * @param {'memo' | 'flyer'} tab
 */
function setActiveTab(tab) {
  if (tab !== 'memo' && tab !== 'flyer') tab = 'memo';
  if (!FLYER_ENABLED) tab = 'memo';
  activeTab = tab;
  saveActiveTab(tab);
  els.app.dataset.tab = tab;

  const isMemo = tab === 'memo';
  els.panelMemo.hidden = !isMemo;
  els.panelFlyer.hidden = isMemo;
  els.listToolbar.hidden = !isMemo;
  els.flyerSubtitle.hidden = isMemo;

  els.appTitle.textContent = isMemo ? '買い物メモ' : 'チラシ';
  document.title = isMemo ? '買い物メモ' : 'チラシ｜買い物メモ';

  els.tabMemo.classList.toggle('active', isMemo);
  els.tabFlyer.classList.toggle('active', !isMemo);
  els.tabMemo.setAttribute('aria-selected', isMemo ? 'true' : 'false');
  els.tabFlyer.setAttribute('aria-selected', isMemo ? 'false' : 'true');
  els.tabMemo.tabIndex = isMemo ? 0 : -1;
  els.tabFlyer.tabIndex = isMemo ? -1 : 0;

  if (!isMemo && undoSnapshot) hideUndo();

  // Stop listening mic when leaving memo
  if (!isMemo && listening && recognition) {
    try {
      recognition.stop();
    } catch {
      /* ignore */
    }
  }
}

function uid() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeStore(value) {
  return String(value || '').trim();
}

function loadItems() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.name === 'string')
      .map((x) => ({
        id: String(x.id || uid()),
        name: String(x.name).trim(),
        qty: String(x.qty || '').trim(),
        // Migration: old items without store → empty string
        store: normalizeStore(x.store),
        done: Boolean(x.done),
      }))
      .filter((x) => x.name);
  } catch {
    return [];
  }
}

function saveItems() {
  // Any other change ends the undo window, so undo never rolls back a later edit.
  if (undoSnapshot) hideUndo();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    return true;
  } catch {
    // Keep the in-memory list (it is what is rendered) and tell the user.
    const msg = '端末に保存できませんでした（容量不足など）。リストは表示中ですが、再読み込みすると失われる可能性があります。';
    setStatus(msg, true);
    if (typeof setFlyerStatus === 'function' && activeTab === 'flyer') setFlyerStatus(msg, true);
    return false;
  }
}

function getApiKey() {
  try {
    return (localStorage.getItem(API_KEY_STORAGE) || '').trim();
  } catch {
    return '';
  }
}

function setApiKey(key) {
  const trimmed = (key || '').trim();
  if (trimmed) {
    localStorage.setItem(API_KEY_STORAGE, trimmed);
  } else {
    localStorage.removeItem(API_KEY_STORAGE);
  }
}

/**
 * Never saved → the production proxy (its URL is public; access needs PROXY_SECRET).
 * Saved as '' → the user explicitly turned the proxy off.
 */
function getFlyerProxyUrl() {
  try {
    const raw = localStorage.getItem(FLYER_PROXY_STORAGE);
    if (raw === null) return DEFAULT_FLYER_PROXY_URL;
    return raw.trim().replace(/\/$/, '');
  } catch {
    return DEFAULT_FLYER_PROXY_URL;
  }
}

function setFlyerProxyUrl(url) {
  const trimmed = (url || '').trim().replace(/\/$/, '');
  localStorage.setItem(FLYER_PROXY_STORAGE, trimmed);
}

function resetFlyerProxyUrl() {
  localStorage.removeItem(FLYER_PROXY_STORAGE);
}

function getFlyerProxySecret() {
  try {
    return (localStorage.getItem(FLYER_PROXY_SECRET_STORAGE) || '').trim();
  } catch {
    return '';
  }
}

function setFlyerProxySecret(secret) {
  const trimmed = (secret || '').trim();
  if (trimmed) {
    localStorage.setItem(FLYER_PROXY_SECRET_STORAGE, trimmed);
  } else {
    localStorage.removeItem(FLYER_PROXY_SECRET_STORAGE);
  }
}

function setStatus(text, isError = false) {
  els.voiceStatus.textContent = text;
  els.voiceStatus.classList.toggle('error', isError);
}

function setSettingsStatus(text, isError = false) {
  els.settingsStatus.textContent = text;
  els.settingsStatus.classList.toggle('error', isError);
}

/** Recent / used store names for suggestions (non-empty, unique, sorted ja). */
function getUsedStores() {
  const set = new Set();
  for (const item of items) {
    const s = normalizeStore(item.store);
    if (s) set.add(s);
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'ja'));
}

function refreshStoreSuggestions() {
  if (!els.storeSuggestions) return;
  els.storeSuggestions.innerHTML = '';
  for (const store of getUsedStores()) {
    const opt = document.createElement('option');
    opt.value = store;
    els.storeSuggestions.appendChild(opt);
  }
}

/**
 * Group items by store. Non-empty stores sorted alphabetically (ja);
 * 「未設定」(empty) last. Within a group, preserve items[] order.
 * @returns {{ key: string, label: string, items: Item[] }[]}
 */
function groupItemsByStore(list) {
  /** @type {Map<string, Item[]>} */
  const map = new Map();
  for (const item of list) {
    const key = normalizeStore(item.store);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  const keys = [...map.keys()].sort((a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1; // 未設定 last
    if (!b) return -1;
    return a.localeCompare(b, 'ja');
  });
  return keys.map((key) => ({
    key,
    label: key || UNSET_STORE_LABEL,
    items: map.get(key),
  }));
}

function render() {
  els.list.innerHTML = '';
  const remaining = items.filter((i) => !i.done).length;
  const doneCount = items.filter((i) => i.done).length;

  if (items.length === 0) {
    els.empty.classList.remove('hidden');
    els.count.textContent = '';
  } else {
    els.empty.classList.add('hidden');
    els.count.textContent =
      doneCount > 0
        ? `残り ${remaining}/${items.length}`
        : `${items.length} 件`;
  }

  els.clearDone.hidden = doneCount === 0;
  refreshStoreSuggestions();

  const groups = groupItemsByStore(items);
  for (const group of groups) {
    const header = document.createElement('li');
    header.className = 'store-group-header';
    header.setAttribute('role', 'presentation');
    const title = document.createElement('span');
    title.className = 'store-group-title';
    title.textContent = group.label;
    const badge = document.createElement('span');
    badge.className = 'store-group-count';
    badge.textContent = `${group.items.length}`;
    header.append(title, badge);
    els.list.appendChild(header);

    // Remaining items first, done items sink to the bottom of their group (stable order).
    const ordered = [...group.items.filter((i) => !i.done), ...group.items.filter((i) => i.done)];
    for (const item of ordered) {
      els.list.appendChild(
        editDraft?.id === item.id ? createEditElement(item) : createItemElement(item),
      );
    }
  }
}

function createItemElement(item) {
  const li = document.createElement('li');
  li.className = `item${item.done ? ' done' : ''}`;
  li.dataset.id = item.id;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'toggle-btn';
  toggle.setAttribute(
    'aria-label',
    item.done ? `${item.name}を未完了に戻す` : `${item.name}を完了にする`,
  );
  toggle.textContent = '✓';
  toggle.addEventListener('click', () => toggleItem(item.id));

  const body = document.createElement('div');
  body.className = 'item-body';
  // Tapping the name area also toggles (the round button stays for screen readers).
  body.addEventListener('click', () => {
    toggleItem(item.id);
  });
  const name = document.createElement('span');
  name.className = 'item-name';
  name.textContent = item.name;
  body.appendChild(name);
  if (item.qty) {
    const qty = document.createElement('span');
    qty.className = 'item-qty';
    qty.textContent = item.qty;
    body.appendChild(qty);
  }

  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'edit-btn';
  edit.textContent = '⋯';
  edit.setAttribute('aria-label', `${item.name}を編集・削除`);
  edit.addEventListener('click', () => beginEdit(item));

  li.append(toggle, body, edit);
  return li;
}

/* ---------- Row editor (name / qty / store / delete) ---------- */

/** Open the editor in place of the row. Not focused, so 削除 does not raise the keyboard. */
function beginEdit(item) {
  editDraft = { id: item.id, name: item.name, qty: item.qty, store: item.store };
  render();
  els.list.querySelector('.item-edit')?.scrollIntoView({ block: 'nearest' });
}

/** Inputs write to editDraft, so a re-render (another row toggled, AI add) keeps them. */
function createEditElement(item) {
  const li = document.createElement('li');
  li.className = 'item-edit';
  li.dataset.id = item.id;
  const form = document.createElement('form');
  form.className = 'edit-form';
  form.autocomplete = 'off';

  const field = (key, label, placeholder, maxLength) => {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = `meta-input edit-${key}`;
    input.value = editDraft[key];
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    input.setAttribute('aria-label', label);
    input.addEventListener('input', () => {
      editDraft[key] = input.value;
    });
    return input;
  };
  const name = field('name', '品名', '品名', 500);
  const qty = field('qty', '数量', '数量 例: 2個', 20);
  const store = field('store', '購入先', '購入先（空で未設定）', 40);
  store.setAttribute('list', 'store-suggestions');
  const meta = document.createElement('div');
  meta.className = 'edit-row';
  meta.append(qty, store);

  const error = document.createElement('p');
  error.className = 'edit-error';
  error.setAttribute('role', 'alert');

  const button = (type, cls, text, onClick) => {
    const b = document.createElement('button');
    b.type = type;
    b.className = `edit-action ${cls}`;
    b.textContent = text;
    if (onClick) b.addEventListener('click', onClick);
    return b;
  };
  const actions = document.createElement('div');
  actions.className = 'edit-row';
  actions.append(
    button('button', 'edit-delete', '削除', () => {
      editDraft = null;
      deleteItem(item.id);
    }),
    button('button', 'edit-cancel', 'やめる', closeEdit),
    button('submit', 'edit-save', '保存'),
  );

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    error.textContent = saveEdit(item);
  });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeEdit();
  });
  form.append(name, meta, error, actions);
  li.append(form);
  return li;
}

function closeEdit() {
  editDraft = null;
  render();
}

/** @returns {string} message when it cannot be saved, '' when saved */
function saveEdit(item) {
  const name = editDraft.name.trim();
  const store = normalizeStore(editDraft.store);
  if (!name) return '品名を入れてください';
  const moved = name.toLowerCase() !== item.name.toLowerCase() || store !== (item.store || '');
  if (!item.done && moved && hasOpenItem(name, store)) return `「${name}」はもうリストにあります`;
  item.name = name;
  item.qty = editDraft.qty.trim();
  item.store = store;
  saveItems();
  closeEdit();
  return '';
}

/** An unchecked item with the same name (case-insensitive) and store is already listed. */
function hasOpenItem(name, store) {
  const key = String(name || '').trim().toLowerCase();
  const s = normalizeStore(store);
  return items.some((i) => !i.done && i.name.toLowerCase() === key && (i.store || '') === s);
}

/** @returns {boolean} true when added, false when blank or already listed */
function addItem(name, qty = '', store = '') {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (hasOpenItem(trimmed, store)) return false;
  items.unshift({
    id: uid(),
    name: trimmed,
    qty: qty.trim(),
    store: normalizeStore(store),
    done: false,
  });
  saveItems();
  render();
  return true;
}

function addItemsFromAi(extracted) {
  const added = [];
  for (const raw of extracted) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    if (!name) continue;
    const qty = String(raw.quantity ?? raw.qty ?? '').trim();
    const store = normalizeStore(raw.store ?? raw.destination ?? '');
    const key = name.toLowerCase();
    const exists = items.some(
      (i) =>
        !i.done &&
        i.name.toLowerCase() === key &&
        (i.qty || '') === qty &&
        (i.store || '') === store,
    );
    if (exists) continue;
    items.unshift({
      id: uid(),
      name,
      qty,
      store,
      done: false,
    });
    added.push(name);
  }
  if (added.length) {
    saveItems();
    render();
  }
  return added.length;
}

function toggleItem(id) {
  const item = items.find((i) => i.id === id);
  if (!item) return;
  item.done = !item.done;
  saveItems();
  render();
}

/* ---------- Undo (delete / clear done) ---------- */

const UNDO_MS = 5000;
const undoEls = {
  toast: document.getElementById('undo-toast'),
  message: document.getElementById('undo-message'),
  button: document.getElementById('undo-btn'),
};
function hideUndo() {
  clearTimeout(undoTimer);
  undoSnapshot = null;
  undoEls.toast.hidden = true;
}

/** Keep the toast just above the composer (its height changes with status lines). */
function positionUndoToast() {
  const composer = els.panelMemo.querySelector('.composer');
  const top = composer?.getBoundingClientRect().top;
  const bottom = top ? Math.max(8, window.innerHeight - top + 8) : 96;
  undoEls.toast.style.bottom = `${bottom}px`;
}

/**
 * @param {string} message
 * @param {Item[]} before list as it was before the destructive action
 */
function offerUndo(message, before) {
  clearTimeout(undoTimer);
  undoSnapshot = before;
  setStatus('');
  undoEls.message.textContent = message;
  undoEls.toast.hidden = false;
  positionUndoToast();
  undoTimer = setTimeout(hideUndo, UNDO_MS);
}

undoEls.button.addEventListener('click', () => {
  if (!undoSnapshot) return;
  items = undoSnapshot;
  hideUndo();
  saveItems();
  setStatus('元に戻しました');
  render();
});

function snapshotItems() {
  return items.map((i) => ({ ...i }));
}

function deleteItem(id) {
  const target = items.find((i) => i.id === id);
  if (!target) return;
  const before = snapshotItems();
  items = items.filter((i) => i.id !== id);
  saveItems();
  render();
  offerUndo(`「${target.name}」を削除しました`, before);
}

function clearDone() {
  const count = items.filter((i) => i.done).length;
  if (count === 0) return;
  const before = snapshotItems();
  items = items.filter((i) => !i.done);
  saveItems();
  render();
  offerUndo(`完了済み ${count} 件を消しました`, before);
}

/* ---------- Composer: collapsed to one row until used ---------- */

const composerEl = document.getElementById('composer');
const composerStoreHint = document.getElementById('composer-store-hint');

/** Expanded while focused, while text is in the box, or while AI / voice is working. */
function updateComposer() {
  const focused = composerEl.contains(document.activeElement);
  const expanded = focused || Boolean(els.input.value.trim()) || aiBusy || listening;
  composerEl.classList.toggle('expanded', expanded);
  // One line to start with; grows with the text up to the CSS max-height.
  els.input.style.height = 'auto';
  els.input.style.height = expanded ? `${els.input.scrollHeight + 4}px` : '';
  const store = normalizeStore(els.store.value);
  // The store field is kept between adds, so say so while it is hidden.
  composerStoreHint.textContent = store ? `📍 次の追加は「${store}」に入ります` : '';
  if (undoSnapshot) positionUndoToast();
}

composerEl.addEventListener('focusin', updateComposer);
composerEl.addEventListener('focusout', () => {
  // Let a tap on 追加 / AIで整理 land before collapsing.
  setTimeout(updateComposer, 150);
});
els.input.addEventListener('input', updateComposer);
els.store.addEventListener('input', updateComposer);
updateComposer();

/**
 * Split the composer text into item names on newlines and Japanese/ASCII commas.
 * Spaces are kept (e.g. 「ハーゲンダッツ バニラ」 stays one item).
 */
function splitItemNames(text) {
  return String(text || '')
    .split(/[\n\r、，,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  // The same name twice in one entry (「卵、卵」) counts once.
  const names = [...new Map(splitItemNames(els.input.value).map((n) => [n.toLowerCase(), n])).values()];
  if (names.length === 0) return;
  // Quantity is ambiguous for several items, so it is only used for a single item.
  const qty = names.length === 1 ? els.qty.value : '';
  const skipped = [];
  let added = 0;
  for (const name of [...names].reverse()) {
    if (addItem(name, qty, els.store.value)) added += 1;
    else if (!skipped.includes(name)) skipped.unshift(name);
  }
  if (skipped.length) {
    const list = skipped.map((n) => `「${n}」`).join('');
    setStatus(
      added
        ? `${added} 件追加しました（${list}はもうリストにあります）`
        : `${list}はもうリストにあります`,
      !added,
    );
  } else if (names.length > 1) {
    setStatus(`${added} 件追加しました`);
  } else {
    setStatus('');
  }
  els.input.value = '';
  els.qty.value = '';
  // Keep store value for consecutive adds to the same destination
  els.input.focus();
  updateComposer();
});

els.clearDone.addEventListener('click', () => {
  if (items.some((i) => i.done)) clearDone();
});

/* ---------- Settings ---------- */

const flyerSettings = document.getElementById('flyer-settings');
// Folded while the flyer feature is off, so 保存 fits on one screen.
flyerSettings.open = FLYER_ENABLED;

function openSettings() {
  els.apiKeyInput.value = getApiKey();
  els.proxyUrlInput.value = getFlyerProxyUrl();
  els.proxySecretInput.value = getFlyerProxySecret();
  const parts = [];
  parts.push(getApiKey() ? 'APIキー設定済' : 'APIキー未設定');
  if (FLYER_ENABLED) parts.push(getFlyerProxyUrl() ? 'プロキシ設定済' : 'プロキシ未設定');
  setSettingsStatus(parts.join(' / '));
  // Focus stays on the × button: focusing the key field would raise the phone keyboard.
  els.settingsDialog.showModal();
}

els.settingsBtn.addEventListener('click', openSettings);

els.saveKeyBtn.addEventListener('click', () => {
  const key = els.apiKeyInput.value.trim();
  const proxyRaw = els.proxyUrlInput.value.trim();
  const proxySecret = els.proxySecretInput.value.trim();

  if (proxyRaw) {
    let proxyUrl;
    try {
      proxyUrl = new URL(proxyRaw);
    } catch {
      flyerSettings.open = true;
      setSettingsStatus('プロキシURLの形式が正しくありません', true);
      return;
    }
    if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
      flyerSettings.open = true;
      setSettingsStatus('プロキシURLは http または https にしてください', true);
      return;
    }
  }

  // Persist whatever is currently in the form (empty clears that field)
  if (key) {
    setApiKey(key);
  }
  setFlyerProxyUrl(proxyRaw);
  setFlyerProxySecret(proxySecret);

  if (!getApiKey() && !getFlyerProxyUrl()) {
    setSettingsStatus('APIキーまたはプロキシURLを入力して保存してください', true);
    return;
  }

  const parts = [];
  parts.push(getApiKey() ? 'APIキー保存済' : 'APIキー未設定');
  if (FLYER_ENABLED) parts.push(getFlyerProxyUrl() ? 'プロキシ保存済' : 'プロキシ未設定');
  setSettingsStatus(parts.join(' / '));
});

els.clearKeyBtn.addEventListener('click', () => {
  const ok = window.confirm(
    'Gemini APIキーとプロキシ用シークレットをこの端末から削除し、プロキシURLを標準に戻します。よろしいですか？',
  );
  if (!ok) return;
  setApiKey('');
  resetFlyerProxyUrl();
  setFlyerProxySecret('');
  els.apiKeyInput.value = '';
  els.proxyUrlInput.value = getFlyerProxyUrl();
  els.proxySecretInput.value = '';
  setSettingsStatus('APIキーとシークレットを削除し、プロキシURLを標準に戻しました');
});

els.settingsDialog.addEventListener('click', (e) => {
  if (e.target === els.settingsDialog) {
    els.settingsDialog.close();
  }
});

/* ---------- Gemini AI organize ---------- */

function buildOrganizePrompt(text) {
  return [
    'あなたは買い物リスト整理アシスタントです。',
    '次の日本語の自由文・音声認識テキストから、買い物アイテムだけを抽出してください。',
    '雑談や買い物以外の内容は無視し、似たアイテムは合理的にまとめてください。',
    '数量が分かる場合は quantity に短い日本語（例: "2個", "1パック"）で入れてください。分からなければ空文字か省略。',
    '購入先（店名・行き先）が文中で明確な場合のみ store に入れてください。',
    '例: 「イオンで牛乳と卵」→ [{"name":"牛乳","store":"イオン"},{"name":"卵","store":"イオン"}]',
    '例: 「原信で豆腐、洗剤も」→ 豆腐は store:"原信"。洗剤の購入先が不明なら store は空か省略。',
    '推測や一般論で店名を付けないでください。不明なら store を省略または空文字。',
    '出力は JSON 配列のみ。形式: [{"name":"牛乳","quantity":"1本","store":"イオン"},{"name":"卵"}]',
    'アイテムが無い場合は [] を返してください。説明文やコードフェンスは付けないでください。',
    '',
    '【テキスト】',
    text,
  ].join('\n');
}

function extractJsonArray(text) {
  const cleaned = String(text || '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.items)) return parsed.items;
  } catch {
    /* fall through */
  }
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      /* broken JSON → friendly 'parse' error below, not the engine's English message */
    }
  }
  throw new Error('parse');
}

function mapGeminiError(status, bodyText) {
  const lower = (bodyText || '').toLowerCase();
  if (status === 400 && (lower.includes('api key') || lower.includes('api_key'))) {
    return 'APIキーが無効です。設定で正しいキーを保存してください。';
  }
  if (status === 401 || status === 403) {
    return 'APIキーが無効か、利用が許可されていません。設定を確認してください。';
  }
  if (status === 429) {
    return '利用上限（クォータ）に達しました。しばらく待ってから再試行してください。';
  }
  if (status >= 500) {
    return 'Geminiサーバーでエラーが発生しました。しばらく待って再試行してください。';
  }
  if (lower.includes('not found') || lower.includes('is not found')) {
    return 'model_not_found';
  }
  return null;
}

/**
 * @param {string} apiKey
 * @param {string} model
 * @param {string} userText
 */
async function callGemini(apiKey, model, userText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  const res = await geminiFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildOrganizePrompt(userText) }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        // Text-only list cleanup needs little reasoning; minimal is faster.
        thinkingConfig: { thinkingLevel: thinkingLevelFor(model, 'text') },
      },
    }),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    const mapped = mapGeminiError(res.status, bodyText);
    const err = new Error(mapped || `HTTP ${res.status}`);
    err.code = mapped === 'model_not_found' ? 'model_not_found' : 'http';
    err.status = res.status;
    err.body = bodyText;
    throw err;
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    const err = new Error('レスポンスの解析に失敗しました。');
    err.code = 'parse';
    throw err;
  }

  const textOut =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('') || '';

  if (!textOut) {
    const block = data?.promptFeedback?.blockReason;
    const err = new Error(
      block
        ? `リクエストがブロックされました（${block}）。`
        : 'AIから有効な応答がありませんでした。',
    );
    err.code = 'empty';
    throw err;
  }

  return extractJsonArray(textOut);
}

async function callGeminiWithFallback(apiKey, userText) {
  const models = GEMINI_ORGANIZE_MODELS;
  let lastError = null;
  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    try {
      return await callGemini(apiKey, model, userText);
    } catch (err) {
      err.model = err.model || model;
      lastError = err;
      // thinkingConfig rejected → same model without it, before moving to the next model
      // (a rejection message may contain "unsupported", which also matches the model check).
      if (isThinkingConfigRejection(err)) {
        try {
          return await callGeminiPlain(apiKey, model, userText);
        } catch (err2) {
          err2.model = err2.model || model;
          lastError = err2;
          if (canFallbackGeminiModel(err2) && i < models.length - 1) continue;
          throw err2;
        }
      }
      if (canFallbackGeminiModel(err) && i < models.length - 1) continue;
      throw err;
    }
  }
  throw lastError || new Error('Gemini呼び出しに失敗しました。');
}

/** fetch() to Gemini that gives up after GEMINI_TIMEOUT_MS with a Japanese message. */
async function geminiFetch(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const e = new Error(
        `AIの応答が ${GEMINI_TIMEOUT_MS / 1000} 秒以内に返りませんでした。電波の良い場所でもう一度試してください。`,
      );
      e.code = 'timeout';
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Same as callGemini but without thinkingConfig (older flash models). */
async function callGeminiPlain(apiKey, model, userText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  const res = await geminiFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildOrganizePrompt(userText) }] }],
      generationConfig: {
        responseMimeType: 'application/json',
      },
    }),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    const mapped = mapGeminiError(res.status, bodyText);
    const err = new Error(mapped || `HTTP ${res.status}`);
    err.code = mapped === 'model_not_found' ? 'model_not_found' : 'http';
    err.status = res.status;
    err.body = bodyText;
    err._retriedNoThinking = true;
    throw err;
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    throw new Error('parse');
  }
  const textOut =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('') || '';
  if (!textOut) {
    const err = new Error('AIから有効な応答がありませんでした。');
    err.code = 'empty';
    throw err;
  }
  return extractJsonArray(textOut);
}

/**
 * Short technical detail for the user to report, e.g. "gemini-3.8-flash / HTTP 400: ...".
 * Google's message is included (it never contains the API key).
 */
function geminiErrorDetail(err) {
  if (!err) return '';
  const parts = [];
  if (err.model) parts.push(err.model);
  if (typeof err.status === 'number') parts.push(`HTTP ${err.status}`);
  let google = '';
  if (typeof err.body === 'string') {
    try {
      google = JSON.parse(err.body)?.error?.message || '';
    } catch {
      google = err.body;
    }
  }
  google = String(google).replace(/\s+/g, ' ').trim().slice(0, 120);
  const head = parts.join(' / ');
  if (!head && !google) return '';
  return `（詳細: ${[head, google].filter(Boolean).join(': ')}）`;
}

function friendlyAiError(err) {
  const base = friendlyAiErrorBase(err);
  const detail = geminiErrorDetail(err);
  return detail ? `${base}${detail}` : base;
}

function friendlyAiErrorBase(err) {
  if (!err) return 'AI整理に失敗しました。';
  if (err.message && !err.message.startsWith('HTTP') && err.message !== 'parse') {
    if (err.message === 'model_not_found') {
      return '利用可能なGeminiモデルが見つかりませんでした。';
    }
    return err.message;
  }
  if (err.code === 'parse' || err.message === 'parse') {
    return 'AIの応答を解析できませんでした。もう一度試してください。';
  }
  if (err.name === 'TypeError' || /failed to fetch|network/i.test(String(err.message))) {
    return 'ネットワークエラーです。接続を確認して再試行してください。';
  }
  return 'AI整理に失敗しました。しばらくしてから再試行してください。';
}

async function organizeWithAi() {
  if (aiBusy) return;

  const text = els.input.value.trim();
  if (!text) {
    setStatus('整理するテキストを入力してください', true);
    return;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    setStatus('APIキーが未設定です。設定を開いてください。', true);
    openSettings();
    return;
  }

  aiBusy = true;
  els.aiBtn.disabled = true;
  els.aiBtn.classList.add('busy');
  setStatus('AIが整理しています…');
  // Show elapsed seconds so a slow reply does not look like a frozen button.
  const startedAt = Date.now();
  const ticker = setInterval(() => {
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    if (aiBusy) setStatus(`AIが整理しています…（${sec}秒）`);
  }, 1000);

  try {
    const extracted = await callGeminiWithFallback(apiKey, text);
    const tookSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    // If composer has a store set and AI omitted store, apply as fallback
    const fallbackStore = normalizeStore(els.store.value);
    if (fallbackStore) {
      for (const raw of extracted) {
        if (!raw || typeof raw !== 'object') continue;
        if (!normalizeStore(raw.store ?? raw.destination ?? '')) {
          raw.store = fallbackStore;
        }
      }
    }
    const count = addItemsFromAi(extracted);
    if (count === 0) {
      setStatus('買い物アイテムが見つかりませんでした', true);
    } else {
      els.input.value = '';
      els.qty.value = '';
      setStatus(`${count} 件をリストに追加しました（${tookSec}秒）`);
    }
  } catch (err) {
    setStatus(friendlyAiError(err), true);
  } finally {
    clearInterval(ticker);
    aiBusy = false;
    els.aiBtn.disabled = false;
    els.aiBtn.classList.remove('busy');
    updateComposer();
  }
}

els.aiBtn.addEventListener('click', () => {
  organizeWithAi();
});


/* ---------- Flyer (チラシ) import ---------- */

const FLYER_CORS_ERROR =
  'このURLの画像を直接取得できませんでした。スクショか保存した画像を『写真・ギャラリー』から選んでください。';

function setFlyerStatus(text, isError = false) {
  els.flyerStatus.textContent = text;
  els.flyerStatus.classList.toggle('error', isError);
}

function buildFlyerPrompt() {
  return [
    'あなたはスーパー・ドラッグストアなどのチラシ（広告チラシ）から買い物アイテムを抽出するアシスタントです。',
    '画像に写っている特売・商品名だけを抽出してください。',
    '商品でない広告文言・注意書き・クーポン条件・店の営業案内などは無視してください。',
    '似た商品行はまとめてください。最大40件まで。',
    '各要素:',
    '- name: 必須。商品名（短い日本語）',
    '- quantity: 数量・容量が読み取れる場合のみ短い日本語（例: "2パック", "500g"）。なければ空文字',
    '- store: チラシ上に店名・チェーン名が読み取れる場合のみ。なければ空文字。推測しない',
    '- price: 価格が読み取れる場合は短い文字列（例: "198円", "半額"）。なければ空文字。必須ではない',
    '出力は JSON 配列のみ。形式: [{"name":"牛乳","quantity":"1本","store":"イオン","price":"198円"}]',
    'アイテムが無い場合は [] 。説明文やコードフェンスは付けないでください。',
  ].join('\n');
}

/**
 * Resize/compress image Blob for Gemini inlineData.
 * @param {Blob} blob
 * @returns {Promise<{ mimeType: string, data: string, previewUrl: string }>}
 */
async function prepareImageForGemini(blob) {
  if (!blob || !blob.type || !blob.type.startsWith('image/')) {
    // Some cameras omit type; try decoding anyway
    if (blob && (!blob.type || blob.type === 'application/octet-stream')) {
      /* continue */
    } else {
      throw new Error('画像ファイルを選択してください。');
    }
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await loadImage(objectUrl);
    const maxEdge = 1600;
    let { width, height } = img;
    if (!width || !height) {
      throw new Error('画像を読み込めませんでした。');
    }
    const scale = Math.min(1, maxEdge / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('画像の処理に失敗しました。');
    ctx.drawImage(img, 0, 0, w, h);

    const srcType = (blob.type || '').toLowerCase();
    const preferPng = srcType.includes('png') && blob.size < 400_000 && scale === 1;
    const mimeType = preferPng ? 'image/png' : 'image/jpeg';
    const quality = preferPng ? undefined : 0.85;

    const outBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('画像の圧縮に失敗しました。'))),
        mimeType,
        quality,
      );
    });

    const data = await blobToBase64Data(outBlob);
    const previewUrl = URL.createObjectURL(outBlob);
    return { mimeType, data, previewUrl };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('画像を読み込めませんでした。'));
    img.src = src;
  });
}

function blobToBase64Data(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('画像の読み込みに失敗しました。'));
    reader.readAsDataURL(blob);
  });
}

function clearFlyerPreview() {
  if (flyerPreviewUrl) {
    URL.revokeObjectURL(flyerPreviewUrl);
    flyerPreviewUrl = null;
  }
  flyerImagePayload = null;
  els.flyerPreview.removeAttribute('src');
  els.flyerPreviewWrap.hidden = true;
}

function clearFlyerPagePicker() {
  if (!els.flyerPageList) return;
  // Revoke any thumb object URLs stored on buttons
  for (const btn of els.flyerPageList.querySelectorAll('.flyer-page-btn')) {
    const thumbUrl = btn.dataset.thumbObjectUrl;
    if (thumbUrl) {
      try {
        URL.revokeObjectURL(thumbUrl);
      } catch {
        /* ignore */
      }
    }
  }
  els.flyerPageList.innerHTML = '';
  thumbQueue.length = 0; // drop thumbnails not started yet
  if (els.flyerPagePicker) els.flyerPagePicker.hidden = true;
}

function clearMealPlan() {
  mealEpoch += 1;
  if (els.flyerMealList) els.flyerMealList.innerHTML = '';
  if (els.flyerMeals) els.flyerMeals.hidden = true;
}

function clearFlyerReview() {
  els.flyerCandidateList.innerHTML = '';
  els.flyerReview.hidden = true;
  els.flyerAddBtn.disabled = true;
  clearMealPlan();
}

function resetFlyerPanelState() {
  clearFlyerPreview();
  clearFlyerPagePicker();
  clearFlyerReview();
  setFlyerStatus('');
  els.flyerFileInput.value = '';
  els.flyerUrlInput.value = '';
}

/**
 * @param {string} apiKey
 * @param {string} model
 * @param {{ mimeType: string, data: string }} image
 * @param {boolean} [withThinking]
 */
async function callGeminiVision(apiKey, model, image, withThinking = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  /** @type {Record<string, unknown>} */
  const generationConfig = {
    responseMimeType: 'application/json',
  };
  if (withThinking) {
    generationConfig.thinkingConfig = { thinkingLevel: thinkingLevelFor(model, 'vision') };
  }

  const res = await geminiFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [
        {
          parts: [
            { inlineData: { mimeType: image.mimeType, data: image.data } },
            { text: buildFlyerPrompt() },
          ],
        },
      ],
      generationConfig,
    }),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    const mapped = mapGeminiError(res.status, bodyText);
    const err = new Error(mapped || `HTTP ${res.status}`);
    err.code = mapped === 'model_not_found' ? 'model_not_found' : 'http';
    err.status = res.status;
    err.body = bodyText;
    if (!withThinking) err._retriedNoThinking = true;
    throw err;
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    const err = new Error('レスポンスの解析に失敗しました。');
    err.code = 'parse';
    throw err;
  }

  const textOut =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('') || '';

  if (!textOut) {
    const block = data?.promptFeedback?.blockReason;
    const err = new Error(
      block
        ? `リクエストがブロックされました（${block}）。`
        : 'AIから有効な応答がありませんでした。',
    );
    err.code = 'empty';
    throw err;
  }

  return extractJsonArray(textOut);
}

async function callGeminiVisionWithFallback(apiKey, image) {
  let lastError = null;
  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    try {
      return await callGeminiVision(apiKey, model, image, true);
    } catch (err) {
      lastError = err;
      if (isThinkingConfigRejection(err)) {
        try {
          return await callGeminiVision(apiKey, model, image, false);
        } catch (err2) {
          lastError = err2;
          if (canFallbackGeminiModel(err2) && i < GEMINI_MODELS.length - 1) continue;
          throw err2;
        }
      }
      if (canFallbackGeminiModel(err) && i < GEMINI_MODELS.length - 1) continue;
      throw err;
    }
  }
  throw lastError || new Error('Gemini呼び出しに失敗しました。');
}

function normalizeFlyerCandidates(extracted) {
  const fallbackStore = normalizeStore(els.store.value);
  const out = [];
  const seen = new Set();
  for (const raw of extracted) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim();
    if (!name) continue;
    let qty = String(raw.quantity ?? raw.qty ?? '').trim();
    let store = normalizeStore(raw.store ?? raw.destination ?? '');
    const price = String(raw.price || '').trim();
    if (!store && fallbackStore) store = fallbackStore;
    const key = `${name.toLowerCase()}|${qty}|${store}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, qty, store, price });
    if (out.length >= 40) break;
  }
  return out;
}

function renderFlyerCandidates(candidates) {
  clearMealPlan();
  els.flyerCandidateList.innerHTML = '';
  if (!candidates.length) {
    els.flyerReview.hidden = true;
    els.flyerAddBtn.disabled = true;
    return;
  }
  els.flyerReview.hidden = false;

  for (const cand of candidates) {
    const li = document.createElement('li');
    li.className = 'flyer-candidate';
    li.dataset.price = cand.price || '';

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'flyer-candidate-check';
    check.checked = true;
    check.setAttribute('aria-label', `${cand.name}を追加`);

    const fields = document.createElement('div');
    fields.className = 'flyer-candidate-fields';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'flyer-cand-input flyer-cand-name';
    nameInput.value = cand.name;
    nameInput.maxLength = 80;
    nameInput.setAttribute('aria-label', '商品名');
    nameInput.placeholder = '商品名';

    const meta = document.createElement('div');
    meta.className = 'flyer-cand-meta';

    const qtyInput = document.createElement('input');
    qtyInput.type = 'text';
    qtyInput.className = 'flyer-cand-input flyer-cand-qty';
    qtyInput.value = cand.qty;
    qtyInput.maxLength = 40;
    qtyInput.placeholder = '数量';
    qtyInput.setAttribute('aria-label', '数量');

    const storeInput = document.createElement('input');
    storeInput.type = 'text';
    storeInput.className = 'flyer-cand-input flyer-cand-store';
    storeInput.value = cand.store;
    storeInput.maxLength = 40;
    storeInput.placeholder = '購入先';
    storeInput.setAttribute('list', 'store-suggestions');
    storeInput.setAttribute('aria-label', '購入先');

    meta.append(qtyInput, storeInput);
    fields.append(nameInput, meta);

    if (cand.price) {
      const priceEl = document.createElement('p');
      priceEl.className = 'flyer-cand-price';
      priceEl.textContent = `参考価格: ${cand.price}`;
      fields.appendChild(priceEl);
    }

    const onCandidateChanged = () => {
      // Inputs to the meal plan changed: drop shown/in-flight meals (epoch guard).
      clearMealPlan();
      updateFlyerAddButtonState();
    };
    check.addEventListener('change', onCandidateChanged);
    nameInput.addEventListener('input', onCandidateChanged);
    qtyInput.addEventListener('input', onCandidateChanged);
    storeInput.addEventListener('input', onCandidateChanged);

    li.append(check, fields);
    els.flyerCandidateList.appendChild(li);
  }

  updateFlyerAddButtonState();
}

function updateFlyerAddButtonState() {
  const rows = [...els.flyerCandidateList.querySelectorAll('.flyer-candidate')];
  const any = rows.some((row) => {
    const checked = row.querySelector('.flyer-candidate-check')?.checked;
    const name = row.querySelector('.flyer-cand-name')?.value.trim();
    return checked && name;
  });
  els.flyerAddBtn.disabled = !any || flyerBusy;
}

function setFlyerBusy(busy) {
  flyerBusy = busy;
  els.flyerUrlBtn.disabled = busy;
  els.flyerFileInput.disabled = busy;
  for (const btn of document.querySelectorAll('.flyer-preset-btn')) {
    btn.disabled = busy;
  }
  els.flyerClearBtn.disabled = busy;
  els.tabMemo.disabled = busy;
  els.tabFlyer.disabled = busy;
  if (busy) els.flyerAddBtn.disabled = true;
  else updateFlyerAddButtonState();
  if (els.flyerMealBtn) {
    els.flyerMealBtn.disabled = busy || mealBusy;
    els.flyerMealBtn.classList.toggle('busy', busy || mealBusy);
  }
  if (els.flyerPageList) {
    for (const btn of els.flyerPageList.querySelectorAll('.flyer-page-btn')) {
      btn.disabled = busy;
    }
  }
  if (!busy) updateFlyerAddButtonState();
}

async function analyzeFlyerImage(prepared) {
  clearFlyerPreview();
  clearFlyerReview();
  flyerImagePayload = { mimeType: prepared.mimeType, data: prepared.data };
  flyerPreviewUrl = prepared.previewUrl;
  els.flyerPreview.src = prepared.previewUrl;
  els.flyerPreviewWrap.hidden = false;

  const apiKey = getApiKey();
  if (!apiKey) {
    setFlyerStatus('画像は取得できました。APIキーが未設定です。設定を開いてください。', true);
    openSettings();
    setFlyerBusy(false);
    return;
  }

  setFlyerBusy(true);
  setFlyerStatus('チラシを解析しています…');

  try {
    const extracted = await callGeminiVisionWithFallback(apiKey, flyerImagePayload);
    const candidates = normalizeFlyerCandidates(extracted);
    if (!candidates.length) {
      setFlyerStatus('商品が見つかりませんでした。別の画像を試してください。', true);
      return;
    }
    renderFlyerCandidates(candidates);
    setFlyerStatus(`${candidates.length} 件見つかりました。追加するものを選んでください`);
  } catch (err) {
    setFlyerStatus(friendlyAiError(err), true);
  } finally {
    setFlyerBusy(false);
  }
}

async function handleFlyerFile(file) {
  if (!file) return;
  if (file.type && !file.type.startsWith('image/')) {
    setFlyerStatus('画像ファイルを選択してください。', true);
    return;
  }
  setFlyerBusy(true);
  setFlyerStatus('画像を準備しています…');
  clearFlyerPagePicker();
  clearFlyerReview();
  try {
    const prepared = await prepareImageForGemini(file);
    await analyzeFlyerImage(prepared);
  } catch (err) {
    setFlyerStatus(err?.message || '画像の処理に失敗しました。', true);
    setFlyerBusy(false);
  }
}

/**
 * Build Worker endpoint for image fetch (?url=) or viewer resolve (?resolve=).
 * @param {'url' | 'resolve'} mode
 * @param {string} target
 * @returns {string}
 */
function buildFlyerProxyEndpoint(mode, target) {
  const proxyBase = getFlyerProxyUrl();
  if (!proxyBase) {
    throw new Error(
      'ビューアURLの解析にはプロキシ設定が必要です。設定でチラシ画像プロキシURLを保存してください。',
    );
  }
  let u;
  try {
    u = new URL(proxyBase);
  } catch {
    throw new Error('設定のプロキシURLが不正です。設定を確認してください。');
  }
  const path = u.pathname.replace(/\/$/, '') || '';
  const param = mode === 'resolve' ? 'resolve' : 'url';
  return `${u.origin}${path}/?${param}=${encodeURIComponent(target)}`;
}

const PROXY_AUTH_ERROR_MESSAGE =
  'チラシ画像プロキシの認証に失敗しました。⚙️設定の「プロキシ用シークレット」に、Worker に設定した PROXY_SECRET と同じ値を入力して保存してください。';

function proxyRequestHeaders() {
  /** @type {Record<string, string>} */
  const headers = {};
  const secret = getFlyerProxySecret();
  if (secret) headers['X-Proxy-Secret'] = secret;
  return headers;
}

/**
 * @param {URL} parsed
 */
function isDirectImageUrl(parsed) {
  return /\.(jpe?g|png|gif|webp|bmp|avif|heic)(\?|#|$)/i.test(parsed.pathname);
}

/**
 * Aeon chirashi viewer: host + /viewer/ + s_id + f_id
 * @param {URL} parsed
 */
function isAeonViewerUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (host !== 'chirashi.otoku.aeonsquare.net') return false;
  if (!parsed.pathname.includes('/viewer/')) return false;
  const sId = parsed.searchParams.get('s_id');
  const fId = parsed.searchParams.get('f_id');
  return Boolean(sId && fId);
}

/**
 * Uoroku store flyer page (embeds Kurashiru widget)
 * @param {URL} parsed
 */
function isUorokuFlyerPageUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith('uoroku.co.jp')) return false;
  return parsed.pathname.includes('/shop/flyer/');
}

/**
 * Aeon STORE page (www.aeon.com/store/...). Worker reads data-flyer-id.
 * @param {URL} parsed
 */
function isAeonStorePageUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (host !== 'www.aeon.com' && host !== 'aeon.com') return false;
  return /^\/store\/[^/].+/i.test(parsed.pathname) && !parsed.pathname.includes('..');
}

/**
 * Harashin shop page with embedded flyer images.
 * @param {URL} parsed
 */
function isHarashinShopUrl(parsed) {
  const host = parsed.hostname.toLowerCase();
  if (host !== 'www.harashinnarus.jp' && host !== 'harashinnarus.jp') return false;
  return /^\/shops\/[a-z0-9_-]+\/?$/i.test(parsed.pathname);
}

/**
 * Kurashiru chirashi widget or store page
 * @param {URL} parsed
 */
function isKurashiruWidgetOrStoreUrl(parsed) {
  if (parsed.hostname.toLowerCase() !== 'chirashi.kurashiru.com') return false;
  const path = parsed.pathname || '';
  if (/^\/widgets\/[^/]+\/leaflets\/?$/i.test(path)) return true;
  if (/^\/stores\/[^/]+/i.test(path)) return true;
  return false;
}

/**
 * Viewer / store URLs the Worker can resolve to an image list
 * @param {URL} parsed
 */
function isResolvableFlyerViewerUrl(parsed) {
  return (
    isAeonViewerUrl(parsed) ||
    isAeonStorePageUrl(parsed) ||
    isUorokuFlyerPageUrl(parsed) ||
    isKurashiruWidgetOrStoreUrl(parsed) ||
    isHarashinShopUrl(parsed)
  );
}

/**
 * Fetch an image blob either via configured Cloudflare Worker proxy
 * or direct browser fetch (CORS-limited).
 * @param {string} imageUrl
 * @returns {Promise<Blob>}
 */
/** Thumbnail and page analysis fetch the same image; share one in-flight/finished fetch. */
const flyerBlobCache = new Map();
function fetchFlyerImageBlob(imageUrl) {
  const key = `${getFlyerProxyUrl()}|${imageUrl}`;
  let p = flyerBlobCache.get(key);
  if (!p) {
    p = fetchFlyerImageBlobUncached(imageUrl);
    flyerBlobCache.set(key, p);
    p.catch(() => flyerBlobCache.delete(key));
    if (flyerBlobCache.size > 40) flyerBlobCache.delete(flyerBlobCache.keys().next().value);
  }
  return p;
}

async function fetchFlyerImageBlobUncached(imageUrl) {
  const proxyBase = getFlyerProxyUrl();
  if (proxyBase) {
    let proxyEndpoint;
    try {
      proxyEndpoint = buildFlyerProxyEndpoint('url', imageUrl);
    } catch (err) {
      throw new Error(err?.message || '設定のプロキシURLが不正です。設定を確認してください。');
    }

    const headers = proxyRequestHeaders();

    let res;
    try {
      res = await fetch(proxyEndpoint, { method: 'GET', mode: 'cors', headers });
    } catch {
      throw new Error(
        'プロキシ経由で画像を取得できませんでした。プロキシURL・ネットワークを確認するか、写真から追加してください。',
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok) {
      let detail = '';
      if (contentType.includes('application/json')) {
        try {
          const j = await res.json();
          detail = j.message || j.error || '';
        } catch {
          /* ignore */
        }
      }
      if (res.status === 401) {
        throw new Error(
          PROXY_AUTH_ERROR_MESSAGE,
        );
      }
      throw new Error(
        detail ||
          `プロキシが画像を取得できませんでした（HTTP ${res.status}）。写真から追加してください。`,
      );
    }

    if (
      contentType &&
      !contentType.startsWith('image/') &&
      !contentType.includes('octet-stream')
    ) {
      throw new Error(
        'プロキシの応答が画像ではありません。画像の直リンクを指定してください。',
      );
    }
    const blob = await res.blob();
    if (
      blob.type &&
      !blob.type.startsWith('image/') &&
      blob.type !== 'application/octet-stream'
    ) {
      throw new Error(
        'プロキシの応答が画像ではありません。画像の直リンクを指定してください。',
      );
    }
    return blob;
  }

  // Direct fetch (often blocked by CORS)
  let res;
  try {
    res = await fetch(imageUrl, { mode: 'cors' });
  } catch {
    throw new Error(FLYER_CORS_ERROR);
  }
  if (!res.ok) {
    throw new Error(FLYER_CORS_ERROR);
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (
    contentType &&
    !contentType.startsWith('image/') &&
    !contentType.includes('octet-stream')
  ) {
    throw new Error(
      'このURLは画像ではないようです。画像の直リンクを指定するか、写真から追加してください。',
    );
  }
  const blob = await res.blob();
  if (
    blob.type &&
    !blob.type.startsWith('image/') &&
    blob.type !== 'application/octet-stream'
  ) {
    throw new Error(
      'このURLは画像ではないようです。画像の直リンクを指定するか、写真から追加してください。',
    );
  }
  return blob;
}

/**
 * Ask Worker to resolve a flyer viewer URL into image list.
 * @param {string} viewerUrl
 * @returns {Promise<{ source: string, title?: string, images: { url: string, thumbUrl?: string, label?: string }[] }>}
 */
async function resolveFlyerViewerViaProxy(viewerUrl) {
  const endpoint = buildFlyerProxyEndpoint('resolve', viewerUrl);
  const headers = proxyRequestHeaders();

  let res;
  try {
    res = await fetch(endpoint, { method: 'GET', mode: 'cors', headers });
  } catch {
    throw new Error(
      'ビューアの解析に失敗しました。プロキシURL・ネットワークを確認するか、写真から追加してください。',
    );
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let body = null;
  if (contentType.includes('application/json')) {
    try {
      body = await res.json();
    } catch {
      body = null;
    }
  }

  if (!res.ok) {
    if (res.status === 401) {
      throw new Error(
        PROXY_AUTH_ERROR_MESSAGE,
      );
    }
    const detail =
      (body && (body.message || body.error)) ||
      `ビューアの解析に失敗しました（HTTP ${res.status}）。写真から追加してください。`;
    throw new Error(String(detail));
  }

  if (!body || !Array.isArray(body.images) || !body.images.length) {
    throw new Error(
      'チラシ画像が見つかりませんでした。URLを確認するか、写真から追加してください。',
    );
  }
  return body;
}

/**
 * @param {string} imageUrl
 */
async function analyzeFlyerImageFromUrl(imageUrl) {
  // Keep the page list so another page can be analyzed without resolving the store again.
  markSelectedFlyerPage(imageUrl);
  const viaProxy = Boolean(getFlyerProxyUrl());
  setFlyerBusy(true);
  setFlyerStatus(
    viaProxy ? 'プロキシ経由で画像を取得しています…' : 'URLから画像を取得しています…',
  );
  clearFlyerReview();
  try {
    const blob = await fetchFlyerImageBlob(imageUrl);
    const prepared = await prepareImageForGemini(blob);
    await analyzeFlyerImage(prepared);
  } catch (err) {
    const msg =
      err?.message === FLYER_CORS_ERROR
        ? FLYER_CORS_ERROR
        : err?.message || FLYER_CORS_ERROR;
    setFlyerStatus(msg, true);
    setFlyerBusy(false);
  }
}

/**
 * @param {{ url: string, thumbUrl?: string, label?: string }[]} images
 * @param {string} [title]
 */
function renderFlyerPagePicker(images, title) {
  clearFlyerPagePicker();
  if (!els.flyerPagePicker || !els.flyerPageList) return;

  const titleEl = els.flyerPagePicker.querySelector('.flyer-page-picker-title');
  if (titleEl) {
    titleEl.textContent = title
      ? `「${title}」のページを選んでください`
      : 'ページを選んでください';
  }

  els.flyerPagePicker.hidden = false;

  images.forEach((img, index) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'flyer-page-btn';
    btn.setAttribute('role', 'listitem');
    const label = img.label || `${index + 1}枚目`;
    btn.setAttribute('aria-label', label);

    const labelEl = document.createElement('span');
    labelEl.className = 'flyer-page-label';
    labelEl.textContent = label;
    btn.appendChild(labelEl);

    btn.dataset.imageUrl = img.url;
    btn.addEventListener('click', () => {
      if (flyerBusy) return;
      analyzeFlyerImageFromUrl(img.url);
    });

    els.flyerPageList.appendChild(btn);

    // Optional thumb via proxy (supports secret header). Only when the source has a real
    // thumbnail: some stores (原信) give the full-size image (~1.7MB) as thumbUrl.
    const thumbSrc = img.thumbUrl && img.thumbUrl !== img.url ? img.thumbUrl : '';
    if (thumbSrc && getFlyerProxyUrl()) {
      queueThumbFetch(() => (btn.isConnected ? fetchFlyerImageBlob(thumbSrc) : Promise.reject()))
        .then((blob) => {
          if (!btn.isConnected) return;
          const objectUrl = URL.createObjectURL(blob);
          btn.dataset.thumbObjectUrl = objectUrl;
          const thumb = document.createElement('img');
          thumb.className = 'flyer-page-thumb';
          thumb.alt = '';
          thumb.src = objectUrl;
          btn.insertBefore(thumb, labelEl);
        })
        .catch(() => {
          /* thumbs are optional */
        });
    }
  });
}

/** Thumbnails load at most 4 at a time so a tapped page's full image is not starved. */
const THUMB_CONCURRENCY = 4;
let thumbActive = 0;
/** @type {{ task: () => Promise<Blob>, resolve: (b: Blob) => void, reject: (e: unknown) => void }[]} */
const thumbQueue = [];

function queueThumbFetch(task) {
  return new Promise((resolve, reject) => {
    thumbQueue.push({ task, resolve, reject });
    pumpThumbQueue();
  });
}

function pumpThumbQueue() {
  while (thumbActive < THUMB_CONCURRENCY && thumbQueue.length) {
    const { task, resolve, reject } = thumbQueue.shift();
    thumbActive += 1;
    task()
      .then(resolve, reject)
      .finally(() => {
        thumbActive -= 1;
        pumpThumbQueue();
      });
  }
}

/** Highlight the page being analyzed in the page list. */
function markSelectedFlyerPage(imageUrl) {
  if (!els.flyerPageList) return;
  for (const btn of els.flyerPageList.querySelectorAll('.flyer-page-btn')) {
    const selected = btn.dataset.imageUrl === imageUrl;
    btn.classList.toggle('selected', selected);
    btn.setAttribute('aria-current', selected ? 'true' : 'false');
  }
}

/**
 * Resolve a supported flyer viewer/store URL via Worker, then show page picker.
 * @param {string} viewerHref
 */
async function handleFlyerViewerUrl(viewerHref) {
  if (!getFlyerProxyUrl()) {
    setFlyerStatus(
      'ビューアURLの解析にはプロキシ設定が必要です。設定でチラシ画像プロキシURLを保存するか、写真から追加してください。',
      true,
    );
    openSettings();
    return;
  }

  setFlyerBusy(true);
  clearFlyerPagePicker();
  clearFlyerReview();
  clearFlyerPreview();
  setFlyerStatus('ビューアからチラシ画像を探しています…');

  try {
    const resolved = await resolveFlyerViewerViaProxy(viewerHref);
    const images = resolved.images.filter((x) => x && x.url);
    if (!images.length) {
      setFlyerStatus(
        'チラシ画像が見つかりませんでした。URLを確認するか、写真から追加してください。',
        true,
      );
      setFlyerBusy(false);
      return;
    }

    setFlyerStatus(`${images.length}枚見つかりました`);

    if (images.length === 1) {
      await analyzeFlyerImageFromUrl(images[0].url);
      return;
    }

    setFlyerBusy(false);
    renderFlyerPagePicker(images, resolved.title || '');
  } catch (err) {
    setFlyerStatus(
      err?.message ||
        'ビューアの解析に失敗しました。写真から追加してください。',
      true,
    );
    setFlyerBusy(false);
  }
}

async function handleFlyerUrl() {
  const raw = els.flyerUrlInput.value.trim();
  if (!raw) {
    setFlyerStatus('画像またはビューアのURLを入力してください。', true);
    return;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    setFlyerStatus('URLの形式が正しくありません。', true);
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    setFlyerStatus('http または https のURLを指定してください。', true);
    return;
  }

  // Viewer / store URL takes priority over treating it as a (non-image) page
  if (isResolvableFlyerViewerUrl(parsed)) {
    await handleFlyerViewerUrl(parsed.href);
    return;
  }

  // Direct image URL (extension) or unknown URL → existing image fetch flow
  const viaProxy = Boolean(getFlyerProxyUrl());
  if (!isDirectImageUrl(parsed) && !viaProxy) {
    setFlyerStatus(
      '画像の直リンク、またはイオン／ウオロク／クラシル／原信のチラシURLを指定してください。プロキシ未設定の場合は写真から追加もできます。',
      true,
    );
    return;
  }

  await analyzeFlyerImageFromUrl(parsed.href);
}


function buildMealPrompt(candidates) {
  const lines = candidates.map((c) => {
    const parts = [`name: ${c.name}`];
    if (c.qty) parts.push(`qty: ${c.qty}`);
    if (c.store) parts.push(`store: ${c.store}`);
    if (c.price) parts.push(`price: ${c.price}`);
    return `- ${parts.join(', ')}`;
  });
  return [
    'あなたは家庭の夕食献立を提案するアシスタントです。',
    '次の特売候補だけを手がかりに、夜の食事（夕食）を提案してください。',
    '夕食はちょうど3日分、各2人分です。',
    '特売品は主材料でなくてもかまいません。副菜、汁物、添え、調味としての使い方でもよいです。',
    '各日は、与えられた特売品を少なくとも1つ使ってください。特売品を1つも使わない日は作らないでください。',
    '価格や合計金額を捏造しないでください。価格に触れる場合は、入力の price 文字列をそのまま写すだけにしてください。',
    '足りない主食・調味料・買い足しは extras に入れてください。チラシにあるかのように装わないでください。',
    'uses.name は入力の name をそのままコピーしてください。別の商品名に言い換えないでください。',
    'uses.store は、その特売の store が入力にあるときだけ、その文字列をコピーしてください。無ければ空文字。',
    'extras.store は店が分かるときだけ入れ、不明なら空文字にしてください。',
    'steps は各日ちょうど3つにしてください。',
    '簡潔に: title は20文字以内、why は15文字以内、各 step は30文字以内。',
    '出力は JSON のみ。マークダウンのコードフェンスは付けないでください。',
    '形式: {"days":[{"title":"料理名","uses":[{"name":"特売品名","store":"店"}],"extras":[{"name":"買い足し","store":"店または空","why":"短い理由"}],"steps":["手順","手順","手順"]}]}',
    '',
    '【特売候補】',
    lines.join('\n'),
  ].join('\n');
}

function extractJsonObject(text) {
  const cleaned = String(text || '')
    .replace(/```(?:json)?\s*/gi, '')
    .replace(/```/g, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    /* fall through */
  }
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      /* fall through to the friendly 'parse' error */
    }
  }
  throw new Error('parse');
}

/**
 * Text generateContent. No image parts.
 * HTTP >= 500 is a hard failure (caller must not fall through to another model).
 * @param {string} apiKey
 * @param {string} model
 * @param {string} promptText
 * @param {boolean} withThinking
 */
async function callGeminiGenerate(apiKey, model, promptText, withThinking) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model,
  )}:generateContent`;

  /** @type {Record<string, unknown>} */
  const generationConfig = {
    responseMimeType: 'application/json',
  };
  if (withThinking) {
    // Meal plan: minimal thinking for latency; rejection → retried without thinkingConfig.
    generationConfig.thinkingConfig = { thinkingLevel: thinkingLevelFor(model, 'text') };
  }

  const res = await geminiFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig,
    }),
  });

  const bodyText = await res.text();
  if (!res.ok) {
    const mapped = mapGeminiError(res.status, bodyText);
    const err = new Error(mapped || `HTTP ${res.status}`);
    err.code = mapped === 'model_not_found' ? 'model_not_found' : 'http';
    err.status = res.status;
    err.body = bodyText;
    if (!withThinking) err._retriedNoThinking = true;
    throw err;
  }

  let data;
  try {
    data = JSON.parse(bodyText);
  } catch {
    const err = new Error('レスポンスの解析に失敗しました。');
    err.code = 'parse';
    throw err;
  }

  const textOut =
    data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('') || '';

  if (!textOut) {
    const block = data?.promptFeedback?.blockReason;
    const err = new Error(
      block
        ? `リクエストがブロックされました（${block}）。`
        : 'AIから有効な応答がありませんでした。',
    );
    err.code = 'empty';
    throw err;
  }

  return textOut;
}

/** Model-not-found / 404 / unsupported only. Never when HTTP >= 500. */
function canFallbackGeminiModel(err) {
  if (typeof err?.status === 'number' && err.status >= 500) return false;
  return (
    err?.code === 'model_not_found' ||
    err?.status === 404 ||
    (typeof err?.body === 'string' &&
      /not found|NOT_FOUND|unsupported/i.test(err.body))
  );
}

function isThinkingConfigRejection(err) {
  if (typeof err?.status === 'number' && err.status >= 500) return false;
  return (
    typeof err?.body === 'string' &&
    /thinking/i.test(err.body) &&
    !err._retriedNoThinking
  );
}

async function callGeminiJsonWithFallback(apiKey, promptText) {
  let lastError = null;
  for (let i = 0; i < GEMINI_MODELS.length; i++) {
    const model = GEMINI_MODELS[i];
    try {
      const textOut = await callGeminiGenerate(apiKey, model, promptText, true);
      return extractJsonObject(textOut);
    } catch (err) {
      lastError = err;
      if (isThinkingConfigRejection(err)) {
        try {
          const textOut = await callGeminiGenerate(apiKey, model, promptText, false);
          return extractJsonObject(textOut);
        } catch (err2) {
          lastError = err2;
          if (canFallbackGeminiModel(err2) && i < GEMINI_MODELS.length - 1) {
            continue;
          }
          throw err2;
        }
      }
      if (canFallbackGeminiModel(err) && i < GEMINI_MODELS.length - 1) {
        continue;
      }
      throw err;
    }
  }
  throw lastError || new Error('Gemini呼び出しに失敗しました。');
}

/**
 * @param {string} name
 * @param {string} store
 * @param {{ name: string, qty: string, store: string, price: string }[]} candidates
 */
function findSaleCandidate(name, store, candidates) {
  const n = String(name || '').trim();
  if (!n) return null;
  const s = normalizeStore(store);
  if (s) {
    const exact = candidates.find(
      (c) => c.name === n && normalizeStore(c.store) === s,
    );
    if (exact) return exact;
  }
  const sameName = candidates.filter((c) => c.name === n);
  if (sameName.length === 1) return sameName[0];
  if (sameName.length > 1 && !s) return sameName[0];
  return null;
}

/**
 * Keep only days that use at least one provided sale name (copied, not paraphrased).
 * @param {unknown} parsed
 * @param {{ name: string, qty: string, store: string, price: string }[]} candidates
 */
function normalizeMealDays(parsed, candidates) {
  const rawDays = parsed && Array.isArray(parsed.days) ? parsed.days : [];
  const saleNames = new Set(candidates.map((c) => c.name));
  const days = [];
  for (const raw of rawDays) {
    if (!raw || typeof raw !== 'object') continue;
    const title = String(raw.title || '').trim();
    if (!title) continue;

    const uses = [];
    const seenUse = new Set();
    const useList = Array.isArray(raw.uses) ? raw.uses : [];
    for (const u of useList) {
      const src = findSaleCandidate(u?.name, u?.store, candidates);
      if (!src) continue;
      const key = `${src.name}|${src.qty}|${src.store}`;
      if (seenUse.has(key)) continue;
      seenUse.add(key);
      uses.push({ name: src.name, store: normalizeStore(src.store) });
    }
    if (!uses.length) continue;

    const extras = [];
    const seenExtra = new Set();
    const extraList = Array.isArray(raw.extras) ? raw.extras : [];
    for (const e of extraList) {
      const name = String(e?.name || '').trim();
      if (!name || saleNames.has(name)) continue;
      const key = name.toLowerCase();
      if (seenExtra.has(key)) continue;
      seenExtra.add(key);
      extras.push({
        name,
        store: normalizeStore(e?.store),
        why: String(e?.why || '').trim(),
      });
    }

    const steps = (Array.isArray(raw.steps) ? raw.steps : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .slice(0, 3);

    days.push({ title, uses, extras, steps });
    if (days.length >= 3) break;
  }
  return days;
}

/** If every use that day has the same non-empty store, return it. */
function sharedUseStore(uses) {
  if (!uses.length) return '';
  const stores = uses.map((u) => normalizeStore(u.store));
  if (stores.every((s) => s && s === stores[0])) return stores[0];
  return '';
}

function resolveExtraStore(extra, day) {
  const given = normalizeStore(extra.store);
  if (given) return given;
  return sharedUseStore(day.uses);
}

function friendlyMealError(err) {
  const base = friendlyAiErrorBase(err);
  const msg =
    base === 'AI整理に失敗しました。' ||
    base === 'AI整理に失敗しました。しばらくしてから再試行してください。'
      ? '献立の作成に失敗しました。しばらくしてから再試行してください。'
      : base;
  return `${msg}${geminiErrorDetail(err)}`;
}

function renderMealPlan(days) {
  els.flyerMealList.innerHTML = '';
  els.flyerMeals.hidden = false;

  days.forEach((day, index) => {
    const card = document.createElement('article');
    card.className = 'meal-day';

    const title = document.createElement('h3');
    title.className = 'meal-day-title';
    title.textContent = `${index + 1}日目　${day.title}`;

    const usesLabel = document.createElement('p');
    usesLabel.className = 'meal-label';
    usesLabel.textContent = '使う特売';
    const usesList = document.createElement('ul');
    usesList.className = 'meal-uses';
    for (const u of day.uses) {
      const li = document.createElement('li');
      li.textContent = u.store ? `${u.name}（${u.store}）` : u.name;
      usesList.appendChild(li);
    }

    const extrasLabel = document.createElement('p');
    extrasLabel.className = 'meal-label';
    extrasLabel.textContent = '買い足し';
    const extrasList = document.createElement('ul');
    extrasList.className = 'meal-extras';
    if (!day.extras.length) {
      const li = document.createElement('li');
      li.className = 'meal-none';
      li.textContent = 'なし';
      extrasList.appendChild(li);
    } else {
      for (const extra of day.extras) {
        const li = document.createElement('li');
        const store = resolveExtraStore(extra, day);
        let text = extra.name;
        if (store) text += `（${store}）`;
        if (extra.why) text += ` — ${extra.why}`;
        li.textContent = text;
        extrasList.appendChild(li);
      }
    }

    const stepsLabel = document.createElement('p');
    stepsLabel.className = 'meal-label';
    stepsLabel.textContent = '手順';
    const stepsList = document.createElement('ol');
    stepsList.className = 'meal-steps';
    for (const step of day.steps) {
      const li = document.createElement('li');
      li.textContent = step;
      stepsList.appendChild(li);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'meal-add-btn';
    if (!day.extras.length) {
      addBtn.disabled = true;
      addBtn.textContent = '買い足しはありません';
    } else {
      addBtn.textContent = 'この日の買い足しをメモに追加';
      addBtn.addEventListener('click', () => addDayExtras(day, addBtn));
    }

    card.append(
      title,
      usesLabel,
      usesList,
      extrasLabel,
      extrasList,
      stepsLabel,
      stepsList,
      addBtn,
    );
    els.flyerMealList.appendChild(card);
  });
}

function addDayExtras(day, btn) {
  if (btn.disabled) return;
  const already = new Set(
    (btn.dataset.addedNames || '').split('\n').filter(Boolean),
  );
  const pending = day.extras.filter((extra) => {
    const name = String(extra.name || '').trim();
    return name && !already.has(name);
  });
  if (!pending.length) {
    btn.disabled = true;
    btn.textContent = '追加済み';
    return;
  }
  btn.disabled = true;
  const added = [];
  let skipped = 0;
  for (const extra of pending) {
    const name = extra.name.trim();
    const store = normalizeStore(resolveExtraStore(extra, day));
    already.add(name);
    const key = name.toLowerCase();
    const exists = items.some(
      (i) =>
        !i.done &&
        i.name.toLowerCase() === key &&
        (i.store || '') === store,
    );
    if (exists) {
      skipped += 1;
      continue;
    }
    items.unshift({ id: uid(), name, qty: '', store, done: false });
    added.push(name);
  }
  if (added.length) {
    saveItems();
    render();
  }
  btn.dataset.addedNames = [...already].join('\n');
  btn.textContent = added.length ? '追加しました' : '追加済み';
  const skipText = skipped ? `（${skipped} 件はメモにあるためスキップ）` : '';
  setFlyerStatus(`買い足し ${added.length} 件をメモに追加しました${skipText}`);
}

function syncMealButtonBusy() {
  if (!els.flyerMealBtn) return;
  els.flyerMealBtn.disabled = flyerBusy || mealBusy;
  els.flyerMealBtn.classList.toggle('busy', flyerBusy || mealBusy);
}

async function proposeMealsFromFlyer() {
  if (mealBusy || flyerBusy) return;

  const selected = collectCheckedFlyerCandidates();
  if (!selected.length) {
    setFlyerStatus('献立に使う特売を選択してください。', true);
    return;
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    setFlyerStatus('APIキーが未設定です。設定を開いてください。', true);
    openSettings();
    return;
  }

  const epoch = mealEpoch;
  mealBusy = true;
  syncMealButtonBusy();
  setFlyerStatus('献立を考えています…');

  try {
    const parsed = await callGeminiJsonWithFallback(apiKey, buildMealPrompt(selected));
    if (epoch !== mealEpoch) return;
    const days = normalizeMealDays(parsed, selected);
    if (!days.length) {
      clearMealPlan();
      // clearMealPlan bumps epoch; keep the message after that
      setFlyerStatus('特売を使った献立を作れませんでした。もう一度試してください。', true);
      return;
    }
    renderMealPlan(days);
    if (days.length < 3) {
      setFlyerStatus(
        `${days.length}日分だけ作れました。特売の組み合わせを変えて再試行できます。`,
      );
    } else {
      setFlyerStatus('3日分の献立です。買い足しだけメモに追加できます。');
    }
  } catch (err) {
    if (epoch !== mealEpoch) return;
    setFlyerStatus(friendlyMealError(err), true);
  } finally {
    mealBusy = false;
    syncMealButtonBusy();
  }
}

function collectCheckedFlyerCandidates() {
  const rows = [...els.flyerCandidateList.querySelectorAll('.flyer-candidate')];
  const result = [];
  for (const row of rows) {
    const checked = row.querySelector('.flyer-candidate-check')?.checked;
    if (!checked) continue;
    const name = row.querySelector('.flyer-cand-name')?.value.trim() || '';
    if (!name) continue;
    const qty = row.querySelector('.flyer-cand-qty')?.value.trim() || '';
    const store = normalizeStore(row.querySelector('.flyer-cand-store')?.value || '');
    const price = String(row.dataset.price || '').trim();
    result.push({ name, qty, store, price });
  }
  return result;
}

function collectCheckedFlyerItems() {
  const rows = [...els.flyerCandidateList.querySelectorAll('.flyer-candidate')];
  const result = [];
  for (const row of rows) {
    const checked = row.querySelector('.flyer-candidate-check')?.checked;
    if (!checked) continue;
    const name = row.querySelector('.flyer-cand-name')?.value.trim() || '';
    if (!name) continue;
    const qty = row.querySelector('.flyer-cand-qty')?.value.trim() || '';
    const store = row.querySelector('.flyer-cand-store')?.value || '';
    result.push({ name, quantity: qty, store });
  }
  return result;
}

function addSelectedFlyerItems() {
  const selected = collectCheckedFlyerItems();
  if (!selected.length) {
    setFlyerStatus('追加するアイテムを選択してください。', true);
    return;
  }
  const count = addItemsFromAi(selected);
  resetFlyerPanelState();
  setActiveTab('memo');
  if (count === 0) {
    setStatus('すでに同じ内容がリストにあるため追加されませんでした', true);
  } else {
    setStatus(`チラシから ${count} 件をリストに追加しました`);
  }
}

function onTabClick(tab) {
  if (flyerBusy && tab !== activeTab) {
    setFlyerStatus('解析中です。完了するまでお待ちください。', true);
    return;
  }
  if (tab === 'flyer') {
    const apiKey = getApiKey();
    if (!apiKey) {
      setStatus('APIキーが未設定です。設定を開いてください。', true);
      openSettings();
      // Still allow switching so user can see the tab after saving key
    }
  }
  setActiveTab(tab);
}

els.tabMemo.addEventListener('click', () => onTabClick('memo'));
els.tabFlyer.addEventListener('click', () => onTabClick('flyer'));

els.tabMemo.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    onTabClick('flyer');
    els.tabFlyer.focus();
  }
});
els.tabFlyer.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    onTabClick('memo');
    els.tabMemo.focus();
  }
});

els.flyerFileInput.addEventListener('change', () => {
  const file = els.flyerFileInput.files?.[0];
  // Clear so the same file can be re-selected later
  els.flyerFileInput.value = '';
  if (file) {
    if (!getApiKey()) {
      setFlyerStatus('APIキーが未設定です。設定を開いてください。', true);
      openSettings();
      return;
    }
    handleFlyerFile(file);
  }
});

els.flyerUrlBtn.addEventListener('click', () => {
  if (!getApiKey()) {
    setFlyerStatus('APIキーが未設定です。設定を開いてください。', true);
    openSettings();
    return;
  }
  handleFlyerUrl();
});

for (const btn of document.querySelectorAll('.flyer-preset-btn')) {
  btn.addEventListener('click', () => {
    if (flyerBusy) return;
    const preset = FLYER_PRESETS.find((p) => p.id === btn.dataset.flyerPreset);
    if (!preset) return;
    if (!getApiKey()) {
      setFlyerStatus('APIキーが未設定です。設定を開いてください。', true);
      openSettings();
      return;
    }
    els.flyerUrlInput.value = preset.url;
    handleFlyerUrl();
  });
}

els.flyerUrlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!getApiKey()) {
      setFlyerStatus('APIキーが未設定です。設定を開いてください。', true);
      openSettings();
      return;
    }
    handleFlyerUrl();
  }
});

els.flyerSelectAll.addEventListener('click', () => {
  for (const cb of els.flyerCandidateList.querySelectorAll('.flyer-candidate-check')) {
    cb.checked = true;
  }
  updateFlyerAddButtonState();
});

els.flyerDeselectAll.addEventListener('click', () => {
  for (const cb of els.flyerCandidateList.querySelectorAll('.flyer-candidate-check')) {
    cb.checked = false;
  }
  updateFlyerAddButtonState();
});

els.flyerAddBtn.addEventListener('click', () => {
  addSelectedFlyerItems();
});

els.flyerMealBtn.addEventListener('click', () => {
  proposeMealsFromFlyer();
});

els.flyerClearBtn.addEventListener('click', () => {
  if (flyerBusy) return;
  resetFlyerPanelState();
  setFlyerStatus('クリアしました');
});

/* ---------- Voice ---------- */

function initVoice() {
  const SpeechRecognition =
    window.SpeechRecognition || window.webkitSpeechRecognition;

  if (!SpeechRecognition) {
    els.mic.hidden = true;
    els.voiceNote.hidden = false;
    els.voiceNote.textContent =
      '音声入力はこのブラウザでは使えません（Chrome / Safari 推奨）';
    return;
  }

  els.mic.hidden = false;
  recognition = new SpeechRecognition();
  recognition.lang = 'ja-JP';
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    listening = true;
    els.mic.classList.add('listening');
    els.mic.setAttribute('aria-pressed', 'true');
    setStatus('聞いています… 話してください');
    updateComposer();
  };

  recognition.onresult = (event) => {
    // Whole utterance so far (interim results replace each other), appended to
    // whatever was already typed before the mic was started.
    let transcript = '';
    for (let i = 0; i < event.results.length; i++) {
      transcript += event.results[i][0].transcript;
    }
    transcript = transcript.trim();
    const sep = voiceBaseText && !/[、,，\n]$/.test(voiceBaseText) ? '、' : '';
    els.input.value = transcript ? `${voiceBaseText}${sep}${transcript}` : voiceBaseText;
    updateComposer();
    if (event.results[event.results.length - 1].isFinal) {
      setStatus(
        '認識しました。「追加」または「AIで整理」を押してください',
      );
    }
  };

  recognition.onerror = (event) => {
    listening = false;
    els.mic.classList.remove('listening');
    els.mic.setAttribute('aria-pressed', 'false');
    const err = event.error;
    if (err === 'not-allowed' || err === 'service-not-allowed') {
      setStatus(
        'マイクの使用が許可されていません。ブラウザの設定で許可してください。',
        true,
      );
    } else if (err === 'no-speech') {
      setStatus('音声が聞こえませんでした。もう一度試してください。', true);
    } else if (err === 'aborted') {
      setStatus('');
    } else {
      setStatus(`音声認識エラー（${err}）`, true);
    }
  };

  recognition.onend = () => {
    listening = false;
    els.mic.classList.remove('listening');
    els.mic.setAttribute('aria-pressed', 'false');
    setTimeout(updateComposer, 0);
    if (els.voiceStatus.textContent === '聞いています… 話してください') {
      setStatus('');
    }
  };

  els.mic.addEventListener('click', () => {
    if (!recognition) return;
    if (listening) {
      try {
        recognition.stop();
      } catch {
        /* ignore */
      }
      return;
    }
    setStatus('');
    voiceBaseText = els.input.value.trim();
    try {
      recognition.start();
    } catch {
      setStatus('音声認識を開始できませんでした。', true);
    }
  });
}

initVoice();
if (!FLYER_ENABLED) {
  // Memo only: hide the tab bar; the composer then sits on the bottom edge.
  els.app.classList.add('no-tabs');
  document.querySelector('.tab-bar').hidden = true;
}
setActiveTab(activeTab);
render();

// Offline start (production build only; dev server stays uncached).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      /* app works without it */
    });
  });
}
