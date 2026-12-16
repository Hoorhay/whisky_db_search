const STORAGE_KEY_SHEET_ID = 'whisky_tracker_sheet_id';
// Legacy localStorage cache keys: read once for migration, and used as a fallback if IndexedDB is unavailable
const LEGACY_KEY_CACHE = 'whisky_tracker_cache_data';
const LEGACY_KEY_LAST_SYNC = 'whisky_tracker_last_sync';
const LEGACY_KEY_SYNCED_AT = 'whisky_tracker_synced_at';

const IDB_NAME = 'whisky_db_search';
const IDB_VERSION = 1;
const IDB_STORE = 'cache';
const IDB_RECORD_KEY = 'whiskies';
const FETCH_TIMEOUT_MS = 10000;
const AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000; // Automatic sync if cache is older than 12 hours
let rawData = [];
let currentBaseData = [];
let currentFilteredData = [];
let currentSort = { column: null, direction: null };
let fuse = null;
let isFetching = false;
let currentSyncedAt = null;
let currentLastSync = null;

const searchInput = document.getElementById('searchInput');
const clearBtn = document.getElementById('clearBtn');
const resultsBody = document.getElementById('resultsBody');
const statusText = document.getElementById('statusText');
const configBtn = document.getElementById('configBtn');
const syncBtn = document.getElementById('syncBtn');
const scrollSentinel = document.getElementById('scrollSentinel');

const CHUNK_SIZE = 100;
let renderedCount = 0;

// Config Modal elements
const configModal = document.getElementById('configModal');
const configForm = document.getElementById('configForm');
const modalSheetId = document.getElementById('modalSheetId');
const modalCancelBtn = document.getElementById('modalCancelBtn');
const modalCloseBtn = document.getElementById('modalCloseBtn');

// Detail Modal elements
const detailModal = document.getElementById('detailModal');
const detailContent = document.getElementById('detailContent');
const detailCloseBtn = document.getElementById('detailCloseBtn');

// Score Guide Modal elements
const scoreGuideBtn = document.getElementById('scoreGuideBtn');
const scoreGuideModal = document.getElementById('scoreGuideModal');
const scoreGuideCloseBtn = document.getElementById('scoreGuideCloseBtn');

// SMWS Modal elements
const smwsBtn = document.getElementById('smwsBtn');
const smwsModal = document.getElementById('smwsModal');
const smwsCloseBtn = document.getElementById('smwsCloseBtn');
const smwsSearch = document.getElementById('smwsSearch');
const smwsClearBtn = document.getElementById('smwsClearBtn');

// Scroll to Top Button element
const scrollToTopBtn = document.getElementById('scrollToTopBtn');

// --- IndexedDB cache ---
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(err => {
    dbPromise = null; // allow a retry on the next call
    throw err;
  });
  return dbPromise;
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

// Data and last-sync time are stored as one record, so they can never get out of step.
// syncedAt is a raw epoch ms timestamp (for age checks); lastSync is the display string.
async function saveCache(data, lastSync, syncedAt = Date.now()) {
  try {
    await idbPut(IDB_RECORD_KEY, { data, lastSync, syncedAt });
    try {
      localStorage.removeItem(LEGACY_KEY_CACHE);
      localStorage.removeItem(LEGACY_KEY_LAST_SYNC);
      localStorage.removeItem(LEGACY_KEY_SYNCED_AT);
    } catch (e) { /* ignore */ }
    return;
  } catch (err) {
    console.warn('IndexedDB save failed, falling back to localStorage:', err);
  }
  try {
    localStorage.setItem(LEGACY_KEY_CACHE, JSON.stringify(data));
    localStorage.setItem(LEGACY_KEY_LAST_SYNC, lastSync);
    localStorage.setItem(LEGACY_KEY_SYNCED_AT, String(syncedAt));
  } catch (err) {
    console.warn('Could not cache data locally:', err);
  }
}

// Returns { data, lastSync } or null. Never throws.
async function loadCache() {
  try {
    const rec = await idbGet(IDB_RECORD_KEY);
    if (rec && Array.isArray(rec.data) && rec.data.length > 0) return rec;
  } catch (err) {
    console.warn('IndexedDB read failed:', err);
  }

  // Legacy localStorage cache (pre-IndexedDB installs, or IndexedDB unavailable)
  try {
    const cached = localStorage.getItem(LEGACY_KEY_CACHE);
    if (cached) {
      const data = JSON.parse(cached);
      if (Array.isArray(data) && data.length > 0) {
        const storedSyncedAt = Number(localStorage.getItem(LEGACY_KEY_SYNCED_AT));
        const rec = {
          data,
          lastSync: localStorage.getItem(LEGACY_KEY_LAST_SYNC),
          syncedAt: Number.isFinite(storedSyncedAt) && storedSyncedAt > 0 ? storedSyncedAt : 0
        };
        await saveCache(rec.data, rec.lastSync, rec.syncedAt); // migrate; clears legacy keys on success
        return rec;
      }
    }
  } catch (err) {
    console.warn('Failed to read legacy cache:', err);
  }
  return null;
}
// --- end IndexedDB cache ---

// Utility Functions
function formatRelativeTime(timestamp) {
  if (!timestamp || !Number.isFinite(timestamp)) return '';
  const now = Date.now();
  const diffMs = Math.max(0, now - timestamp);
  const diffMinutes = Math.floor(diffMs / (60 * 1000));
  const diffHours = Math.floor(diffMs / (60 * 60 * 1000));
  const diffDays = Math.floor(diffMs / (24 * 60 * 60 * 1000));

  if (diffMinutes < 1) {
    return 'just now';
  }
  if (diffHours < 1) {
    return diffMinutes === 1 ? '1 minute ago' : `${diffMinutes} minutes ago`;
  }
  if (diffDays < 1) {
    return diffHours === 1 ? '1 hour ago' : `${diffHours} hours ago`;
  }
  return diffDays === 1 ? '1 day ago' : `${diffDays} days ago`;
}

function parseLastSyncString(str) {
  if (!str) return null;
  const match = String(str).match(/(\d{1,2}):(\d{2}),\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (match) {
    const [, hours, minutes, day, month, year] = match;
    const d = new Date(parseInt(year, 10), parseInt(month, 10) - 1, parseInt(day, 10), parseInt(hours, 10), parseInt(minutes, 10));
    const time = d.getTime();
    if (!isNaN(time)) return time;
  }
  const parsed = Date.parse(str);
  return isNaN(parsed) ? null : parsed;
}

function getSyncStatusText() {
  if (currentSyncedAt) {
    const rel = formatRelativeTime(currentSyncedAt);
    if (rel === 'just now') return 'Synced just now.';
    return `Synced ${rel}.`;
  }
  if (currentLastSync) {
    return `Cached data (${currentLastSync}).`;
  }
  return 'Loaded from cache.';
}

function updateSyncButtonTooltip() {
  if (!syncBtn) return;
  if (currentSyncedAt) {
    const rel = formatRelativeTime(currentSyncedAt);
    const timeDetail = currentLastSync ? ` (${currentLastSync})` : '';
    syncBtn.setAttribute('title', `Last synced: ${rel}${timeDetail}`);
  } else if (currentLastSync) {
    syncBtn.setAttribute('title', `Last synced: ${currentLastSync}`);
  } else {
    syncBtn.removeAttribute('title');
  }
}

function renderStatusSummary(prefixMessage = null) {
  if (!statusText) return;
  const syncText = getSyncStatusText();
  const prefix = prefixMessage ? `${escapeHtml(prefixMessage)} ` : '';
  const tooltip = currentLastSync ? ` title="Last synced: ${escapeHtml(currentLastSync)}"` : '';

  statusText.innerHTML = `${prefix}<span${tooltip}>${escapeHtml(syncText)}</span> Total: <span class="text-zinc-100 font-semibold">${rawData.length}</span> whiskies.`;
  updateSyncButtonTooltip();
}

function escapeHtml(str) {
  if (str === undefined || str === null) return '';
  return String(str).replace(/[&<>'"]/g,
                             tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
  );
}

function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

let lastFocusedElement = null;

function rememberFocus() {
  lastFocusedElement = document.activeElement;
}

function restoreFocus() {
  if (lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
    lastFocusedElement.focus();
    lastFocusedElement = null;
  }
}

const ALL_MODALS = [detailModal, scoreGuideModal, smwsModal, configModal];

function updateBodyScrollLock() {
  const isAnyModalOpen = ALL_MODALS.some(m => m && m.open);
  document.body.classList.toggle('overflow-hidden', isAnyModalOpen);
}

function openModal() {
  rememberFocus();
  const { sheetId } = getStoredCredentials();
  modalSheetId.value = sheetId || '';
  configModal.showModal();
  updateBodyScrollLock();
  modalSheetId.focus();
}

function closeModal() {
  if (configModal.open) {
    configModal.close();
  }
}

function parseWbCodes(wbVal) {
  if (wbVal === undefined || wbVal === null || wbVal === '') return [];
  return String(wbVal)
  .replace(/\r\n|\r/g, '\n')
  .split('\n')
  .map(code => code.trim())
  .filter(code => code.length > 0);
}

function formatWbLinks(wbVal) {
  const codes = parseWbCodes(wbVal);
  if (codes.length === 0) return '-';

  return codes.map(code => {
    const cleanCode = code.replace(/\D/g, '');

    // If the code is N/A or contains no digits, display plain text instead of a link
    if (!cleanCode || /^n\/?a$/i.test(code)) {
      return `<span class="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-mono font-medium bg-zinc-800 text-zinc-400 border border-zinc-700/50">${escapeHtml(code)}</span>`;
    }

    const displayCode = escapeHtml(code);
    return `<a href="https://www.whiskybase.com/whiskies/whisky/${cleanCode}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1.5 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20 px-2.5 py-1 rounded-md text-xs font-mono font-medium transition border border-amber-500/20">
    WB${displayCode}
    <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"></path></svg>
    </a>`;
  }).join(' ');
}

const SCORE_COLOR_STOPS = [
  { score: 95, r: 0,   g: 233, b: 103 }, // #00e967
  { score: 90, r: 98,  g: 204, b: 78  }, // #62cc4e
  { score: 85, r: 171, g: 190, b: 55  }, // #abbe37
  { score: 80, r: 227, g: 170, b: 41  }, // #e3aa29
  { score: 70, r: 243, g: 136, b: 39  }, // #f38827
  { score: 60, r: 240, g: 93,  b: 38  }, // #f05d26
  { score: 50, r: 216, g: 49,  b: 26  }, // #d8311a
  { score: 0,  r: 192, g: 0,   b: 16  }  // #c00010
];

function interpolateScoreRgb(score) {
  if (score >= 95) return [0, 233, 103];
  if (score <= 0) return [192, 0, 16];
  for (let i = 0; i < SCORE_COLOR_STOPS.length - 1; i++) {
    const high = SCORE_COLOR_STOPS[i];
    const low = SCORE_COLOR_STOPS[i + 1];
    if (score >= low.score && score <= high.score) {
      const t = (score - low.score) / (high.score - low.score);
      const r = Math.round(low.r + (high.r - low.r) * t);
      const g = Math.round(low.g + (high.g - low.g) * t);
      const b = Math.round(low.b + (high.b - low.b) * t);
      return [r, g, b];
    }
  }
  return [0, 233, 103];
}

function parseScoreValues(scoreVal) {
  if (scoreVal === undefined || scoreVal === null || scoreVal === '') return [];
  if (typeof scoreVal === 'number') return isNaN(scoreVal) ? [] : [scoreVal];

  let str = String(scoreVal).trim();
  if (!str || str === '—') return [];

  // Convert decimal comma to dot when it is a single decimal digit (e.g. "88,5" -> "88.5")
  str = str.replace(/(\d+),(\d)(?!\d)/g, '$1.$2');

  const parts = str.split(/[,;/\n\s]+/).filter(p => p.length > 0);
  const nums = [];
  for (const part of parts) {
    const val = parseFloat(part.replace(',', '.'));
    if (!isNaN(val)) {
      nums.push(val);
    }
  }
  return nums;
}

function getScoreAverage(scoreVal) {
  const nums = parseScoreValues(scoreVal);
  if (nums.length === 0) return null;
  const sum = nums.reduce((acc, curr) => acc + curr, 0);
  return sum / nums.length;
}

function getScoreColorInfo(scoreVal) {
  const avg = typeof scoreVal === 'number' && !isNaN(scoreVal) ? scoreVal : getScoreAverage(scoreVal);
  if (avg === null) {
    return {
      styleText: '',
      styleBadge: '',
      classText: 'text-zinc-500',
      classBadge: 'text-zinc-400 bg-zinc-800/60 border border-zinc-700/40'
    };
  }

  const [r, g, b] = interpolateScoreRgb(avg);
  const color = `rgb(${r}, ${g}, ${b})`;
  const bg = `rgba(${r}, ${g}, ${b}, 0.12)`;

  return {
    styleText: `color: ${color};`,
    styleBadge: `color: ${color}; background-color: ${bg};`,
    classText: '',
    classBadge: ''
  };
}

function getItemScore(item) {
  return item.Score !== undefined && item.Score !== null && item.Score !== ''
    ? item.Score
    : null;
}

function getItemAvgScore(item) {
  return item.AvgScore !== undefined && item.AvgScore !== null && item.AvgScore !== ''
    ? item.AvgScore
    : getItemScore(item);
}

function openDetailModal(item) {
  rememberFocus();
  const formattedYear = item.Year
  ? escapeHtml(String(item.Year).replace(/\r\n|\r/g, '\n'))
  : '-';

  const wbLink = formatWbLinks(item.WBcode);
  const displayScore = getItemScore(item);
  const scoreColors = getScoreColorInfo(displayScore !== null ? getItemAvgScore(item) : null);

  const distilleryOrBrand = item['Distillery, Brand or Bottler']
    ? escapeHtml(String(item['Distillery, Brand or Bottler']))
    : '—';
  const distilleryAvgScore = item['Distillery ø score']
    ? escapeHtml(String(item['Distillery ø score']))
    : '—';

  const excludedKeys = [
    'Name', 'ABV', 'Year', 'Score', 'AvgScore', 'WBcode',
    'Region', 'RowID', 'Distillery, Brand or Bottler', 'Distillery ø score',
    'searchableABV', 'YearStr', 'WBcodeStr', 'id'
  ];
  const preferredOrder = ['Nose', 'Nosa', 'Taste', 'Finish'];

  const metadataEntries = Object.entries(item)
  .filter(([k, v]) => !excludedKeys.includes(k) && v !== null && v !== undefined && String(v).trim() !== '')
  .sort(([a], [b]) => {
    const indexA = preferredOrder.indexOf(a);
    const indexB = preferredOrder.indexOf(b);

    if (indexA !== -1 && indexB !== -1) return indexA - indexB;
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    return a.localeCompare(b);
  });

  detailContent.innerHTML = `
  <h2 id="detailTitle" class="text-xl font-bold text-amber-400 pr-8 leading-snug">${escapeHtml(item.Name || 'Unknown Whisky')}</h2>

  <div class="grid grid-cols-2 gap-3 bg-zinc-950/80 p-4 rounded-xl border border-zinc-800/80">
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-0.5">ABV</span>
  <span class="text-xl font-bold text-zinc-100">${formatAbv(item.ABV)}</span>
  </div>
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-1.5">WB Link(s)</span>
  <div class="flex flex-wrap gap-1.5">${wbLink}</div>
  </div>
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-0.5">Year</span>
  <span class="text-sm text-zinc-300 font-medium whitespace-pre-line">${formattedYear}</span>
  </div>
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-0.5">Scores</span>
  <span class="text-xl font-bold ${scoreColors.classText} whitespace-pre-line" style="${scoreColors.styleText}">${escapeHtml(String(displayScore || '—'))}</span>
  </div>
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-0.5">Distillery or Brand</span>
  <span class="text-sm text-zinc-300 font-medium">${distilleryOrBrand}</span>
  </div>
  <div>
  <span class="block text-[10px] uppercase tracking-wider text-zinc-500 font-bold mb-0.5">Dist. ø Score</span>
  <span class="text-sm text-zinc-300 font-medium">${distilleryAvgScore}</span>
  </div>
  </div>

  ${metadataEntries.length > 0 ? `
    <div class="border-t border-zinc-800/80 pt-3 space-y-2.5">
    <h3 class="text-xs uppercase tracking-wider text-zinc-400 font-bold">Details & Notes</h3>
    <div class="space-y-2 max-h-72 sm:max-h-96 overflow-y-auto pr-1">
    ${metadataEntries
      .map(([k, v]) => `
      <div class="text-xs bg-zinc-950/40 p-2.5 rounded-lg border border-zinc-800/50">
      <span class="text-amber-500/80 font-medium block mb-0.5">${escapeHtml(k)}</span>
      <span class="text-zinc-300 whitespace-pre-line leading-relaxed">${escapeHtml(String(v))}</span>
      </div>`)
      .join('')}
      </div>
      </div>
      ` : ''}
      `;

  detailModal.showModal();
  updateBodyScrollLock();
  if (!history.state?.detailModal) {
    history.pushState({ detailModal: true }, '');
  }
}

let closingDetailFromPopstate = false;

window.addEventListener('popstate', () => {
  if (detailModal.open) {
    closingDetailFromPopstate = true;
    detailModal.close();
  }
});

detailModal.addEventListener('close', () => {
  if (closingDetailFromPopstate) {
    closingDetailFromPopstate = false;
  } else if (history.state?.detailModal) {
    history.back();
  }
});

function closeDetailModal() {
  if (detailModal.open) {
    detailModal.close();
  }
}

function openScoreGuide() {
  rememberFocus();
  scoreGuideModal.showModal();
  updateBodyScrollLock();
  scoreGuideCloseBtn.focus();
}

function closeScoreGuide() {
  if (scoreGuideModal.open) {
    scoreGuideModal.close();
  }
}

function openSmwsModal() {
  rememberFocus();
  if (smwsSearch) smwsSearch.value = '';
  updateClearButton(smwsSearch, smwsClearBtn);
  filterSmwsRows('');
  smwsModal.showModal();
  updateBodyScrollLock();
  smwsCloseBtn.focus();
}

function closeSmwsModal() {
  if (smwsModal.open) {
    smwsModal.close();
  }
}

function filterSmwsRows(query) {
  const q = query.trim().toLowerCase();
  document.querySelectorAll('.smws-row').forEach(row => {
    const name = (row.dataset.name || '').toLowerCase();
    const code = (row.querySelector('span')?.textContent || '').toLowerCase();
    row.hidden = Boolean(q && !name.includes(q) && !code.includes(q));
  });
}

const CSV_HEADER_MAP = {
  'name': 'Name',
  'abv': 'ABV',
  '% abv': 'ABV',
  'year': 'Year',
  'year (t, b, d)': 'Year',
  'score': 'Score',
  'scores': 'Score',
  'avgscore': 'AvgScore',
  'average score': 'AvgScore',
  'wbcode': 'WBcode',
  'wb code': 'WBcode'
};

function parseCsv(text) {
  const input = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some(cell => cell.trim() !== '')) {
        rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some(cell => cell.trim() !== '')) {
      rows.push(row);
    }
  }

  return rows;
}

function csvToWhiskies(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];

  const headers = rows[0].map(h => {
    const normalized = String(h).replace(/\s+/g, ' ').trim();
    return CSV_HEADER_MAP[normalized.toLowerCase()] || normalized;
  });

  const items = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      const val = cells[c] !== undefined ? cells[c].trim() : '';
      if (val !== '') {
        obj[key] = val;
      }
    }
    if (obj.Name) {
      items.push(obj);
    }
  }
  return items;
}

function saveCredentialsAndFetch() {
  const sheetId = modalSheetId.value.trim();

  if (sheetId) {
    localStorage.setItem(STORAGE_KEY_SHEET_ID, sheetId);
  } else {
    localStorage.removeItem(STORAGE_KEY_SHEET_ID);
  }

  closeModal();
  fetchFreshData();
}

function getStoredCredentials() {
  const sheetId = localStorage.getItem(STORAGE_KEY_SHEET_ID);
  return { sheetId };
}

function getEndpointUrl() {
  const { sheetId } = getStoredCredentials();
  if (!sheetId || !/^[a-zA-Z0-9_-]+$/.test(sheetId)) return null;

  return `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv&gid=0`;
}

async function fetchFreshData() {
  if (isFetching) return;

  if (!navigator.onLine) {
    statusText.innerText = "Offline. Displaying cached data.";
    return;
  }

  const endpoint = getEndpointUrl();

  if (!endpoint) {
    statusText.innerText = "Missing configuration. Click 'Config' to set up Google Sheet ID.";
    resultsBody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-amber-400 font-medium">Configuration required to fetch data.</td></tr>`;
    openModal();
    return;
  }

  isFetching = true;
  const syncIcon = syncBtn ? syncBtn.querySelector('svg') : null;
  if (syncBtn) {
    syncBtn.disabled = true;
    syncBtn.classList.add('opacity-70', 'cursor-not-allowed');
    if (syncIcon) syncIcon.classList.add('animate-spin');
  }

  statusText.innerText = "Syncing with Google Sheet...";

  // Abort hung requests (dead Wi-Fi / captive portal report navigator.onLine === true)
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      cache: 'no-store',
      signal: controller.signal
    });

    if (response.status === 401 || response.status === 403) {
      throw new Error("Access denied. Make sure the Google Sheet is shared as 'Anyone with the link'.");
    }
    if (response.status === 404) {
      throw new Error("Google Sheet not found. Please check the Sheet ID in Config.");
    }
    if (!response.ok) {
      throw new Error(`HTTP Error ${response.status}`);
    }

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('text/html')) {
      throw new Error("Sheet is not publicly accessible or URL did not return CSV.");
    }

    const csvText = await response.text();
    const freshData = csvToWhiskies(csvText);

    if (freshData.length === 0) {
      throw new Error(rawData.length > 0 ? "Received empty whisky list from sheet; keeping cached data." : "No whisky records found in Google Sheet.");
    }

    rawData = freshData;

    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = String(now.getFullYear());
    const hours = String(now.getHours()).padStart(2, '0');
    const minutes = String(now.getMinutes()).padStart(2, '0');

    const nowFormatted = `${hours}:${minutes}, ${day}.${month}.${year}`;

    currentSyncedAt = now.getTime();
    currentLastSync = nowFormatted;

    initSearchAndUI();

    // saveCache never throws, so a storage failure can't turn a successful sync into an error
    await saveCache(rawData, nowFormatted, currentSyncedAt);
  } catch (err) {
    console.error(err);
    const isOffline = !navigator.onLine || err.name === 'AbortError' || err instanceof TypeError || (err.message && (err.message.includes('Offline') || err.message.includes('503')));

    if (rawData.length === 0) {
      const rec = await loadCache();
      if (rec) {
        rawData = rec.data;
        currentSyncedAt = rec.syncedAt || parseLastSyncString(rec.lastSync);
        currentLastSync = rec.lastSync || '';
        const prefix = isOffline ? 'Offline.' : `Sync failed (${err.message}).`;
        initSearchAndUI(prefix);
        return;
      }
    }

    if (isOffline) {
      if (rawData.length > 0) {
        renderStatusSummary('Offline/Network error.');
      } else {
        statusText.innerText = "Offline. No cached data available.";
      }
    } else {
      if (rawData.length > 0) {
        renderStatusSummary(`Sync failed (${err.message}).`);
      } else {
        statusText.innerText = `Sync failed: ${err.message}`;
        resultsBody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-red-400 font-medium">${escapeHtml(err.message)}</td></tr>`;
      }
    }
  } finally {
    clearTimeout(timer);
    isFetching = false;
    if (syncBtn) {
      syncBtn.disabled = false;
      syncBtn.classList.remove('opacity-70', 'cursor-not-allowed');
      if (syncIcon) syncIcon.classList.remove('animate-spin');
    }
  }
}

async function loadData() {
  const rec = await loadCache();

  if (rec) {
    rawData = rec.data;
    currentSyncedAt = rec.syncedAt || parseLastSyncString(rec.lastSync);
    currentLastSync = rec.lastSync || '';
    initSearchAndUI();
    return rec;
  }

  statusText.innerText = "No local cache found. Click 'Sync DB' or 'Config' to download data.";
  resultsBody.innerHTML = `<tr><td colspan="5" class="px-6 py-12 text-center text-amber-400 font-medium">No cached data available. Tap Sync DB to load whiskies.</td></tr>`;
  return null;
}

function initSearchAndUI(sourcePrefix = null) {
  const searchableData = rawData.map(item => {
    const cleanAbv = item.ABV !== undefined && item.ABV !== null
    ? String(item.ABV).replace(/%/g, '').replace(',', '.').trim()
    : '';

    return {
      ...item,
      searchableABV: cleanAbv,
      YearStr: item.Year ? String(item.Year) : '',
      WBcodeStr: item.WBcode ? String(item.WBcode) : ''
    };
  });

  fuse = new Fuse(searchableData, {
    keys: [
      { name: 'Name', weight: 0.45 },
      { name: 'YearStr', weight: 0.25 },
      { name: 'searchableABV', weight: 0.2 },
      { name: 'WBcodeStr', weight: 0.1 },
    ],
    threshold: 0.3,
    distance: 100,
    minMatchCharLength: 2,
    ignoreLocation: true,
    useExtendedSearch: true,
    includeScore: true
  });

  renderStatusSummary(sourcePrefix);

  if (searchInput.value.trim()) {
    handleSearch(searchInput.value);
  } else {
    currentBaseData = rawData;
    renderTable(getSortedData(currentBaseData));
  }
}

function parseAbvNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const normalizedStr = String(val).replace(/%/g, '').replace(',', '.').trim();
  const num = parseFloat(normalizedStr);
  if (isNaN(num)) return null;
  return num <= 1 ? num * 100 : num;
}

function parseYearNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const match = String(val).match(/\d{4}/);
  if (match) return parseInt(match[0], 10);
  const num = parseInt(String(val), 10);
  return isNaN(num) ? null : num;
}

function parseScoreNumber(item) {
  const scoreVal = getItemAvgScore(item);
  if (scoreVal === null) return null;
  return getScoreAverage(scoreVal);
}

function parseWbNumber(val) {
  const codes = parseWbCodes(val);
  if (codes.length === 0) return null;
  const num = parseInt(codes[0].replace(/\D/g, ''), 10);
  return isNaN(num) ? null : num;
}

function sortItems(items, column, direction) {
  const sorted = [...items];
  sorted.sort((a, b) => {
    let diff = 0;
    if (column === 'Name') {
      const nameA = String(a.Name || '').trim();
      const nameB = String(b.Name || '').trim();
      diff = direction === 'asc'
      ? nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true })
      : nameB.localeCompare(nameA, undefined, { sensitivity: 'base', numeric: true });
    } else if (column === 'ABV') {
      const numA = parseAbvNumber(a.ABV);
      const numB = parseAbvNumber(b.ABV);
      if (numA === null && numB === null) diff = 0;
      else if (numA === null) return 1;
      else if (numB === null) return -1;
      else diff = direction === 'asc' ? numA - numB : numB - numA;
    } else if (column === 'Year') {
      const yrA = parseYearNumber(a.Year);
      const yrB = parseYearNumber(b.Year);
      if (yrA === null && yrB === null) diff = 0;
      else if (yrA === null) return 1;
      else if (yrB === null) return -1;
      else diff = direction === 'asc' ? yrA - yrB : yrB - yrA;
    } else if (column === 'Score') {
      const scA = parseScoreNumber(a);
      const scB = parseScoreNumber(b);
      if (scA === null && scB === null) diff = 0;
      else if (scA === null) return 1;
      else if (scB === null) return -1;
      else diff = direction === 'asc' ? scA - scB : scB - scA;
    } else if (column === 'WBcode') {
      const wbA = parseWbNumber(a.WBcode);
      const wbB = parseWbNumber(b.WBcode);
      if (wbA === null && wbB === null) diff = 0;
      else if (wbA === null) return 1;
      else if (wbB === null) return -1;
      else diff = direction === 'asc' ? wbA - wbB : wbB - wbA;
    }

    if (diff !== 0) return diff;
    const tieA = String(a.Name || '').trim();
    const tieB = String(b.Name || '').trim();
    return tieA.localeCompare(tieB, undefined, { sensitivity: 'base', numeric: true });
  });
  return sorted;
}

function getSortedData(items) {
  if (!currentSort.column || !currentSort.direction) {
    return items;
  }
  return sortItems(items, currentSort.column, currentSort.direction);
}

function updateSortIndicators() {
  document.querySelectorAll('th[data-sort]').forEach(th => {
    const col = th.getAttribute('data-sort');
    const indicator = th.querySelector('[data-sort-indicator]');
    if (!indicator) return;

    if (currentSort.column === col && currentSort.direction) {
      if (currentSort.direction === 'asc') {
        indicator.textContent = '▲';
        th.setAttribute('aria-sort', 'ascending');
      } else {
        indicator.textContent = '▼';
        th.setAttribute('aria-sort', 'descending');
      }
      indicator.className = 'sort-indicator text-xs font-mono text-amber-400 font-bold ml-1 inline-block';
      th.classList.add('text-amber-300');
      th.classList.remove('text-zinc-400');
    } else {
      indicator.textContent = '';
      indicator.className = 'sort-indicator text-xs font-mono text-zinc-600 transition-colors ml-1 inline-block';
      th.setAttribute('aria-sort', 'none');
      th.classList.remove('text-amber-300');
      th.classList.add('text-zinc-400');
    }
  });

  const mobileSortSelect = document.getElementById('mobileSortSelect');
  if (mobileSortSelect) {
    mobileSortSelect.value = (currentSort.column && currentSort.direction)
    ? `${currentSort.column}-${currentSort.direction}`
    : '';
  }
}

function setSort(column) {
  if (currentSort.column === column) {
    const isDefaultDesc = (column === 'Score' || column === 'ABV' || column === 'Year');
    if (isDefaultDesc) {
      if (currentSort.direction === 'desc') {
        currentSort.direction = 'asc';
      } else if (currentSort.direction === 'asc') {
        currentSort = { column: null, direction: null };
      } else {
        currentSort.direction = 'desc';
      }
    } else {
      if (currentSort.direction === 'asc') {
        currentSort.direction = 'desc';
      } else if (currentSort.direction === 'desc') {
        currentSort = { column: null, direction: null };
      } else {
        currentSort.direction = 'asc';
      }
    }
  } else {
    const isDefaultDesc = (column === 'Score' || column === 'ABV' || column === 'Year');
    currentSort = { column, direction: isDefaultDesc ? 'desc' : 'asc' };
  }

  updateSortIndicators();
  if (currentBaseData.length > 0) {
    renderTable(getSortedData(currentBaseData));
  }
}

function getAverageScore(items) {
  const validScores = items
  .map(item => parseScoreNumber(item))
  .filter(score => score !== null && !isNaN(score));

  if (validScores.length === 0) return null;

  const total = validScores.reduce((sum, score) => sum + score, 0);
  return (total / validScores.length).toFixed(1);
}

function formatAbv(val) {
  if (val === undefined || val === null || val === '') return '-';
  const percentage = parseAbvNumber(val);
  if (percentage === null) return escapeHtml(String(val));
  return `${percentage.toFixed(1)}%`;
}

// Groups multiple scores into lines of up to 3 ("88, 90, 92," then the next line),
// keeping the trailing comma on every line except the last.
function formatScoreLines(scoreVal, perLine = 3) {
  if (scoreVal === undefined || scoreVal === null || scoreVal === '') return '—';
  if (typeof scoreVal === 'number') return escapeHtml(String(scoreVal));

  // Protect decimal commas ("88,5" -> "88.5") before splitting on separators
  const str = String(scoreVal).trim().replace(/(\d+),(\d)(?!\d)/g, '$1.$2');
  const tokens = str.split(/[,;\n\s]+/).filter(t => t.length > 0);
  if (tokens.length <= perLine) return escapeHtml(tokens.length ? tokens.join(', ') : '—');

  const lines = [];
  for (let i = 0; i < tokens.length; i += perLine) {
    lines.push(tokens.slice(i, i + perLine).join(', '));
  }
  return lines.map(escapeHtml).join(',<br>');
}

function renderRow(item, idx) {
  const formattedYear = item.Year
    ? escapeHtml(String(item.Year).replace(/\r\n|\r/g, '\n'))
    : '-';

  const wbLinks = formatWbLinks(item.WBcode);
  const displayScore = getItemScore(item);
  const scoreColors = getScoreColorInfo(displayScore !== null ? getItemAvgScore(item) : null);
  const displayName = escapeHtml(item.Name || '-');

  const tr = document.createElement('tr');
  tr.setAttribute('data-index', idx);
  tr.setAttribute('tabindex', '0');
  tr.setAttribute('role', 'button');
  tr.setAttribute('aria-label', `View details for ${item.Name || 'Unknown Whisky'}`);
  tr.className = "whisky-row block md:table-row hover:bg-zinc-800/40 active:bg-zinc-800/60 focus:outline-none focus:bg-zinc-800/60 focus:ring-1 focus:ring-amber-500/40 transition-colors cursor-pointer border-b border-zinc-800/60 last:border-none p-4 md:p-0";

  tr.innerHTML = `
  <td class="block md:table-cell md:px-6 md:py-4">
  <div class="flex justify-between items-start md:block">
  <span class="text-xs font-semibold uppercase tracking-wider text-zinc-500 md:hidden">Name</span>
  <span class="font-semibold text-amber-200 text-base md:text-sm text-right md:text-left hover:text-amber-300 transition-colors">${displayName}</span>
  </div>
  </td>

  <td class="block md:table-cell md:px-6 md:py-4 text-zinc-300">
  <div class="flex justify-between items-center md:block">
  <span class="text-xs font-semibold uppercase tracking-wider text-zinc-500 md:hidden">ABV</span>
  <span class="font-medium">${formatAbv(item.ABV)}</span>
  </div>
  </td>

  <td class="block md:table-cell md:px-6 md:py-4 text-zinc-300">
  <div class="flex justify-between items-center md:block">
  <span class="text-xs font-semibold uppercase tracking-wider text-zinc-500 md:hidden">Year</span>
  <span class="whitespace-pre-line text-right md:text-left">${formattedYear}</span>
  </div>
  </td>

  <td class="block md:table-cell md:px-6 md:py-4">
  <div class="flex justify-between items-center md:block">
  <span class="text-xs font-semibold uppercase tracking-wider text-zinc-500 md:hidden">Score</span>
  <span class="font-bold ${scoreColors.classBadge} px-2 py-0.5 rounded text-xs inline-block whitespace-nowrap" style="${scoreColors.styleBadge}">${formatScoreLines(displayScore)}</span>
  </div>
  </td>

  <td class="block md:table-cell md:px-6 md:py-4 text-zinc-400 font-mono text-xs">
  <div class="flex justify-between items-center md:block">
  <span class="text-xs font-semibold uppercase tracking-wider text-zinc-500 md:font-sans md:hidden">WB Code</span>
  <div class="flex flex-wrap gap-1.5 justify-end md:justify-start">${wbLinks}</div>
  </div>
  </td>
  `;

  return tr;
}

function appendNextChunk() {
  if (renderedCount >= currentFilteredData.length) return;

  const nextSlice = currentFilteredData.slice(renderedCount, renderedCount + CHUNK_SIZE);
  if (nextSlice.length === 0) return;

  const fragment = document.createDocumentFragment();
  nextSlice.forEach((item, sliceIdx) => {
    fragment.appendChild(renderRow(item, renderedCount + sliceIdx));
  });

  resultsBody.appendChild(fragment);
  renderedCount += nextSlice.length;
}

function renderTable(items) {
  currentFilteredData = items;
  renderedCount = 0;
  resultsBody.textContent = '';

  if (items.length === 0) {
    const emptyRow = document.createElement('tr');
    emptyRow.innerHTML = `
    <td colspan="5" class="px-6 py-12 text-center text-zinc-500 font-medium">
    No whiskies found matching your query.
    </td>`;
    resultsBody.appendChild(emptyRow);
    return;
  }

  appendNextChunk();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractPlainSearchToken(token) {
  const quoted = token.match(/^=?"([^"]*)"?$/);
  if (quoted) {
    return quoted[1].replace(/\|/g, '').trim();
  }
  const sanitized = token.replace(/["|]/g, '').trim();
  if (!sanitized) return '';
  return sanitized.startsWith('=') ? sanitized.slice(1).trim() : sanitized;
}

function escapeExtendedSearchToken(token) {
  // Quoted phrase ("Caol Ila 12" or ="Caol Ila 12"): exact substring match
  // (Fuse 'include' operator) with the spaces preserved.
  const quoted = token.match(/^=?"([^"]*)"?$/);
  if (quoted) {
    const phrase = quoted[1].replace(/\|/g, '').trim();
    return phrase ? `'"${phrase}"` : '';
  }

  // Strip double quotes and pipe operators that would alter search grouping/logic.
  const sanitized = token.replace(/["|]/g, '').trim();
  if (!sanitized) return '';

  // Support '=' prefix as an exact substring match (Fuse 'include' operator)
  // so queries like =Ardbeg match 'Ardbeg 10' exactly without fuzzy typos,
  // and =55.4 or =50 match exact ABV/Year values.
  if (sanitized.startsWith('=')) {
    const value = sanitized.slice(1).trim();
    return value ? `'"${value}"` : '';
  }

  // Wrap standard tokens in quotes so characters like ', !, ^, $ are treated as
  // literal fuzzy search characters instead of extended search operators.
  return `"${sanitized}"`;
}

function rankSearchResults(results, tokens) {
  const plainTokens = tokens
    .map(extractPlainSearchToken)
    .map(t => t.toLowerCase())
    .filter(t => t.length > 0);

  if (plainTokens.length === 0) {
    return results.map(res => res.item);
  }

  const tokenMatchers = plainTokens.map(tok => ({
    tok,
    wordStartRe: new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tok)}`, 'i')
  }));

  return results
    .map(res => {
      const item = res.item;
      const name = (item.Name || '').toLowerCase();
      const otherFields = [item.YearStr, item.WBcodeStr, item.searchableABV]
        .map(f => (f || '').toLowerCase());

      let exactCount = 0;
      let wordStartCount = 0;
      for (const { tok, wordStartRe } of tokenMatchers) {
        const inName = name.includes(tok);
        const inOther = otherFields.some(f => f.includes(tok));
        if (inName || inOther) {
          exactCount++;
          if (wordStartRe.test(name) || otherFields.some(f => wordStartRe.test(f))) {
            wordStartCount++;
          }
        }
      }

      return {
        item,
        score: res.score ?? 0,
        exactCount,
        wordStartCount
      };
    })
    .sort((a, b) => {
      if (a.exactCount !== b.exactCount) return b.exactCount - a.exactCount;
      if (a.wordStartCount !== b.wordStartCount) return b.wordStartCount - a.wordStartCount;
      return a.score - b.score;
    })
    .map(entry => entry.item);
}

function updateClearButton(inputEl = searchInput, btnEl = clearBtn) {
  if (inputEl && btnEl) {
    btnEl.classList.toggle('hidden', inputEl.value.trim().length === 0);
  }
}

function handleSearch(queryVal) {
  const query = queryVal.trim();
  updateClearButton();

  if (!query) {
    currentBaseData = rawData;
    renderStatusSummary();
    renderTable(getSortedData(currentBaseData));
    return;
  }

  if (!fuse) return;

  const cleanQuery = query.replace(/%/g, '').replace(',', '.');
  // Quote-aware tokenizer: "Caol Ila 12" (or ="Caol Ila 12") stays one token.
  // An unclosed quote runs to the end of the input so results narrow while typing.
  const tokens = cleanQuery.match(/=?"[^"]*(?:"|$)|\S+/g) || [];

  if (tokens.length === 0) {
    currentBaseData = rawData;
    renderStatusSummary();
    renderTable(getSortedData(currentBaseData));
    return;
  }

  const escapedTokens = tokens.map(escapeExtendedSearchToken).filter(t => t.length > 0);

  if (escapedTokens.length === 0) {
    currentBaseData = rawData;
    renderStatusSummary();
    renderTable(getSortedData(currentBaseData));
    return;
  }

  const extendedQuery = {
    $and: escapedTokens.map(token => ({
      $or: [
        { Name: token },
        { YearStr: token },
        { WBcodeStr: token },
        { searchableABV: token }
      ]
    }))
  };

  const results = fuse.search(extendedQuery);
  const filteredData = rankSearchResults(results, tokens);
  currentBaseData = filteredData;

  const avgScore = getAverageScore(filteredData);
  const avgColors = avgScore !== null ? getScoreColorInfo(parseFloat(avgScore)) : null;
  const avgText = avgScore !== null
  ? ` with avg score of <span class="font-bold ${avgColors.classBadge} px-1.5 py-0.5 rounded" style="${avgColors.styleBadge}">${escapeHtml(avgScore)}</span>`
  : '';

  statusText.innerHTML = `Found <span class="text-zinc-100 font-semibold">${escapeHtml(filteredData.length)}</span> matching result(s)${avgText}.`;
  renderTable(getSortedData(currentBaseData));
}

const debouncedSearch = debounce((e) => {
  handleSearch(e.target.value);
}, 150);

// Event Listeners
searchInput.addEventListener('search', (e) => {
  if (e.target.value === '') {
    updateClearButton();
    handleSearch('');
  }
});

resultsBody.addEventListener('click', (e) => {
  // If the user clicked directly on or inside an anchor link, let the browser follow the link
  if (e.target.closest('a')) {
    return;
  }

  const row = e.target.closest('.whisky-row');
  if (row) {
    const index = parseInt(row.getAttribute('data-index'), 10);
    if (!isNaN(index) && currentFilteredData[index]) {
      openDetailModal(currentFilteredData[index]);
    }
  }
});

resultsBody.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    const row = e.target.closest('.whisky-row');
    if (row && (e.target === row || !e.target.closest('a'))) {
      e.preventDefault();
      const index = parseInt(row.getAttribute('data-index'), 10);
      if (!isNaN(index) && currentFilteredData[index]) {
        openDetailModal(currentFilteredData[index]);
      }
    }
  }
});

searchInput.addEventListener('input', (e) => {
  updateClearButton();
  debouncedSearch(e);
});

clearBtn.addEventListener('click', () => {
  searchInput.value = '';
  updateClearButton();
  searchInput.focus();
  handleSearch('');
});

syncBtn.addEventListener('click', fetchFreshData);
configBtn.addEventListener('click', openModal);
scoreGuideBtn.addEventListener('click', openScoreGuide);
smwsBtn.addEventListener('click', openSmwsModal);
modalCloseBtn.addEventListener('click', closeModal);
modalCancelBtn.addEventListener('click', closeModal);

if (configForm) {
  configForm.addEventListener('submit', (e) => {
    e.preventDefault();
    saveCredentialsAndFetch();
  });
}

detailCloseBtn.addEventListener('click', closeDetailModal);
scoreGuideCloseBtn.addEventListener('click', closeScoreGuide);
smwsCloseBtn.addEventListener('click', closeSmwsModal);

if (smwsSearch) {
  smwsSearch.addEventListener('input', () => {
    updateClearButton(smwsSearch, smwsClearBtn);
    filterSmwsRows(smwsSearch.value);
  });
  smwsSearch.addEventListener('search', (e) => {
    if (e.target.value === '') {
      updateClearButton(smwsSearch, smwsClearBtn);
      filterSmwsRows('');
    }
  });
}

if (smwsClearBtn && smwsSearch) {
  smwsClearBtn.addEventListener('click', () => {
    smwsSearch.value = '';
    updateClearButton(smwsSearch, smwsClearBtn);
    smwsSearch.focus();
    filterSmwsRows('');
  });
}

const isOutsideDialog = (e, dialog) => {
  const r = dialog.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};

ALL_MODALS.forEach(dialog => {
  if (!dialog) return;

  dialog.addEventListener('close', () => {
    updateBodyScrollLock();
    restoreFocus();
  });

  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutsideDialog(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutsideDialog(e, dialog)) {
        dialog.close();
      }
    });
  }
});

window.addEventListener('scroll', () => {
  if (window.scrollY > 300) {
    scrollToTopBtn.classList.remove('opacity-0', 'pointer-events-none');
    scrollToTopBtn.classList.add('opacity-100');
  } else {
    scrollToTopBtn.classList.remove('opacity-100');
    scrollToTopBtn.classList.add('opacity-0', 'pointer-events-none');
  }

  // Backup scroll loader in case IntersectionObserver is unsupported or missed during fast scrolling
  if (renderedCount < currentFilteredData.length) {
    const scrollPos = window.innerHeight + window.scrollY;
    const threshold = document.documentElement.scrollHeight - 500;
    if (scrollPos >= threshold) {
      appendNextChunk();
    }
  }
}, { passive: true });

scrollToTopBtn.addEventListener('click', () => {
  window.scrollTo({
    top: 0,
    behavior: 'smooth'
  });
});

if (typeof IntersectionObserver !== 'undefined' && scrollSentinel) {
  const scrollObserver = new IntersectionObserver((entries) => {
    if (entries[0] && entries[0].isIntersecting) {
      appendNextChunk();
    }
  }, { rootMargin: '400px' });
  scrollObserver.observe(scrollSentinel);
}

// Table Header sorting
document.querySelectorAll('th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    const col = th.getAttribute('data-sort');
    if (col) setSort(col);
  });
  th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const col = th.getAttribute('data-sort');
      if (col) setSort(col);
    }
  });
});

const mobileSortSelect = document.getElementById('mobileSortSelect');
if (mobileSortSelect) {
  mobileSortSelect.addEventListener('change', (e) => {
    const val = e.target.value;
    if (!val) {
      currentSort = { column: null, direction: null };
    } else {
      const [col, dir] = val.split('-');
      currentSort = { column: col, direction: dir };
    }
    updateSortIndicators();
    if (currentBaseData.length > 0) {
      renderTable(getSortedData(currentBaseData));
    }
  });
}

// Sync quietly, but only when credentials exist (fetchFreshData opens the config modal otherwise)
// and only when the cached data is missing or older than AUTO_SYNC_INTERVAL_MS.
// (The "Sync DB" button calls fetchFreshData directly, so a manual sync always goes through.)
async function backgroundSync(rec = undefined) {
  if (!navigator.onLine || !getEndpointUrl()) return;

  const cachedRec = rec !== undefined ? rec : await loadCache();
  const age = cachedRec && cachedRec.syncedAt ? Date.now() - cachedRec.syncedAt : Infinity;

  if (age >= AUTO_SYNC_INTERVAL_MS) {
    fetchFreshData();
  }
}

window.addEventListener('online', () => backgroundSync());

window.addEventListener('offline', () => {
  if (rawData.length > 0) {
    renderStatusSummary('Offline.');
  } else {
    statusText.innerText = "Offline. No cached data available.";
  }
});

setInterval(() => {
  if (currentSyncedAt) {
    updateSyncButtonTooltip();
    if (searchInput && !searchInput.value.trim() && rawData.length > 0) {
      renderStatusSummary();
    }
  }
}, 60000);

async function requestPersistence() {
  if (navigator.storage && navigator.storage.persisted && navigator.storage.persist) {
    try {
      const isPersisted = await navigator.storage.persisted();
      if (!isPersisted) {
        const granted = await navigator.storage.persist();
        if (granted) {
          console.log("Persistent storage granted by the browser.");
        } else {
          console.warn("Persistent storage was denied by the browser.");
        }
      } else {
        console.log("Persistent storage was already granted.");
      }
    } catch (err) {
      console.warn("Error checking/requesting persistence:", err);
    }
  }
}

requestPersistence();
loadData().catch(err => {
  console.error(err);
  return null;
}).then(backgroundSync);
