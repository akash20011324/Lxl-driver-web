/* LXL Driver — standalone web app (no build step).
   Same-origin API: all calls are fetch('/api/...').
   Spec: ~/workspace/lxl-driver-native/API_CONTRACT.md */
'use strict';

// Refresh persistence (owner's ask, 2026-11-16): remember which section
// the user was in, so refreshing the page lands back on that section
// instead of the Dashboard. Kept per browser in localStorage.
const ADMIN_VIEW_KEYS = ['dashboard', 'drivers', 'driverDocs', 'admins', 'equipment', 'loads', 'documents', 'payroll', 'unitDocs', 'requests', 'dispatch', 'locations', 'ratecons', 'factoring', 'maintenance', 'cashflow'];
function savedAdminView() {
  try {
    const v = localStorage.getItem('lxl_admin_view');
    if (v === 'dispatchers') return 'admins'; // merged into Admins / Dispatchers (owner, 2026-12-27)
    if (v && ADMIN_VIEW_KEYS.includes(v)) return v;
  } catch (e) {}
  return 'dashboard';
}
function savedDriverView() {
  try {
    const v = localStorage.getItem('lxl_driver_view');
    if (v && ['home', 'truck', 'trailer', 'loads', 'dispatch', 'settings'].includes(v)) return v;
  } catch (e) {}
  return 'home';
}
function savedUnitDocsTarget() {
  try {
    const t = JSON.parse(localStorage.getItem('lxl_unitdocs_target') || 'null');
    if (t && (t.type === 'truck' || t.type === 'trailer') && Number.isFinite(t.id)) return t;
  } catch (e) {}
  return null;
}
function savedDriverDocsTarget() {
  try {
    const t = JSON.parse(localStorage.getItem('lxl_driverdocs_target') || 'null');
    if (t && Number.isFinite(t.id)) return t;
  } catch (e) {}
  return null;
}
function savedDispatchDriverId() {
  try {
    const n = parseInt(localStorage.getItem('lxl_dispatch_driver') || '', 10);
    if (Number.isFinite(n)) return n;
  } catch (e) {}
  return null;
}

const state = {
  token: sessionStorage.getItem('lxl_token_tab') || localStorage.getItem('lxl_token') || null,
  user: null,
  adminView: savedAdminView(),
  driverView: savedDriverView(),
  unitDocsTarget: savedUnitDocsTarget(),
  driverDocsTarget: savedDriverDocsTarget(),
  yardFilter: 'all', // all | yard | road
  dispatchDriverId: savedDispatchDriverId(),
  driversCache: [],
  map: null,
  mapMarkers: [],
  expandedLoads: {},
  expandedPaperwork: {},
  // Per-driver folder navigation (owner, 2026-11-19): Loads, Documents
  // and Payroll open to a list of driver folders; null = the folder
  // list, a driver id (or 'unassigned' on Loads) = that driver's page.
  loadsFolder: null,
  docsFolder: null,
  payrollFolder: null,
  payrollStatementDraft: null,
};
let timers = [];

function clearTimers() { timers.forEach(clearInterval); timers = []; }
function addTimer(fn, ms) { const id = setInterval(fn, ms); timers.push(id); return id; }

function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMoney(cents) {
  if (cents === null || cents === undefined || cents === '') return '—';
  return '$' + (Number(cents) / 100).toFixed(2);
}
function fmtDate(s) {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d) ? esc(s) : d.toLocaleString();
}
function fmtDateOnly(s) {
  if (!s) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
  const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(s);
  return isNaN(d) ? esc(s) : d.toLocaleDateString();
}
/* Load route cell: warehouse names (when set) on the bold line, street
   addresses below. Falls back to plain addresses for older loads. */
function routeCell(l) {
  const wh = [l.pickupWarehouse, l.deliveryWarehouse].filter(Boolean).join(' → ');
  const addr = esc(l.pickupLocation) + ' → ' + esc(l.deliveryLocation);
  return wh ? '<strong>' + esc(wh) + '</strong><br><span class="muted small">' + addr + '</span>' : addr;
}
/* One-line route for summary cards: warehouse names when set, else addresses. */
function routeLine(l) {
  return esc(l.pickupWarehouse || l.pickupLocation) + ' → ' + esc(l.deliveryWarehouse || l.deliveryLocation);
}
function dollarsToCents(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Math.round(parseFloat(v) * 100);
  return isNaN(n) ? null : n;
}

/* ---------- toast / banner ---------- */
let toastTimer = null;
function toast(msg, kind) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'show' + (kind ? ' ' + kind : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 6000);
}
function showError(e) { toast(e && e.message ? e.message : 'Something went wrong.', 'error'); }

/* ---------- in-page confirm / password dialogs ---------- */
/* Native window.confirm() / window.prompt() are silently swallowed in
   some embedded browsers / in-app webviews (they return at once,
   showing nothing), which made confirm-guarded buttons look dead.
   These helpers render the same docs-modal pattern as the Relay ID
   modal — it renders in every client. confirmModal resolves true when
   the user confirms, false on cancel / ✕ / backdrop click.
   passwordModal resolves the typed password, or null on cancel; the
   length + match checks keep the old prompt flow's toast messages and
   leave the dialog open so the admin can fix a typo. */
function confirmModal(opts) {
  return new Promise((resolve) => {
    const old = document.getElementById('confirmModal');
    if (old) old.remove();
    const modal = document.createElement('div');
    modal.id = 'confirmModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal" style="max-width:440px"><div class="docs-modal-head"><strong>' + esc(opts.title || 'Are you sure?') + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="confirmModalClose" type="button">✕</button></div>' +
      '<p class="small">' + esc(opts.message || '').replace(/\n/g, '<br>') + '</p>' +
      '<div class="form-actions"><button class="btn ' + (opts.danger ? 'btn-danger' : 'btn-blue') + '" id="confirmModalYes" type="button">' + esc(opts.confirmLabel || 'Confirm') + '</button>' +
      '<button class="btn btn-ghost" id="confirmModalNo" type="button">' + esc(opts.cancelLabel || 'Cancel') + '</button></div></div>';
    document.body.appendChild(modal);
    const done = (v) => { modal.remove(); resolve(v); };
    document.getElementById('confirmModalClose').addEventListener('click', () => done(false));
    document.getElementById('confirmModalNo').addEventListener('click', () => done(false));
    document.getElementById('confirmModalYes').addEventListener('click', () => done(true));
    modal.addEventListener('click', (e) => { if (e.target === modal) done(false); });
  });
}

function passwordModal(name) {
  return new Promise((resolve) => {
    const old = document.getElementById('passwordModal');
    if (old) old.remove();
    const modal = document.createElement('div');
    modal.id = 'passwordModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal" style="max-width:440px"><div class="docs-modal-head"><strong>Reset password — ' + esc(name) + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="passwordModalClose" type="button">✕</button></div>' +
      '<div class="field"><label for="passwordModalInput">New password (at least 8 characters)</label>' +
      '<input id="passwordModalInput" type="password" autocomplete="new-password"></div>' +
      '<div class="field"><label for="passwordModalInput2">Type the new password again to confirm</label>' +
      '<input id="passwordModalInput2" type="password" autocomplete="new-password"></div>' +
      '<div class="form-actions"><button class="btn btn-blue" id="passwordModalSave" type="button">Reset password</button>' +
      '<button class="btn btn-ghost" id="passwordModalCancel" type="button">Cancel</button></div></div>';
    document.body.appendChild(modal);
    const done = (v) => { modal.remove(); resolve(v); };
    document.getElementById('passwordModalClose').addEventListener('click', () => done(null));
    document.getElementById('passwordModalCancel').addEventListener('click', () => done(null));
    modal.addEventListener('click', (e) => { if (e.target === modal) done(null); });
    const input = document.getElementById('passwordModalInput');
    input.focus();
    document.getElementById('passwordModalSave').addEventListener('click', () => {
      const pw = input.value;
      if (pw.length < 8) { toast('Password must be at least 8 characters.', 'error'); return; }
      if (document.getElementById('passwordModalInput2').value !== pw) { toast('Passwords do not match.', 'error'); return; }
      done(pw);
    });
  });
}

/* ---------- API ---------- */
async function api(path, opts) {
  opts = opts || {};
  const headers = Object.assign({}, opts.headers || {});
  if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
  const isForm = opts.body instanceof FormData;
  if (!isForm) headers['Content-Type'] = 'application/json';
  // A hung request must not leave a view on Loading… forever
  // (Cash Flow Prev week, 2026-12-22): abort after 30s, caller shows
  // an error with retry.
  let res;
  const ctrl = typeof AbortController !== 'undefined' && !opts.signal ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), opts.timeoutMs || 30000) : null;
  try {
    res = await fetch(path, Object.assign({}, opts, { headers, signal: opts.signal || (ctrl && ctrl.signal) }));
  } catch (e) {
    if (timer) clearTimeout(timer);
    if (e && e.name === 'AbortError') throw new Error('That took too long — check your connection and try again.');
    throw e;
  }
  if (timer) clearTimeout(timer);
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.indexOf('application/json') !== -1) data = await res.json().catch(() => null);
  if (res.status === 401) {
    signOutLocal();
    // A failed sign-in must say so: the server's own message tells the
    // user the credentials were wrong. Every other 401 is an expired
    // session. (Before this, a wrong password also showed "Session
    // expired", which sent the owner in circles on his iPad.)
    const isLogin = path === '/api/auth/login';
    throw new Error(isLogin
      ? ((data && data.error) || 'Invalid phone number, email or password')
      : 'Session expired — please sign in again.');
  }
  if (!res.ok) throw new Error((data && data.error) || ('Request failed (' + res.status + ')'));
  return data;
}

/* ---------- file downloads (Bearer token required — plain <a href> won't work) ---------- */
/* ---------- Chat wallpaper editor ---------- */
/* Pick a photo, preview it behind sample messages, zoom and drag to frame
   it, Fill vs Full picture, then Set. The framing is baked into a compressed
   JPEG, so the upload is small and the wallpaper shows up fast. If the photo
   cannot be drawn to a canvas (e.g. an exotic format), the original file is
   uploaded as before. onSet(blob) must return true on success. */
function openWallpaperEditor(file, onSet) {
  const objUrl = URL.createObjectURL(file);
  const overlay = document.createElement('div');
  overlay.className = 'wp-editor-overlay';
  overlay.innerHTML =
    '<div class="wp-editor">' +
      '<div class="wp-editor-head"><strong>Chat wallpaper</strong>' +
      '<button type="button" class="chat-wp-btn" data-wp="cancel">✕ Close</button></div>' +
      '<div class="wp-frame">' +
        '<img class="wp-img" alt="">' +
        '<div class="wp-dim"></div>' +
        '<div class="wp-sample">' +
          '<div class="msg"><div class="wp-sender">Dispatch</div>On my way to the pickup 👍<div class="meta">Dispatch · 9:41 AM</div></div>' +
          '<div class="msg mine">Copy that, rolling now<div class="meta">You · 9:42 AM · ✓✓ Seen</div></div>' +
          '<div class="msg"><div class="wp-sender">Dispatch</div>Seal number when you are loaded<div class="meta">Dispatch · 9:43 AM</div></div>' +
        '</div>' +
      '</div>' +
      '<p class="wp-hint">Drag the picture to move it. Use the slider to zoom.</p>' +
      '<div class="wp-controls">' +
        '<button type="button" class="chat-wp-btn" data-wp="zoomout" title="Zoom out">−</button>' +
        '<input type="range" class="wp-zoom" min="1" max="3" step="0.01" value="1">' +
        '<button type="button" class="chat-wp-btn" data-wp="zoomin" title="Zoom in">+</button>' +
        '<span class="wp-mode"><button type="button" class="chat-wp-btn on" data-wp="fill">Fill screen</button>' +
        '<button type="button" class="chat-wp-btn" data-wp="fit">Full picture</button></span>' +
        '<button type="button" class="chat-wp-btn" data-wp="resetview">Reset view</button>' +
      '</div>' +
      '<div class="wp-actions">' +
        '<button type="button" class="chat-wp-btn" data-wp="cancel">Cancel</button>' +
        '<button type="button" class="btn wp-set" data-wp="set">Set wallpaper</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(overlay);
  const frame = overlay.querySelector('.wp-frame');
  const img = overlay.querySelector('.wp-img');
  const slider = overlay.querySelector('.wp-zoom');
  let mode = 'fill';
  let zoom = 1;
  let cx = 0;
  let cy = 0;
  let iw = 0;
  let ih = 0;
  const close = () => { URL.revokeObjectURL(objUrl); overlay.remove(); };
  const layout = () => {
    if (!iw) return;
    const fw = frame.clientWidth;
    const fh = frame.clientHeight;
    const base = mode === 'fill' ? Math.max(fw / iw, fh / ih) : Math.min(fw / iw, fh / ih);
    const dw = iw * base * zoom;
    const dh = ih * base * zoom;
    if (mode === 'fill') {
      cx = Math.max(-(dw - fw) / 2, Math.min((dw - fw) / 2, cx));
      cy = Math.max(-(dh - fh) / 2, Math.min((dh - fh) / 2, cy));
    } else {
      cx = Math.max(-fw / 2, Math.min(fw / 2, cx));
      cy = Math.max(-fh / 2, Math.min(fh / 2, cy));
    }
    img.style.width = dw + 'px';
    img.style.height = dh + 'px';
    img.style.left = ((fw - dw) / 2 + cx) + 'px';
    img.style.top = ((fh - dh) / 2 + cy) + 'px';
  };
  img.addEventListener('load', () => { iw = img.naturalWidth; ih = img.naturalHeight; layout(); });
  img.addEventListener('error', async () => {
    /* The browser cannot draw this photo — fall back to uploading it as-is. */
    const ok = await onSet(file);
    close();
    if (!ok) return;
  });
  img.src = objUrl;
  let drag = null;
  frame.addEventListener('pointerdown', (e) => {
    drag = { x: e.clientX, y: e.clientY, cx, cy };
    frame.setPointerCapture(e.pointerId);
  });
  frame.addEventListener('pointermove', (e) => {
    if (!drag) return;
    cx = drag.cx + (e.clientX - drag.x);
    cy = drag.cy + (e.clientY - drag.y);
    layout();
  });
  const endDrag = () => { drag = null; };
  frame.addEventListener('pointerup', endDrag);
  frame.addEventListener('pointercancel', endDrag);
  slider.addEventListener('input', () => { zoom = parseFloat(slider.value); layout(); });
  overlay.querySelectorAll('[data-wp]').forEach(btn => btn.addEventListener('click', async () => {
    const act = btn.dataset.wp;
    if (act === 'cancel') { close(); return; }
    if (act === 'zoomin') { zoom = Math.min(3, zoom + 0.25); slider.value = zoom; layout(); return; }
    if (act === 'zoomout') { zoom = Math.max(1, zoom - 0.25); slider.value = zoom; layout(); return; }
    if (act === 'fill' || act === 'fit') {
      mode = act;
      zoom = 1; slider.value = 1; cx = 0; cy = 0;
      overlay.querySelector('[data-wp="fill"]').classList.toggle('on', mode === 'fill');
      overlay.querySelector('[data-wp="fit"]').classList.toggle('on', mode === 'fit');
      layout();
      return;
    }
    if (act === 'resetview') { zoom = 1; slider.value = 1; cx = 0; cy = 0; layout(); return; }
    if (act === 'set') {
      btn.disabled = true;
      btn.textContent = 'Setting…';
      try {
        const fw = frame.clientWidth;
        const fh = frame.clientHeight;
        const k = Math.min(2, 1600 / fw);
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(fw * k);
        canvas.height = Math.round(fh * k);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#04070d';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const dw = parseFloat(img.style.width) * k;
        const dh = parseFloat(img.style.height) * k;
        ctx.drawImage(img, parseFloat(img.style.left) * k, parseFloat(img.style.top) * k, dw, dh);
        const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.88));
        const ok = blob ? await onSet(blob) : await onSet(file);
        if (ok) close();
      } finally {
        btn.disabled = false;
        btn.textContent = 'Set wallpaper';
      }
    }
  }));
}

/* ---------- Unit (equipment) documents: expiry + status ---------- */
const EQUIP_DOC_LABELS = {
  cab_card: 'Cab Card', insurance: 'Insurance',
  annual_inspection: 'Annual Inspection', ifta: 'IFTA License', title: 'Title',
  permit: 'Permit',
  permit_nm: 'New Mexico Permit', permit_ky: 'Kentucky Permit',
  permit_ct: 'Connecticut Permit', permit_ny_hut: 'NY HUT Permit',
  other: 'Other',
};
const EQUIP_DOC_TYPES_ALL = Object.keys(EQUIP_DOC_LABELS);
const EQUIP_DOC_CORE = ['cab_card', 'insurance', 'annual_inspection', 'ifta', 'permit_nm', 'permit_ky', 'permit_ct', 'permit_ny_hut'];
// Truck-only types (owner's rules): IFTA and the state permits belong to
// the truck; trailers never get tiles or upload options for them.
const EQUIP_DOC_TRUCK_ONLY = ['ifta', 'permit_nm', 'permit_ky', 'permit_ct', 'permit_ny_hut'];
// Trailers have NO IFTA license (owner's rule, 2026-11-15) — IFTA is the
// truck's. Trailer tiles: cab card, insurance, annual inspection only.
const EQUIP_DOC_CORE_TRAILER = ['cab_card', 'insurance', 'annual_inspection'];

/* Status for an expiry date (YYYY-MM-DD), judged on the viewer's local
   calendar day: Expired / Expires today / Expires in N days (red up to a
   week, amber up to a month) / Active / no expiry on file. */
function equipDocStatus(expiryDate) {
  if (!expiryDate) return { key: 'none', label: 'No expiry date', cls: 'grey' };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryDate);
  if (!m) return { key: 'none', label: 'No expiry date', cls: 'grey' };
  const exp = new Date(+m[1], +m[2] - 1, +m[3]);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((exp - today) / 86400000);
  if (days < 0) return { key: 'expired', label: 'Expired', cls: 'red', days };
  if (days === 0) return { key: 'soon', label: 'Expires today', cls: 'red', days };
  if (days <= 7) return { key: 'soon', label: 'Expires in ' + days + (days === 1 ? ' day' : ' days'), cls: 'red', days };
  if (days <= 30) return { key: 'soon', label: 'Expires in ' + days + ' days', cls: 'amber', days };
  return { key: 'active', label: 'Active', cls: 'green', days };
}

function fmtExpiry(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '');
  if (!m) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return months[+m[2] - 1] + ' ' + (+m[3]) + ', ' + m[1];
}

/* ---------- Unit documents page (per truck / trailer) ----------
   Opened from the Documents button on a Trucks & Trailers card — its
   OWN page, nothing to do with the load Documents (BOLs). Tiles for the
   core papers (cab card, insurance, annual inspection, IFTA,
   registration) plus anything else on file. The server reads the issue
   and expiry dates off the upload by itself; the tiles show the dates
   with a live status: green Active, yellow expiring, red Expired. */
async function viewUnitDocuments(main) {
  const target = state.unitDocsTarget;
  if (!target) { renderAdminView('equipment'); return; }
  const [trucks, trailers, docs] = await Promise.all([
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/trailers').catch(() => []),
    api('/api/admin/equipment-documents?unitType=' + target.type + '&unitId=' + target.id).catch(() => []),
  ]);
  const unit = (target.type === 'truck' ? (trucks || []) : (trailers || [])).find(u => u.id === target.id);
  if (!unit) { toast('That unit no longer exists.', 'err'); renderAdminView('equipment'); return; }
  const list = Array.isArray(docs) ? docs : [];
  const desc = target.type === 'truck'
    ? [unit.year, unit.make, unit.model].filter(Boolean).join(' ')
    : (unit.make ? [unit.year, unit.make, unit.model].filter(Boolean).join(' ') : [unit.year, unit.kind].filter(Boolean).join(' '));
  const byType = new Map();
  for (const d of list) {
    if (!byType.has(d.docType)) byType.set(d.docType, []);
    byType.get(d.docType).push(d);
  }
  let nActive = 0, nSoon = 0, nExpired = 0;
  for (const d of list) {
    const st = equipDocStatus(d.expiryDate);
    if (st.key === 'active') nActive++;
    else if (st.key === 'soon') nSoon++;
    else if (st.key === 'expired') nExpired++;
  }
  const CORE = target.type === 'trailer' ? EQUIP_DOC_CORE_TRAILER : EQUIP_DOC_CORE;
  const nMissing = CORE.filter(t => !byType.has(t)).length;
  const countdown = (d) => {
    const st = equipDocStatus(d.expiryDate);
    if (st.key === 'expired') return 'Expired ' + fmtExpiry(d.expiryDate);
    if (st.key === 'soon' || st.key === 'active') return st.days + (st.days === 1 ? ' day' : ' days') + ' left · expires ' + fmtExpiry(d.expiryDate);
    return 'No expiry date — add it below';
  };
  const tileHtml = (d) => {
    const st = equipDocStatus(d.expiryDate);
    return '<div class="ud-tile ' + st.cls + '">' +
      '<div class="ud-tile-top"><span class="ud-tile-name">' + esc(EQUIP_DOC_LABELS[d.docType] || d.docType) + '</span>' +
      '<span class="doc-pill ' + st.cls + '">' + st.label + '</span></div>' +
      '<div class="ud-file">' + esc(d.filename || '') + (d.note ? ' · ' + esc(d.note) : '') + '</div>' +
      '<div class="ud-count">' + countdown(d) + '</div>' +
      '<div class="ud-dates">' +
      '<label>Issued<input type="date" data-issued-input="' + d.id + '" value="' + esc(d.issuedDate || '') + '"></label>' +
      '<label>Expires<input type="date" data-exp-input="' + d.id + '" value="' + esc(d.expiryDate || '') + '"></label></div>' +
      (d.docType === 'cab_card' ? '<div class="ud-plate">Plate <strong>' + esc(unit.plate || '— not read yet') + '</strong></div>' : '') +
      '<div class="ud-acts"><button class="btn btn-ghost btn-sm" type="button" data-unit-doc-view="' + d.id + '">View</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-tile-pick="' + d.docType + '">Replace</button>' +
      '<button class="btn btn-danger btn-sm" type="button" data-unit-doc-del="' + d.id + '">Delete</button></div></div>';
  };
  const missingTile = (t) =>
    '<div class="ud-tile missing"><div class="ud-tile-top"><span class="ud-tile-name">' + EQUIP_DOC_LABELS[t] + '</span>' +
    '<span class="doc-pill grey">Missing</span></div>' +
    '<div class="ud-count">Not uploaded yet</div>' +
    '<div class="ud-acts"><button class="btn btn-sm" type="button" data-tile-pick="' + t + '">Upload</button></div></div>';
  const coreTiles = CORE.map(t => {
    const ds = byType.get(t) || [];
    return ds.length ? ds.map(tileHtml).join('') : missingTile(t);
  }).join('');
  const extraTiles = list.filter(d => !CORE.includes(d.docType)).map(tileHtml).join('');
  main.innerHTML = '<button class="btn btn-ghost btn-sm" id="udBack" type="button">← Trucks &amp; Trailers</button>' +
    '<div class="rc-head"><h1>Documents — ' + esc(unit.unitNumber) + '</h1>' +
    (unit.yardStatus === 'road' ? '<span class="pill blue">On the Road</span>' : '<span class="pill green">In the Yard</span>') + '</div>' +
    '<p class="muted">' + esc((target.type === 'truck' ? 'Truck' : 'Trailer') + (desc ? ' · ' + desc : '') + (unit.driverName ? ' · Driver: ' + unit.driverName : '')) + '</p>' +
    '<div class="ud-summary">' +
    '<span class="doc-pill green">' + nActive + ' Active</span>' +
    '<span class="doc-pill amber">' + nSoon + ' Expiring</span>' +
    '<span class="doc-pill red">' + nExpired + ' Expired</span>' +
    '<span class="doc-pill grey">' + nMissing + ' Missing</span></div>' +
    '<p class="small muted">Upload a photo or scan of a paper and the dates are read off it automatically — check them on the tile and fix any date with the date boxes.</p>' +
    '<div class="ud-grid">' + coreTiles + extraTiles + '</div>' +
    '<div class="card"><h3>Add another document</h3>' +
    '<form class="unit-doc-form" id="udAddForm">' +
    '<div class="field"><label>Document type</label><select name="docType">' +
    EQUIP_DOC_TYPES_ALL.filter(t => target.type !== 'trailer' || !EQUIP_DOC_TRUCK_ONLY.includes(t)).map(t => '<option value="' + t + '">' + EQUIP_DOC_LABELS[t] + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>File *</label><input type="file" name="file" required></div>' +
    '<div class="field"><label>Note</label><input name="note"></div>' +
    '<button class="btn btn-sm" type="submit">Upload</button></form></div>' +
    '<input type="file" id="udTileFile" hidden>';
  document.getElementById('udBack').addEventListener('click', () => renderAdminView('equipment'));
  const uploadFor = async (docType, file) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    fd.append('unitType', target.type);
    fd.append('unitId', String(target.id));
    fd.append('docType', docType);
    try {
      const r = await api('/api/admin/equipment-documents', { method: 'POST', body: fd });
      const label = EQUIP_DOC_LABELS[docType] || docType;
      if (r && r.vehicle && r.vehicle.filled && r.vehicle.filled.length) {
        toast('Cab card read: ' + ([r.vehicle.year, r.vehicle.make, r.vehicle.model].filter(Boolean).join(' ') || 'vehicle details') + ' — now shown under the unit number.', 'ok');
      }
      if (r && r.detected && (r.detected.expiryDate || r.detected.issuedDate)) {
        toast(label + ' saved — dates read automatically' +
          (r.detected.issuedDate ? ' · issued ' + fmtExpiry(r.detected.issuedDate) : '') +
          (r.detected.expiryDate ? ' · expires ' + fmtExpiry(r.detected.expiryDate) : '') + '.', 'ok');
      } else {
        toast(label + ' saved — no dates found on it; add them on the tile.', 'ok');
      }
      renderAdminView('unitDocs');
    } catch (err) { showError(err); }
  };
  const tileFile = document.getElementById('udTileFile');
  let pendingType = null;
  main.querySelectorAll('[data-tile-pick]').forEach(b => b.addEventListener('click', () => {
    pendingType = b.dataset.tilePick;
    tileFile.value = '';
    tileFile.click();
  }));
  tileFile.addEventListener('change', () => {
    if (pendingType && tileFile.files && tileFile.files[0]) uploadFor(pendingType, tileFile.files[0]);
    pendingType = null;
  });
  main.querySelectorAll('[data-unit-doc-view]').forEach(b => b.addEventListener('click', () => {
    const d = list.find(x => String(x.id) === b.dataset.unitDocView);
    if (d) downloadFile(d.url, d.filename, true, d.mimeType);
  }));
  main.querySelectorAll('[data-unit-doc-del]').forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Delete document', message: 'Delete this document?', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/equipment-documents/' + b.dataset.unitDocDel, { method: 'DELETE' });
      toast('Document deleted.', 'ok');
      renderAdminView('unitDocs');
    } catch (err) { showError(err); }
  }));
  const patchDate = async (id, body) => {
    try {
      await api('/api/admin/equipment-documents/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      toast('Date saved.', 'ok');
      renderAdminView('unitDocs');
    } catch (err) { showError(err); }
  };
  main.querySelectorAll('[data-exp-input]').forEach(inp => inp.addEventListener('change', () =>
    patchDate(inp.dataset.expInput, { expiryDate: inp.value || null })));
  main.querySelectorAll('[data-issued-input]').forEach(inp => inp.addEventListener('change', () =>
    patchDate(inp.dataset.issuedInput, { issuedDate: inp.value || null })));
  document.getElementById('udAddForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const file = form.file.files && form.file.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    fd.append('unitType', target.type);
    fd.append('unitId', String(target.id));
    fd.append('docType', form.docType.value);
    if (form.note.value) fd.append('note', form.note.value);
    try {
      const r = await api('/api/admin/equipment-documents', { method: 'POST', body: fd });
      const label = EQUIP_DOC_LABELS[form.docType.value] || 'Document';
      if (r && r.detected && r.detected.expiryDate) toast(label + ' saved — expires ' + fmtExpiry(r.detected.expiryDate) + ' (read automatically).', 'ok');
      else toast(label + ' saved.', 'ok');
      renderAdminView('unitDocs');
    } catch (err) { showError(err); }
  });
}

async function downloadFile(url, filename, view, mimeType) {
  try {
    if (!view) {
      // Download must end in a native browser save of the server's
      // attachment response. The fetch → blob → synthetic-click route
      // further down silently fails to save in some browsers (Safari
      // drops programmatic blob downloads) even though the identical
      // fetch succeeds for View — the owner hit exactly that on every
      // rate confirmation. File auth is a Bearer header a plain
      // navigation cannot send, so mint a one-time, file-bound
      // download link and navigate to it instead. Any failure falls
      // back to the blob route below.
      const m = /\/files\/(\d+)/.exec(String(url));
      if (m) {
        try {
          const r = await api('/files/' + m[1] + '/download-token', { method: 'POST' });
          if (r && r.downloadUrl) {
            const a = document.createElement('a');
            a.href = r.downloadUrl;
            document.body.appendChild(a);
            a.click();
            a.remove();
            return;
          }
        } catch { /* fall back to the blob download below */ }
      }
    }
    const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + state.token } });
    if (res.status === 401) { signOutLocal(); throw new Error('Session expired — please sign in again.'); }
    if (!res.ok) throw new Error('Download failed (' + res.status + ')');
    // Give the blob an explicit type from the filename extension. A blob
    // built from a generic (octet-stream) response opens as a download
    // instead of rendering inline — that is why View used to download.
    const ext = String(filename || '').split('.').pop().toLowerCase();
    const extType = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', txt: 'text/plain' }[ext];
    const type = extType || mimeType || res.headers.get('content-type') || 'application/octet-stream';
    const blob = new Blob([await res.arrayBuffer()], { type });
    const objUrl = URL.createObjectURL(blob);
    if (view) {
      window.open(objUrl, '_blank');
    } else {
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename || 'file';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    setTimeout(() => URL.revokeObjectURL(objUrl), 60000);
  } catch (e) { showError(e); }
}
window.viewFile = function (url, filename, mimeType) { downloadFile(url, filename, true, mimeType); };
window.downloadFileAction = function (url, filename, mimeType) { downloadFile(url, filename, false, mimeType); };

/* ---------- auth ---------- */
function isDispatcherUser(u) { return !!(u && u.role === 'admin' && !u.isMainAdmin && (u.adminKind || 'dispatcher') === 'dispatcher'); }
function signOutLocal() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('lxl_token');
  try { sessionStorage.removeItem('lxl_token_tab'); sessionStorage.removeItem('lxl_tab_alive'); } catch (e) {}
  dispatchHeartbeatStarted = false;
  clearTimers();
}
/* OS browser notifications for dispatcher idle (owner 2026-12-27):
   in-portal popups are invisible while another tab/app is in front,
   so idle 10/20/30 also fire a real OS notification. Clicking it
   focuses the portal tab. Permission is asked once via a button on
   the checked-in popup (browsers need a user gesture); the existing
   top banner keeps asking on later loads until granted. */
let dispatcherOsNotifs = [];
function dispatcherOsNotify(title, body, tag) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const n = new Notification(title, {
      body: body || '', tag: tag || 'lxl-dispatcher-idle',
      icon: 'assets/logo.png', renotify: true, requireInteraction: true,
    });
    dispatcherOsNotifs.push(n);
    n.onclick = () => { try { window.focus(); } catch (e) {} n.close(); };
  } catch (e) { /* OS notifications are best-effort */ }
}
function closeDispatcherOsNotifs() {
  dispatcherOsNotifs.forEach((n) => { try { n.close(); } catch (e) {} });
  dispatcherOsNotifs = [];
}
function showDispatcherPopup(title, body, btnLabel, onOk, opts) {
  const old = document.getElementById('dispatcherPopup'); if (old) old.remove();
  const modal = document.createElement('div');
  modal.id = 'dispatcherPopup';
  modal.className = 'docs-modal-backdrop';
  // On the checked-in popup, offer turning on OS idle alerts once.
  let notifHtml = '';
  if (opts && opts.askNotifPermission && 'Notification' in window) {
    if (Notification.permission === 'default') {
      notifHtml = '<p style="font-size:14px;line-height:1.5;color:#cbd5e1">Turn on browser notifications so idle alerts reach you even when another tab is in front.</p>' +
        '<button class="btn btn-ghost w100" id="dispatcherNotifOn" type="button" style="margin-bottom:10px">🔔 Turn on idle alerts</button>';
    } else if (Notification.permission === 'denied') {
      notifHtml = '<p style="font-size:14px;line-height:1.5;color:#fca5a5">Browser notifications are blocked — click the lock icon in the address bar and set Notifications to Allow, or idle alerts will not reach you on other tabs.</p>';
    }
  }
  modal.innerHTML = '<div class="docs-modal" style="max-width:440px;text-align:center;padding:28px">' +
    '<div style="font-size:22px;font-weight:800;color:#d4af37;margin-bottom:10px">' + esc(title) + '</div>' +
    '<p style="font-size:16px;line-height:1.5">' + esc(body) + '</p>' + notifHtml +
    '<button class="btn w100" id="dispatcherPopupOk" type="button">' + esc(btnLabel || 'OK') + '</button></div>';
  document.body.appendChild(modal);
  const notifBtn = document.getElementById('dispatcherNotifOn');
  if (notifBtn) notifBtn.addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch (e) {}
    if (Notification.permission === 'granted') {
      notifBtn.textContent = '✅ Idle alerts on';
      notifBtn.disabled = true;
      dispatcherOsNotify('LXL Portal', 'Idle alerts are on — you will get a pop-up at 10 and 20 minutes idle, even on another tab.', 'lxl-dispatcher-notif-on');
      if (typeof removeNotifBanner === 'function') removeNotifBanner();
    } else {
      notifBtn.textContent = 'Notifications blocked — allow them via the lock icon in the address bar';
    }
  });
  document.getElementById('dispatcherPopupOk').addEventListener('click', () => { modal.remove(); if (onOk) onOk(); });
}
async function signOut() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) { /* token may already be gone */ }
  signOutLocal();
  boot();
}
function saveSession(user, token) {
  state.token = token;
  state.user = user;
  if (isDispatcherUser(user)) {
    // Dispatcher session lives ONLY in this tab (owner 2026-12-27):
    // sessionStorage survives refresh, dies when tab/browser closes,
    // so reopening the portal forces a fresh login + check-in.
    localStorage.removeItem('lxl_token');
    try { sessionStorage.setItem('lxl_token_tab', token); sessionStorage.setItem('lxl_tab_alive', token); } catch (e) {}
  } else {
    localStorage.setItem('lxl_token', token);
  }
}

async function boot() {
  clearTimers();
  document.body.classList.remove('rc-bg');
  removeRcBgLayer();
  document.body.classList.remove('dash-bg');
  removeDashBgLayer();
  document.body.classList.remove('docs-bg');
  removeDocsBgLayer();
  document.body.classList.remove('loc-bg');
  removeLocBgLayer();
  document.body.classList.remove('loads-bg');
  removeLoadsBgLayer();
  document.body.classList.remove('trucks-bg');
  removeTrucksBgLayer();
  document.body.classList.remove('drivers-bg');
  removeDriversBgLayer();
  document.body.classList.remove('admins-bg');
  removeAdminsBgLayer();
  document.body.classList.remove('requests-bg');
  removeRequestsBgLayer();
  document.body.classList.remove('maintenance-bg');
  removeMaintenanceBgLayer();
  document.body.classList.remove('cashflow-bg');
  removeCashflowBgLayer();
  document.body.classList.remove('chat-bg');
  removeChatBgLayer();
  const app = document.getElementById('app');
  app.innerHTML = '<div class="page"><p class="muted">Loading…</p></div>';
  // If we already have a token, try to resume the session.
  if (state.token) {
    try {
      const me = await api('/api/me');
      state.user = me;
      if (isDispatcherUser(me)) {
        let tabAlive = null;
        try { tabAlive = sessionStorage.getItem('lxl_tab_alive'); } catch (e) {}
        if (tabAlive !== state.token) {
          // Tab was closed / new tab: auto log out, force fresh login.
          try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) {}
          signOutLocal();
        } else { enterShell(); return; }
      } else { enterShell(); return; }
    } catch (e) {
      signOutLocal(); // bad/expired token — fall through to sign-in
    }
  }
  try {
    const setup = await fetch('/api/setup/status').then(r => r.json());
    let demo = { demoAvailable: false, demoDriverName: null };
    try { demo = await fetch('/api/demo/info').then(r => r.json()); } catch (e) { /* demo info is optional */ }
    if (setup.needsSetup) renderSetup();
    else renderSignin(demo);
  } catch (e) {
    app.innerHTML = '<div class="auth-wrap"><div class="auth-card">' +
      '<h1>Lubana Xpress LLC</h1><p>Could not reach the server. Make sure the LXL server is running, then try again.</p>' +
      '<p class="muted small">' + esc(e.message) + '</p>' +
      '<button class="btn" onclick="boot()">Retry</button></div></div>';
  }
}
window.boot = boot;

function authHeader(title) {
  return '<div class="logo-row"><img src="assets/logo.png" alt="LXL logo"><span class="brand">Lubana Xpress LLC</span></div>' +
    '<h1>' + esc(title) + '</h1>';
}

function renderSetup() {
  const app = document.getElementById('app');
  app.innerHTML = '<div class="auth-wrap"><div class="auth-card">' + authHeader('First-run setup') +
    '<p class="muted">No admin account exists yet. Create the first admin account to get started.</p>' +
    '<form id="setupForm">' +
    '<div class="field"><label for="su-name">Your name</label><input id="su-name" required autocomplete="name"></div>' +
    '<div class="field"><label for="su-email">Email</label><input id="su-email" type="email" required autocomplete="email"></div>' +
    '<div class="field"><label for="su-pass">Password (min 8 characters)</label><input id="su-pass" type="password" required minlength="8" autocomplete="new-password"></div>' +
    '<button class="btn w100" type="submit">Create admin account</button>' +
    '</form></div></div>';
  document.getElementById('setupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const data = await api('/api/setup/admin', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('su-name').value.trim(),
          email: document.getElementById('su-email').value.trim(),
          password: document.getElementById('su-pass').value,
        }),
      });
      saveSession(data.user, data.token);
      toast('Admin account created. Welcome, ' + data.user.name + '!', 'ok');
      enterShell();
    } catch (err) { showError(err); btn.disabled = false; }
  });
}

function renderSignin(demo) {
  const app = document.getElementById('app');
  let demoHtml = '';
  if (demo && demo.demoAvailable) {
    demoHtml = '<div class="demo-sep">— or —</div>' +
      '<button class="btn btn-ghost w100" id="demoBtn" type="button">Try the demo' +
      (demo.demoDriverName ? ' — ' + esc(demo.demoDriverName) : '') + '</button>';
  }
  app.innerHTML = '<div class="auth-wrap"><div class="auth-card">' + authHeader('Sign in') +
    '<form id="loginForm">' +
    '<div class="field"><label for="li-id">Phone number or email</label>' +
    '<input id="li-id" required autocomplete="username" placeholder="Phone number or email"></div>' +
    '<div class="field"><label for="li-pass">Password</label><input id="li-pass" type="password" required autocomplete="current-password"></div>' +
    '<button class="btn w100" type="submit">Sign in</button>' +
    '</form>' + demoHtml + '</div></div>';
  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: document.getElementById('li-id').value.trim(),
          password: document.getElementById('li-pass').value,
        }),
      });
      saveSession(data.user, data.token);
      enterShell();
      if (isDispatcherUser(data.user)) {
        showDispatcherPopup('✅ Checked in — you\'re at work',
          'Shift 8 AM–6 PM ET. Closing this tab logs you out and checks you out. Portal in front = active. Portal not in front for 30 minutes = auto check-out.',
          'OK', null, { askNotifPermission: true });
      }
    } catch (err) { showError(err); btn.disabled = false; }
  });
  const demoBtn = document.getElementById('demoBtn');
  if (demoBtn) demoBtn.addEventListener('click', async () => {
    demoBtn.disabled = true;
    try {
      const data = await api('/api/demo/enter', { method: 'POST', body: JSON.stringify({ role: 'driver' }) });
      saveSession(data.user, data.token);
      toast('Signed in as demo driver.', 'ok');
      enterShell();
    } catch (err) { showError(err); demoBtn.disabled = false; }
  });
}

function enterShell() {
  clearTimers();
  if (!state.user) return boot();
  if (state.user.role === 'admin') renderAdminShell();
  else renderDriverShell();
}

const BELL_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="#e8eef7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';

function topbar() {
  const bell = state.user && state.user.role === 'admin'
    ? '<span class="bell-wrap"><button class="bell-btn" id="bellBtn" type="button" aria-label="Notifications" title="Notifications">' + BELL_SVG + '<span class="bell-badge" id="bellBadge" hidden></span></button>' +
      '<span class="bell-panel" id="bellPanel" hidden></span></span>'
    : '';
  return '<header class="topbar">' +
    '<img class="logo" src="assets/logo.png" alt="LXL logo">' +
    '<span class="brand">Lubana Xpress LLC</span>' +
    '<span class="spacer"></span>' + bell +
    '<span class="who">' + esc(state.user ? state.user.name : '') + (state.user ? ' · ' + esc(state.user.role) : '') + '</span>' +
    '<button class="btn btn-ghost btn-sm" onclick="signOut()">Sign out</button>' +
    '</header>';
}
window.signOut = signOut;

/* ================= ADMIN ================= */
const ADMIN_VIEWS = [
  ['dashboard', 'Dashboard'],
  ['drivers', 'Drivers'],
  ['admins', 'Admins / Dispatchers'],
  ['equipment', 'Trucks & Trailers'],
  ['loads', 'Loads'],
  ['loadboard', 'Load Board'],
  ['documents', 'Documents'],
  ['payroll', 'Payroll'],
  ['requests', 'Requests'],
  ['dispatch', 'Chat'],
  ['locations', 'Tracking'],
  ['ratecons', 'Rate Cons'],
  ['factoring', 'OTR Factoring'],
  ['maintenance', 'Maintenance'],
  ['cashflow', 'Cash Flow'],
];


/* AUTO dispatcher tracking heartbeat (owner 2026-12-27): no buttons.
   Login = checked in server-side; this reports presence every 60s.
   Idle definition (owner 2026-12-27): portal tab visible + window
   focused (in front) = ACTIVE, even with no mouse/keyboard. Idle
   only runs while another tab/app is in front (hidden/unfocused). */
let dispatchLastInteract = Date.now();
let dispatchHeartbeatStarted = false;
function startDispatcherHeartbeat() {
  if (dispatchHeartbeatStarted) return;
  if (!isDispatcherUser(state.user)) return;
  dispatchHeartbeatStarted = true;
  dispatchLastInteract = Date.now();
  let idleLogoutDone = false;
  let warned10 = false, warned20 = false;
  let idleSince = null; // when portal left the front; null while in front
  const inFront = () => document.visibilityState === 'visible' && document.hasFocus();
  // Scheduled idle alerts: setTimeouts armed when portal leaves the
  // front (hidden-tab intervals get throttled), interval below is a
  // backstop. warned flags stop duplicates between the two.
  let idleTimers = [];
  const clearIdleTimers = () => { idleTimers.forEach(clearTimeout); idleTimers = []; };
  const warnIdle = (mins) => {
    if (mins === 10 && !warned10) {
      warned10 = true;
      const body = "The portal has not been in front for 10 minutes. You'll be checked out and logged out at 30 minutes. Bring the portal to the front to stay checked in.";
      showDispatcherPopup('⚠️ Idle 10 minutes', body, "I'm back");
      dispatcherOsNotify('⚠️ LXL idle 10 minutes', body, 'lxl-dispatcher-idle-10');
    } else if (mins === 20 && !warned20) {
      warned20 = true;
      const body = "The portal has not been in front for 20 minutes — you'll be checked out and logged out in 10 minutes. Bring the portal to the front to stay checked in.";
      showDispatcherPopup('⚠️ Idle 20 minutes', body, "I'm back");
      dispatcherOsNotify('⚠️ LXL idle 20 minutes', body, 'lxl-dispatcher-idle-20');
    }
  };
  const armIdleTimers = () => {
    clearIdleTimers();
    if (!idleSince) return;
    const elapsed = Date.now() - idleSince;
    [[10, 10 * 60 * 1000], [20, 20 * 60 * 1000]].forEach(([mins, at]) => {
      if (elapsed < at) idleTimers.push(setTimeout(() => { if (!inFront()) warnIdle(mins); }, at - elapsed));
    });
    const logoutAt = 30 * 60 * 1000;
    if (elapsed < logoutAt) idleTimers.push(setTimeout(() => { if (!inFront()) idleLogout(); }, logoutAt - elapsed));
  };
  const resetIdle = () => {
    idleSince = null; warned10 = false; warned20 = false; dispatchLastInteract = Date.now();
    clearIdleTimers(); closeDispatcherOsNotifs();
  };
  const bump = () => { dispatchLastInteract = Date.now(); if (inFront() && idleSince) resetIdle(); };
  ['mousemove','mousedown','keydown','click','touchstart','scroll'].forEach((ev) => window.addEventListener(ev, bump, { passive: true }));
  const send = (closing) => {
    if (!state.token) return;
    const visible = document.visibilityState === 'visible';
    const focused = document.hasFocus();
    const body = JSON.stringify({ active: (visible && focused) || Date.now() - dispatchLastInteract < 90000, visible, focused, closing: !!closing, token: state.token });
    try {
      if (closing && navigator.sendBeacon) navigator.sendBeacon('/api/dispatcher-activity', new Blob([body], { type: 'application/json' }));
      else fetch('/api/dispatcher-activity', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token }, body, keepalive: true })
        .then((r) => { if (r.status === 401 && idleSince && Date.now() - idleSince >= 30 * 60 * 1000) idleLogout(); })
        .catch(() => {});
    } catch (e) {}
  };
  const onPresenceChange = () => {
    if (inFront()) {
      // Back in front: not idle. Reset timer + warnings, clear any
      // idle warning popup + OS notifications, tell server right away.
      resetIdle();
      const p = document.getElementById('dispatcherPopup');
      if (p && /Idle (10|20) minutes/.test(p.textContent)) p.remove();
    } else if (!idleSince) { idleSince = Date.now(); armIdleTimers(); }
    send(false);
  };
  document.addEventListener('visibilitychange', onPresenceChange);
  window.addEventListener('focus', onPresenceChange);
  window.addEventListener('blur', onPresenceChange);
  const idleLogout = async () => {
    if (idleLogoutDone) return;
    idleLogoutDone = true;
    clearIdleTimers();
    const body = "The portal was not in front for 30 minutes — you have been logged out and checked out. Log in again to check back in.";
    dispatcherOsNotify('⏰ LXL idle 30 minutes — checked out', body, 'lxl-dispatcher-idle-30');
    try { await api('/api/auth/logout', { method: 'POST', body: JSON.stringify({ reason: 'idle' }) }); } catch (e) {}
    signOutLocal();
    showDispatcherPopup('⏰ Idle 30 minutes — checked out', body,
      'OK — log in again', () => boot());
  };
  send(false);
  setInterval(() => send(false), 60000);
  setInterval(() => {
    if (inFront()) { if (idleSince) resetIdle(); else dispatchLastInteract = Date.now(); return; }
    if (!idleSince) { idleSince = Date.now(); armIdleTimers(); }
    const idleMs = Date.now() - idleSince;
    if (idleMs >= 30 * 60 * 1000) idleLogout();
    else if (idleMs >= 20 * 60 * 1000) warnIdle(20);
    else if (idleMs >= 10 * 60 * 1000) warnIdle(10);
  }, 15000);
  // Tab/browser close: beacon checkout + server invalidates token after
  // a short grace (refresh heartbeats again and cancels). No popup.
  window.addEventListener('pagehide', () => send(true));
}
function fmtMs(ms) { const m = Math.round((ms || 0) / 60000); return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm'; }
function fmtETClient(iso) { return iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }) + ' ET' : '—'; }
function dispatcherTrackingHtml(data) {
  if (!data || !Array.isArray(data.dispatchers)) return '<h2 style="color:#d4af37;margin-top:28px">Dispatcher auto tracking</h2><p class="empty">Tracking unavailable right now.</p>';
  const badge = (st) => st === 'active' ? '<span style="color:#4ade80">● Active</span>' : st === 'idle' ? '<span style="color:#facc15">● Idle</span>' : st === 'out' ? '<span style="color:#94a3b8">● Checked out</span>' : '<span style="color:#f87171">● Not checked in</span>';
  return '<h2 style="color:#d4af37;margin-top:28px">Dispatcher auto tracking</h2>' +
    '<p class="muted">Shift 8 AM–6 PM ET · login = checked in · portal in front = active · 30 min not in front = idle check-out · Alerts sent to owner on WhatsApp</p>' +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px">' +
    data.dispatchers.map((d) => '<div style="background:#0b1220;border:1px solid #1e3a8a;border-radius:12px;padding:16px">' +
      '<div style="font-size:18px;font-weight:700">' + esc(d.name) + '</div><div>' + badge(d.status) + '</div>' +
      '<div class="muted">In: ' + fmtETClient(d.checkedInAt) + (d.checkedOutAt ? ' · Out: ' + fmtETClient(d.checkedOutAt) : '') + '</div>' +
      '<div class="muted">Last activity: ' + fmtETClient(d.lastActivityAt) + '</div>' +
      '<div>Today: <b style="color:#4ade80">' + fmtMs(d.todayActiveMs) + ' active</b> · <b style="color:#facc15">' + fmtMs(d.todayIdleMs) + ' idle</b></div>' +
      '<div class="muted">Week: ' + fmtMs(d.weekActiveMs) + ' active · ' + fmtMs(d.weekIdleMs) + ' idle</div></div>').join('') +
    '</div><h3 style="color:#d4af37;margin-top:22px">Alert log</h3>' +
    (data.alerts.length ? '<table class="table"><thead><tr><th>Time</th><th>Alert</th><th>WhatsApp</th></tr></thead><tbody>' +
      data.alerts.map((a) => '<tr><td>' + fmtETClient(a.createdAt) + '</td><td>' + esc(a.message) + '</td><td>' + esc(a.smsStatus === 'sent_whatsapp' ? 'sent' : a.smsStatus === 'not_configured' || a.smsStatus === 'pending' ? 'queued' : a.smsStatus) + '</td></tr>').join('') + '</tbody></table>'
      : '<p class="empty">No alerts yet.</p>');
}

/* Load Board (owner 2026-12-27): ACTUAL DAT One embedded in
   portal iframe — no custom version, no new tab, no modifications.
   DAT sign-in is blocked/blank inside frame until API access;
   owner said keep this version exactly. Iframe container lives
   outside adminMain, created lazily, stays mounted hidden when
   switching sections so DAT session persists. */
function viewLoadBoard() {
  const wrap = document.getElementById('datBoardWrap');
  if (!wrap) return;
  if (wrap.dataset.datLoaded) return; // keep DAT loaded/signed in
  wrap.dataset.datLoaded = '1';
  wrap.innerHTML =
    '<h1 style="margin:0 0 4px;color:#d4af37;font-size:22px">Load Board</h1>' +
    '<p class="muted" style="margin:0 0 10px">Actual DAT One — sign in with your DAT account</p>' +
    '<div style="display:flex;gap:10px;margin:0 0 10px">' +
    '<button class="btn btn-ghost btn-sm" id="datReload" type="button">↻ Reload DAT</button>' +
    '<button class="btn btn-ghost btn-sm" id="datFullscreen" type="button">⛶ Full screen</button></div>' +
    '<div id="datLoading" class="muted">Loading DAT One...</div>' +
    '<iframe id="datFrame" src="https://one.dat.com/" title="DAT One Load Board" ' +
    'style="width:100%;height:calc(100vh - 210px);min-height:560px;border:1px solid #1e3a8a;border-radius:12px;background:#fff" ' +
    'allow="clipboard-read; clipboard-write; fullscreen"></iframe>' +
    '<p class="muted">If DAT sign-in stays blank inside the portal (DAT blocking framed sign-in), ' +
    '<a href="https://one.dat.com/" target="_blank" rel="noopener">open DAT One</a> once, sign in, then come back here.</p>';
  const frame = wrap.querySelector('#datFrame');
  frame.addEventListener('load', () => { const l = wrap.querySelector('#datLoading'); if (l) l.remove(); });
  wrap.querySelector('#datReload').addEventListener('click', () => { frame.src = 'https://one.dat.com/'; });
  wrap.querySelector('#datFullscreen').addEventListener('click', () => { if (frame.requestFullscreen) frame.requestFullscreen(); });
}

function renderAdminShell() {
  const app = document.getElementById('app');
  app.innerHTML = topbar() +
    '<div class="admin-layout">' +
    '<nav class="sidebar" id="adminSidebar"></nav>' +
    '<main class="admin-main" id="adminMain"></main>' +
    '<section id="datBoardWrap" hidden style="flex:1;min-width:0;padding:14px;box-sizing:border-box"></section>' +
    '</div>';
  renderAdminSidebar();
  loadSidebarOrder();
  renderAdminView(state.adminView);
  const bellBtn = document.getElementById('bellBtn');
  if (bellBtn) bellBtn.addEventListener('click', toggleBell);
  startAdminNotifier();
  startDispatcherHeartbeat();
  liveState.view = null;
  liveState.sig = null;
  startLiveRefresh();
}

/* ---------- Admin notifications: bell, badges, desktop popups ----------
   The bell feed (GET /api/admin/notifications) is polled every 10 s.
   It drives the bell badge, the Chat menu unread badge, the dropdown
   panel, and — when the browser allows it — real desktop notifications
   on whatever device the admin is using. */
let bellData = null;

/* Notification sound (owner, 2026-11-19): a chime rings whenever a new
   notification lands, so an admin with the portal open on a PC hears a
   driver message or upload the moment it arrives. Browsers only allow
   audio after a user gesture, so the context unlocks on the first
   click or keypress; the bell panel footer has a Sound on/off toggle. */
let notifAudioCtx = null;
function bellSoundOn() {
  try { return localStorage.getItem('lxl_bell_sound') !== 'off'; } catch { return true; }
}
function unlockNotifAudio() {
  try {
    if (!notifAudioCtx) notifAudioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (notifAudioCtx.state === 'suspended') notifAudioCtx.resume();
  } catch { /* audio is best-effort */ }
}
function playNotifChime() {
  if (!bellSoundOn()) return;
  try {
    unlockNotifAudio();
    if (!notifAudioCtx || notifAudioCtx.state !== 'running') return;
    const t0 = notifAudioCtx.currentTime;
    [[1318.5, 0], [1760, 0.14]].forEach(([freq, off]) => {
      const osc = notifAudioCtx.createOscillator();
      const gain = notifAudioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + off);
      gain.gain.exponentialRampToValueAtTime(0.22, t0 + off + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + off + 0.5);
      osc.connect(gain);
      gain.connect(notifAudioCtx.destination);
      osc.start(t0 + off);
      osc.stop(t0 + off + 0.55);
    });
  } catch { /* audio is best-effort */ }
}

function timeAgo(iso) {
  const t = Date.parse(iso);
  if (!t) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + (h === 1 ? ' hr ago' : ' hrs ago');
  const d = Math.floor(h / 24);
  return d + (d === 1 ? ' day ago' : ' days ago');
}

/* Pop-up notifications on this computer (owner, 2026-11-19): desktop
   popups only fire after the browser grants permission, and the grant
   button used to live hidden inside the bell panel — so popups silently
   never happened. Show a slim bar at the top of the admin area until the
   permission is settled. */
function removeNotifBanner() {
  const b = document.getElementById('notifBanner');
  if (b) b.remove();
}

/* Dismissal is session-only on purpose: a stored dismissal once hid
   this bar permanently in a browser profile even though pop-ups were
   never turned on. The bar returns on the next page load until the
   permission is actually granted — which is the point of the bar. */
let notifBannerDismissed = false;

function maybeShowNotifBanner() {
  try {
    if (!state.user || state.user.role !== 'admin') return;
    if (!('Notification' in window)) return;
    const perm = Notification.permission;
    if (perm === 'granted') { removeNotifBanner(); return; }
    if (notifBannerDismissed) return;
    if (document.getElementById('notifBanner')) return;
    const bar = document.createElement('div');
    bar.id = 'notifBanner';
    bar.className = 'notif-banner';
    if (perm === 'denied') {
      bar.innerHTML = '<span>Pop-up notifications are blocked in this browser — click the lock icon in the address bar and set Notifications to Allow.</span>';
    } else {
      bar.innerHTML = '<span>' + (isDispatcherUser(state.user)
        ? 'Turn on pop-ups so idle alerts (10 / 20 / 30 minutes) reach you even while another tab is in front.'
        : 'Get a pop-up on this computer for every driver message, upload and request — even while you are on another tab.') + '</span>' +
        '<button type="button" class="notif-banner-btn" id="notifBannerOn">Turn on pop-ups</button>';
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'notif-banner-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.textContent = '×';
    bar.appendChild(x);
    document.body.appendChild(bar);
    x.addEventListener('click', () => {
      notifBannerDismissed = true;
      removeNotifBanner();
    });
    const on = document.getElementById('notifBannerOn');
    if (on) on.addEventListener('click', async () => {
      try { await Notification.requestPermission(); } catch { /* ignore */ }
      if (Notification.permission === 'granted') {
        removeNotifBanner();
        try {
          const t = new Notification('LXL Portal', { body: 'Pop-ups are on — new driver activity will appear here.', tag: 'lxl-notif-on' });
          t.onclick = () => { window.focus(); t.close(); };
        } catch { /* ignore */ }
      } else {
        maybeShowNotifBanner();
      }
    });
  } catch { /* banner is best-effort */ }
}

function startAdminNotifier() {
  if (state.bellTimer) clearInterval(state.bellTimer);
  state.bellTimer = setInterval(pollAdminNotifications, 10000);
  pollAdminNotifications();
  maybeShowNotifBanner();
  if (!state.bellClickBound) {
    state.bellClickBound = true;
    document.addEventListener('click', (e) => {
      const panel = document.getElementById('bellPanel');
      if (!panel || panel.hidden) return;
      if (!e.target.closest('.bell-wrap')) panel.hidden = true;
    });
    document.addEventListener('pointerdown', unlockNotifAudio);
    document.addEventListener('keydown', unlockNotifAudio);
  }
}

async function pollAdminNotifications() {
  if (!state.user || state.user.role !== 'admin' || !state.token) return;
  let data;
  try { data = await api('/api/admin/notifications'); } catch { return; }
  if (!data) return;
  bellData = data;
  maybeShowNotifBanner();
  const bb = document.getElementById('bellBadge');
  if (bb) {
    bb.hidden = !(data.unread > 0);
    bb.textContent = data.unread > 99 ? '99+' : data.unread;
  }
  const total = data.dispatchUnread ? data.dispatchUnread.total : 0;
  if (state.dispatchUnreadTotal !== total) {
    state.dispatchUnreadTotal = total;
    if (!state.organizing) renderAdminSidebar();
  }
  const items = Array.isArray(data.items) ? data.items : [];
  const maxId = items.reduce((m, i) => Math.max(m, i.id), 0);
  if (state.lastNotifId == null) {
    state.lastNotifId = maxId;
  } else if (maxId > state.lastNotifId) {
    const fresh = items.filter(i => i.id > state.lastNotifId).sort((a, b) => a.id - b.id);
    if (fresh.length) playNotifChime();
    for (const n of fresh) maybeDesktopNotify(n);
    state.lastNotifId = maxId;
  }
  const panel = document.getElementById('bellPanel');
  if (panel && !panel.hidden) renderBellPanel();
}

function maybeDesktopNotify(n) {
  try {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const onTarget = state.adminView === n.view &&
      !(n.view === 'dispatch' && n.refId && n.refId !== state.dispatchDriverId);
    if (!document.hidden && onTarget) return;
    const notif = new Notification(n.title, { body: n.body || '', tag: 'lxl-' + n.id });
    notif.onclick = () => { window.focus(); openNotification(n); notif.close(); };
  } catch { /* desktop notifications are best-effort */ }
}

function openNotification(n) {
  const panel = document.getElementById('bellPanel');
  if (panel) panel.hidden = true;
  if (!n.view) return;
  if (n.view === 'dispatch' && n.refId) state.dispatchDriverId = n.refId;
  if (n.view === 'payroll' && n.refId) state._payrollDeepLink = n.refId;
  state.adminView = n.view;
  renderAdminSidebar();
  renderAdminView(n.view);
}

function renderBellPanel() {
  const panel = document.getElementById('bellPanel');
  if (!panel) return;
  const items = bellData && Array.isArray(bellData.items) ? bellData.items : [];
  const dotColor = { message: 'gold', document: 'blue', request: 'green', ratecon: 'blue', load: 'gold' };
  let foot = '<button class="bell-enable" id="bellSound" type="button">Notification sound: ' + (bellSoundOn() ? 'On' : 'Off') + '</button>';
  if ('Notification' in window && Notification.permission === 'default') {
    foot += '<button class="bell-enable" id="bellEnable" type="button">Turn on desktop notifications</button>';
  } else if ('Notification' in window && Notification.permission === 'denied') {
    foot += '<div class="bell-note">Desktop notifications are blocked in this browser.</div>';
  }
  panel.innerHTML = '<div class="bell-head">Notifications</div>' +
    (items.length ? items.map(n =>
      '<button class="bell-item' + (n.read ? '' : ' unread') + '" type="button" data-notif="' + n.id + '">' +
      '<span class="bell-dot ' + (dotColor[n.type] || 'blue') + '"></span>' +
      '<span class="bell-texts"><span class="bell-title">' + esc(n.title) + '</span>' +
      (n.body ? '<span class="bell-body">' + esc(n.body) + '</span>' : '') +
      '<span class="bell-time">' + timeAgo(n.createdAt) + '</span></span></button>').join('')
      : '<div class="bell-empty">Nothing yet — driver messages, uploads, requests and more will land here.</div>') + foot;
  panel.querySelectorAll('[data-notif]').forEach(b => b.addEventListener('click', () => {
    const n = items.find(x => x.id === parseInt(b.dataset.notif, 10));
    if (n) openNotification(n);
  }));
  const en = document.getElementById('bellEnable');
  if (en) en.addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
    renderBellPanel();
  });
  const sb = document.getElementById('bellSound');
  if (sb) sb.addEventListener('click', () => {
    try { localStorage.setItem('lxl_bell_sound', bellSoundOn() ? 'off' : 'on'); } catch { /* ignore */ }
    if (bellSoundOn()) playNotifChime();
    renderBellPanel();
  });
}

async function toggleBell() {
  const panel = document.getElementById('bellPanel');
  if (!panel) return;
  if (!panel.hidden) { panel.hidden = true; return; }
  await pollAdminNotifications();
  renderBellPanel();
  panel.hidden = false;
  // Opening the bell marks everything read; the items just rendered
  // keep their unread styling for this view.
  try { await api('/api/admin/notifications/read', { method: 'POST', body: JSON.stringify({}) }); } catch { /* ignore */ }
  const bb = document.getElementById('bellBadge');
  if (bb) bb.hidden = true;
  if (bellData) bellData.unread = 0;
}

// Sidebar order: ADMIN_VIEWS is the default. An admin can rearrange
// the menu with Organize (bottom of the sidebar); the order is stored
// on their account and follows them across devices. Keys missing from
// a saved order (e.g. a newer page) keep their default relative order
// at the end.
function orderedAdminViews() {
  const visible = ADMIN_VIEWS.filter(([key]) => key !== 'admins' || (state.user && (state.user.isMainAdmin || state.user.adminKind === 'admin')));
  const saved = state.organizing && Array.isArray(state.organizeOrder)
    ? state.organizeOrder
    : (Array.isArray(state.sidebarOrder) ? state.sidebarOrder : []);
  const rank = new Map(saved.map((k, i) => [k, i]));
  return [...visible].sort((a, b) => {
    const ra = rank.has(a[0]) ? rank.get(a[0]) : 100 + ADMIN_VIEWS.findIndex(v => v[0] === a[0]);
    const rb = rank.has(b[0]) ? rank.get(b[0]) : 100 + ADMIN_VIEWS.findIndex(v => v[0] === b[0]);
    return ra - rb;
  });
}

let sidebarOrderRequested = false;
async function loadSidebarOrder() {
  if (sidebarOrderRequested) return;
  sidebarOrderRequested = true;
  // The saved order lives on the server; this fetch is the only thing
  // that applies it. A deploy restart can drop that one fetch, and the
  // old code latched the flag and silently kept the default order for
  // the whole session — the sidebar looked "reset" even though the
  // saved order was untouched. Retry through a restart window; if every
  // attempt fails, un-latch so the next shell render tries again.
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await api('/api/admin/sidebar-order');
      if (res && Array.isArray(res.order)) {
        state.sidebarOrder = res.order;
        renderAdminSidebar();
      }
      return;
    } catch {
      if (!state.token) { sidebarOrderRequested = false; return; }
      if (attempt < 5) await new Promise(r => setTimeout(r, 5000));
    }
  }
  sidebarOrderRequested = false;
}

// Press-and-drag reordering in Organize mode (pointer events, so it
// works with touch on the iPad as well as a mouse): hold a row, slide
// it where it belongs, let go. state.organizeOrder follows the rows'
// DOM order; the arrows stay as a precise alternative.
function attachOrgDrag(row, nav, pendingRequests) {
  row.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    if (e.button !== undefined && e.button > 0) return;
    e.preventDefault();
    row.setPointerCapture(e.pointerId);
    row.classList.add('org-dragging');
    const startY = e.clientY;
    let shift = 0;
    const onMove = (ev) => {
      const dy = ev.clientY - startY;
      const siblings = Array.from(nav.querySelectorAll('.sidebar-org-row')).filter(r => r !== row);
      let before = null;
      for (const sib of siblings) {
        const rect = sib.getBoundingClientRect();
        if (ev.clientY < rect.top + rect.height / 2) { before = sib; break; }
      }
      const oldTop = row.offsetTop;
      if (before) nav.insertBefore(row, before);
      else nav.insertBefore(row, nav.querySelector('.sidebar-org-foot'));
      shift += row.offsetTop - oldTop;
      row.style.transform = 'translateY(' + (dy - shift) + 'px)';
    };
    const onUp = () => {
      row.classList.remove('org-dragging');
      row.style.transform = '';
      row.removeEventListener('pointermove', onMove);
      row.removeEventListener('pointerup', onUp);
      row.removeEventListener('pointercancel', onUp);
      state.organizeOrder = Array.from(nav.querySelectorAll('.sidebar-org-row')).map(r => r.dataset.key);
      renderAdminSidebar(pendingRequests);
    };
    row.addEventListener('pointermove', onMove);
    row.addEventListener('pointerup', onUp);
    row.addEventListener('pointercancel', onUp);
  });
}

function renderAdminSidebar(pendingRequests) {
  const nav = document.getElementById('adminSidebar');
  if (!nav) return;
  if (typeof pendingRequests === 'number') state.pendingRequestsCount = pendingRequests;
  const views = orderedAdminViews();
  const badge = (key) => {
    if (key === 'requests' && state.pendingRequestsCount > 0)
      return '<span class="badge">' + state.pendingRequestsCount + '</span>';
    if (key === 'dispatch' && state.dispatchUnreadTotal > 0)
      return '<span class="badge red">' + state.dispatchUnreadTotal + '</span>';
    return '';
  };
  if (state.organizing) {
    nav.innerHTML = views.map(([key, label], i) =>
      '<div class="sidebar-org-row" data-key="' + key + '"><span><span class="org-grip">⠿</span>' + esc(label) + badge(key) + '</span>' +
      '<span class="sidebar-org-btns">' +
      '<button data-move="-1" data-key="' + key + '"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
      '<button data-move="1" data-key="' + key + '"' + (i === views.length - 1 ? ' disabled' : '') + '>↓</button>' +
      '</span></div>').join('') +
      '<div class="sidebar-org-foot">' +
      '<button class="btn btn-sm" data-org-done="1">Done</button>' +
      '<button class="btn btn-ghost btn-sm" data-org-reset="1">Reset</button>' +
      '<button class="btn btn-ghost btn-sm" data-org-cancel="1">Cancel</button></div>';
    nav.querySelectorAll('[data-move]').forEach(b => b.addEventListener('click', () => {
      const keys = [...state.organizeOrder];
      const idx = keys.indexOf(b.dataset.key);
      const j = idx + Number(b.dataset.move);
      if (idx < 0 || j < 0 || j >= keys.length) return;
      [keys[idx], keys[j]] = [keys[j], keys[idx]];
      state.organizeOrder = keys;
      renderAdminSidebar(pendingRequests);
    }));
    nav.querySelectorAll('.sidebar-org-row').forEach(row => attachOrgDrag(row, nav, pendingRequests));
    nav.querySelector('[data-org-done]').addEventListener('click', async () => {
      const order = (state.organizeOrder || []).slice();
      try {
        await api('/api/admin/sidebar-order', { method: 'POST', body: JSON.stringify({ order }) });
      } catch (firstErr) {
        // A server restart (deploy) can drop one request — retry once
        // before giving up, and stay in Organize mode either way so a
        // failed save never throws the arrangement away.
        await new Promise(r => setTimeout(r, 1500));
        try {
          await api('/api/admin/sidebar-order', { method: 'POST', body: JSON.stringify({ order }) });
        } catch (err) { showError(err); return; }
      }
      state.sidebarOrder = order;
      state.organizing = false;
      toast('Sidebar order saved.', 'ok');
      renderAdminSidebar(pendingRequests);
    });
    nav.querySelector('[data-org-reset]').addEventListener('click', async () => {
      try {
        await api('/api/admin/sidebar-order', { method: 'POST', body: JSON.stringify({ order: [] }) });
      } catch (err) { showError(err); return; }
      state.sidebarOrder = null;
      state.organizing = false;
      toast('Sidebar back to the default order.', 'ok');
      renderAdminSidebar(pendingRequests);
    });
    nav.querySelector('[data-org-cancel]').addEventListener('click', () => {
      state.organizing = false;
      renderAdminSidebar(pendingRequests);
    });
    return;
  }
  nav.innerHTML = views.map(([key, label]) =>
    '<button data-view="' + key + '" class="' + (state.adminView === key ? 'active' : '') + '">' +
    esc(label) + badge(key) + '</button>').join('') +
    '<div class="sidebar-org"><button class="sidebar-org-open" data-organize="1">⇅ Organize</button></div>';
  nav.querySelectorAll('button[data-view]').forEach(b => b.addEventListener('click', () => {
    state.adminView = b.dataset.view;
    renderAdminSidebar(pendingRequests);
    renderAdminView(state.adminView);
  }));
  nav.querySelector('[data-organize]').addEventListener('click', () => {
    state.organizeOrder = views.map(([k]) => k);
    state.organizing = true;
    renderAdminSidebar(pendingRequests);
  });
}

let renderSeq = 0;
async function renderAdminView(view) {
  if (view === 'dispatchers') view = 'admins'; // merged section (owner, 2026-12-27)
  const seq = ++renderSeq;
  state.adminView = view;
  try {
    localStorage.setItem('lxl_admin_view', view);
    if (view === 'unitDocs' && state.unitDocsTarget)
      localStorage.setItem('lxl_unitdocs_target', JSON.stringify(state.unitDocsTarget));
    if (view === 'driverDocs' && state.driverDocsTarget)
      localStorage.setItem('lxl_driverdocs_target', JSON.stringify(state.driverDocsTarget));
    if (state.dispatchDriverId)
      localStorage.setItem('lxl_dispatch_driver', String(state.dispatchDriverId));
  } catch (e) {}
  clearTimers();
  document.body.classList.remove('rc-bg');
  removeRcBgLayer();
  document.body.classList.remove('dash-bg');
  removeDashBgLayer();
  document.body.classList.remove('docs-bg');
  removeDocsBgLayer();
  document.body.classList.remove('loc-bg');
  removeLocBgLayer();
  document.body.classList.remove('loads-bg');
  removeLoadsBgLayer();
  document.body.classList.remove('trucks-bg');
  removeTrucksBgLayer();
  document.body.classList.remove('drivers-bg');
  removeDriversBgLayer();
  document.body.classList.remove('admins-bg');
  removeAdminsBgLayer();
  document.body.classList.remove('requests-bg');
  removeRequestsBgLayer();
  document.body.classList.remove('maintenance-bg');
  removeMaintenanceBgLayer();
  document.body.classList.remove('cashflow-bg');
  removeCashflowBgLayer();
  document.body.classList.remove('chat-bg');
  removeChatBgLayer();
  document.body.classList.remove('payroll-bg');
  removePayrollBgLayer();
  // Folder navigation resets whenever the section itself changes:
  // Loads / Documents / Payroll always open on their folder list.
  if (view !== state._folderView) {
    state._folderView = view;
    state.loadsFolder = null;
    state.docsFolder = null;
    state.payrollFolder = null;
    state.payrollStatementDraft = null;
  }
  // A payroll bell click carries the driver id: land inside his
  // folder instead of the folder list.
  if (view === 'payroll' && state._payrollDeepLink) {
    state.payrollFolder = state._payrollDeepLink;
    state._payrollDeepLink = null;
  }
  const main = document.getElementById('adminMain');
  if (!main) return;
  const datWrap = document.getElementById('datBoardWrap');
  if (view === 'loadboard') {
    main.hidden = true;
    if (datWrap) datWrap.hidden = false;
    viewLoadBoard();
    return;
  }
  main.hidden = false;
  if (datWrap) datWrap.hidden = true; // DAT iframe stays mounted, session persists
  main.innerHTML = '<p class="muted">Loading…</p>';
  if (view === 'admins' && !(state.user && (state.user.isMainAdmin || state.user.adminKind === 'admin'))) {
    main.innerHTML = '<p class="empty">Only the main admin or an admin can manage admin accounts.</p>';
    return;
  }
  try {
    if (view === 'dashboard') await viewDashboard(main);
    else if (view === 'drivers') await viewDrivers(main);
    else if (view === 'admins') await viewAdmins(main);
    else if (view === 'equipment') await viewEquipment(main);
    else if (view === 'loads') await viewLoads(main);
    else if (view === 'documents') await viewDocuments(main);
    else if (view === 'payroll') await viewPayroll(main);
    else if (view === 'unitDocs') await viewUnitDocuments(main);
    else if (view === 'driverDocs') await viewDriverDocuments(main);
    else if (view === 'requests') await viewRequests(main);
    else if (view === 'dispatch') await viewDispatch(main);
    else if (view === 'locations') await viewLocations(main);
    else if (view === 'ratecons') await viewRateCons(main);
    else if (view === 'factoring') await viewFactoring(main);
    else if (view === 'maintenance') await viewMaintenance(main);
    else if (view === 'cashflow') await viewCashflow(main);
  } catch (e) {
    if (seq !== renderSeq) return; // a newer navigation already won
    main.innerHTML = '<p class="empty">Could not load this view. ' + esc(e && e.message ? e.message : '') + '</p><p><button class="btn-ghost btn-sm" id="viewRetry">Retry</button></p>';
    const rb = main.querySelector('#viewRetry');
    if (rb) rb.addEventListener('click', () => renderAdminView(view));
    showError(e);
  }
}

/* ---------- Silent live refresh (owner, 2026-11-23) ----------
   Every admin section re-checks its data every 10 seconds and swaps
   in the new data ONLY when something actually changed — no page
   reload, no "Loading…" flash, scroll position kept, so nobody using
   the portal can tell a refresh happened. Dashboard, Tracking and
   Chat keep their own built-in refreshers (also every 10 s), and the
   bell poller above drives the pop-ups (sound + desktop notification)
   whenever a new message, load or other item lands.
   A section is never touched while the user is working in it: a
   focused field, unsaved typing, a picked file, an open dialog, an
   open add-form or a staged import all defer the swap; the newer
   data is picked up on a later tick once the user is done. Polling
   pauses while the browser tab is hidden and resumes the moment it
   is visible again. */
const LIVE_REFRESH_MS = 10000;
const liveState = { view: null, sig: null, running: false, timer: null };

function liveHash(value) {
  const s = JSON.stringify(value) || '';
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h << 5) + h) ^ s.charCodeAt(i)) >>> 0;
  return s.length + ':' + h.toString(36);
}

/* Probes re-fetch exactly what each view fetches to render it, so the
   signature covers everything on screen. A probe returns null when
   there is nothing to watch (e.g. no document target picked). */
async function liveProbeDrivers() {
  const [drivers, overview] = await Promise.all([
    api('/api/admin/drivers'),
    api('/api/admin/overview').catch(() => null),
  ]);
  // The Drivers page reads only truck/trailer assignments from the
  // overview — the live GPS locations in it change every few seconds
  // and are not shown here, so they stay out of the signature.
  const units = {};
  (Array.isArray(overview) ? overview : []).forEach((o) => { units[o.id] = [o.truck, o.trailer]; });
  return [drivers, units];
}
async function liveProbeAdmins() {
  return [await api('/api/admin/admins'), await api('/api/admin/dispatcher-tracking').catch(() => null)];
}
async function liveProbeEquipment() {
  const [trucks, trailers, drivers] = await Promise.all([
    api('/api/admin/trucks'), api('/api/admin/trailers'), api('/api/admin/drivers'),
  ]);
  return [trucks, trailers, drivers];
}
async function liveProbeLoads() {
  const [loads, drivers, rcs] = await Promise.all([
    api('/api/admin/loads'), api('/api/admin/drivers'), api('/api/admin/rate-confirmations').catch(() => []),
  ]);
  return [loads, drivers, rcs];
}
async function liveProbeDocuments() {
  const [docs, loads, drivers, trucks, trailers] = await Promise.all([
    api('/api/admin/documents'),
    api('/api/admin/loads').catch(() => []),
    api('/api/admin/drivers').catch(() => []),
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/trailers').catch(() => []),
  ]);
  return [docs, loads, drivers, trucks, trailers];
}
async function liveProbePayroll() {
  const drivers = await api('/api/admin/payroll/drivers').catch(() => []);
  if (state.payrollFolder === null) return [drivers];
  const trips = await api('/api/admin/payroll/trips?driverId=' + encodeURIComponent(state.payrollFolder)).catch(() => []);
  return [drivers, trips];
}
async function liveProbeUnitDocs() {
  const target = state.unitDocsTarget;
  if (!target) return null;
  const [trucks, trailers, docs] = await Promise.all([
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/trailers').catch(() => []),
    api('/api/admin/equipment-documents?unitType=' + target.type + '&unitId=' + target.id).catch(() => []),
  ]);
  return [trucks, trailers, docs];
}
async function liveProbeDriverDocs() {
  const target = state.driverDocsTarget;
  if (!target) return null;
  const [drivers, docs] = await Promise.all([
    api('/api/admin/drivers').catch(() => []),
    api('/api/admin/driver-documents?driverId=' + target.id).catch(() => []),
  ]);
  return [drivers, docs];
}
async function liveProbeRequests() {
  return [await api('/api/admin/requests')];
}
async function liveProbeMaintenance() {
  return [await api('/api/admin/maintenance')];
}
async function liveProbeCashflow() {
  // Cheap version signature only — the full Cash Flow payload every
  // 10s was itself keeping the server busy (2026-12-22).
  return [await api('/api/admin/cashflow/version?month=' + (cfMonthKey || '') + '&week=' + (cfWeekKey || '')).catch(() => null)];
}
async function liveProbeRateCons() {
  const [rcs, loads] = await Promise.all([
    api('/api/admin/rate-confirmations'),
    api('/api/admin/loads').catch(() => []),
  ]);
  return [rcs, loads];
}
async function liveProbeFactoring() {
  return [await api('/api/admin/factoring').catch(() => [])];
}

/* Dashboard, Tracking (locations) and Chat (dispatch) are not in this
   map: they already refresh themselves in place (see viewDashboard,
   viewLocations, viewDispatch) on the same 10-second beat. */
const LIVE_VIEWS = {
  drivers: { probe: liveProbeDrivers, render: viewDrivers },
  admins: { probe: liveProbeAdmins, render: viewAdmins },
  equipment: { probe: liveProbeEquipment, render: viewEquipment },
  loads: { probe: liveProbeLoads, render: viewLoads },
  documents: { probe: liveProbeDocuments, render: viewDocuments },
  payroll: { probe: liveProbePayroll, render: viewPayroll },
  unitDocs: { probe: liveProbeUnitDocs, render: viewUnitDocuments },
  driverDocs: { probe: liveProbeDriverDocs, render: viewDriverDocuments },
  requests: { probe: liveProbeRequests, render: viewRequests },
  maintenance: { probe: liveProbeMaintenance, render: viewMaintenance },
  cashflow: { probe: liveProbeCashflow, render: viewCashflow },
  ratecons: { probe: liveProbeRateCons, render: viewRateCons },
  factoring: { probe: liveProbeFactoring, render: viewFactoring },
};

function liveIsTextEntry(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  if (el.tagName === 'INPUT') return !/^(button|submit|reset|checkbox|radio|file|hidden|image)$/i.test(el.type || 'text');
  return false;
}

/* True while the user is working anywhere the refresh could hurt:
   a dialog is open, the sidebar is being reorganized, a field is
   focused, or any field in the section holds unsaved edits (a value
   that differs from what was rendered, a ticked checkbox, a picked
   file). An open "add" form counts too, even before anything is
   typed into it. */
function liveUserBusy(main) {
  if (state.organizing) return true;
  if (document.querySelector('.docs-modal-backdrop, .wp-editor-overlay')) return true;
  if (!main) return true;
  const ae = document.activeElement;
  if (ae && main.contains(ae) && liveIsTextEntry(ae)) return true;
  if (main.querySelector('#assignCard:not([hidden]), #addDriverCard:not([hidden]), #addAdminCard:not([hidden]), #addTruckCard:not([hidden]), #addTrailerCard:not([hidden]), #cfAddCard:not(.hidden), #cfOutlookCard:not(.hidden)')) return true;
  const fields = main.querySelectorAll('input, textarea');
  for (const el of fields) {
    if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked !== el.defaultChecked) return true; }
    else if (el.type === 'file') { if (el.files && el.files.length) return true; }
    else if (el.value !== el.defaultValue) return true;
  }
  return false;
}

/* Section-specific work in progress that the generic checks cannot
   see: an open Documents file panel, a staged Payroll statement file,
   a staged Cash Flow / Rate Con Outlook import, a load being edited,
   or the Rate Con bulk import running. */
function liveViewBusy(view, main) {
  if (view === 'documents' && main.querySelector('[data-doc-panel]:not([hidden])')) return true;
  if (view === 'payroll' && state.payrollStatementDraft && state.payrollStatementDraft.file) return true;
  if (view === 'cashflow' && cfOutlookPick) return true;
  if (view === 'loads' && state.editingLoadId) return true;
  if (view === 'factoring') {
    // The Create Invoice form is open (a load is picked): hold the
    // swap off so a half-filled invoice is never wiped by a refresh.
    const invForm = main.querySelector('#fxInvForm:not([hidden])');
    if (invForm) return true;
  }
  if (view === 'ratecons') {
    if (state.rcOutlook) return true;
    const imp = document.getElementById('rcImportAll');
    if (imp && imp.disabled) return true;
    const picker = document.getElementById('outlookPicker');
    if (picker && picker.style.display !== 'none' && picker.innerHTML) return true;
  }
  return false;
}

function liveCaptureScroll(main) {
  const saved = { y: window.scrollY || 0, parts: [] };
  main.querySelectorAll('[id]').forEach((el) => {
    if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight + 4) saved.parts.push([el.id, el.scrollTop]);
  });
  return saved;
}
function liveRestoreScroll(saved) {
  const apply = () => {
    saved.parts.forEach(([id, top]) => { const el = document.getElementById(id); if (el) el.scrollTop = top; });
    if (saved.y) window.scrollTo(0, saved.y);
  };
  apply();
  if (window.requestAnimationFrame) requestAnimationFrame(apply);
}

async function liveRefreshTick() {
  if (liveState.running) return;
  if (document.hidden) return; // paused while the tab is hidden
  if (!state.user || state.user.role !== 'admin' || !state.token) return;
  const main = document.getElementById('adminMain');
  if (!main) return;
  const view = state.adminView;
  const entry = LIVE_VIEWS[view];
  if (!entry) return;
  if (liveState.view !== view) { liveState.view = view; liveState.sig = null; }
  liveState.running = true;
  try {
    const data = await entry.probe();
    if (data === null || data === undefined) return;
    const sig = liveHash(data);
    if (state.adminView !== view || liveState.view !== view) return; // navigated mid-probe
    if (liveState.sig === null) { liveState.sig = sig; return; } // first look: baseline only
    if (sig === liveState.sig) return; // nothing changed — leave the page exactly as it is
    // Something changed. Never swap the section out from under the
    // user: while they are working in it, keep the old signature so
    // the swap is retried on the next tick once they are done.
    if (liveUserBusy(main) || liveViewBusy(view, main)) return;
    const saved = liveCaptureScroll(main);
    try {
      await entry.render(main);
    } catch (e) {
      console.error('live refresh render failed for ' + view, e);
    }
    if (state.adminView === view) liveState.sig = sig;
    liveRestoreScroll(saved);
  } catch (e) { /* a failed probe just tries again on the next tick */ }
  finally { liveState.running = false; }
}

function startLiveRefresh() {
  if (liveState.timer) return;
  liveState.timer = setInterval(liveRefreshTick, LIVE_REFRESH_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) liveRefreshTick(); });
  setTimeout(liveRefreshTick, 1500);
}

/* ---------- Dashboard ---------- */
// Rate con per load, keyed by load id: a row linked by loadId wins;
// otherwise fall back to a REFERENCE match — the same rule the server
// uses (factoringRateConFor). Arsh's Dashboard card showed no rate
// chip for LXL-4909917-1 ($8,800) because its RC matched the load by
// reference only (loadId NULL/stale), so a loadId-only map never had
// an entry for it (owner, 2026-12-12).
function buildRcByLoad(rcs, loads) {
  const map = {};
  const list = Array.isArray(rcs) ? rcs : [];
  list.forEach(r => { if (r.loadId != null && r.rateCents != null) map[r.loadId] = r; });
  (Array.isArray(loads) ? loads : []).forEach(l => {
    if (!l || map[l.id] != null || !l.reference) return;
    const match = list.find(r => r.reference === l.reference && r.rateCents != null);
    if (match) map[l.id] = match;
  });
  return map;
}

// Phone GPS is the main location; the truck's TRC ELD position sits
// behind it (owner, 2026-12-17). ELD shows ONLY when the phone fix is
// dead (>2 min old) AND the ELD fix is fresher than the phone fix —
// freshest wins, phone first. A stale ELD must never override a
// fresher phone fix (2026-12-27: TRC pull paused, ELD frozen Dec 23
// in Sioux City, Arsh's parked phone pinged slower than 2 min in
// Philadelphia, and Tracking showed the 4-day-old ELD pin while the
// Dashboard — raw phone — showed Philadelphia). Dashboard and
// Tracking both run locations through this so they always agree.
function effectiveDriverLoc(l) {
  if (!l) return l;
  const eld = l.eld && l.eld.lat != null && l.eld.lng != null && l.eld.updatedAt ? l.eld : null;
  if (!eld) return { ...l, source: 'phone' };
  const phoneAt = Date.parse(l.updatedAt || 0) || 0;
  const eldAt = Date.parse(eld.updatedAt) || 0;
  if (Date.now() - phoneAt > 120000 && eldAt > phoneAt)
    return { ...l, lat: eld.lat, lng: eld.lng, speedMph: (Date.now() - eldAt > 900000 ? 0 : eld.speedMph), heading: eld.heading ?? null, updatedAt: eld.updatedAt, eldPlace: eld.place || null, source: 'eld' };
  return { ...l, source: 'phone' };
}

async function viewDashboard(main) {
  // Google Maps has no .remove(); dropping the reference is enough — the
  // old container is discarded with innerHTML on every view switch.
  state.dashMap = null;
  state.dashMapMarkers = [];
  state.dashMapFitted = false;
  document.body.classList.add('dash-bg'); // truck-sunset background + glass (removed on view switch)
  ensureDashBgLayer();
  const [data, trucks, trailers, loads, rcs, locs, cfData] = await Promise.all([
    api('/api/admin/overview'),
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/trailers').catch(() => []),
    api('/api/admin/loads').catch(() => []),
    api('/api/admin/rate-confirmations').catch(() => []),
    api('/api/admin/locations').catch(() => []),
    api('/api/admin/cashflow').catch(() => null),
  ]);
  const drivers = data.drivers || data || [];
  const list = Array.isArray(drivers) ? drivers : [];
  const counts = data.counts || {};
  const count = (key, fallback) => (counts[key] !== undefined ? counts[key] : fallback);
  const truckCount = count('trucks', Array.isArray(trucks) ? trucks.length : '—');
  const trailerCount = count('trailers', Array.isArray(trailers) ? trailers.length : '—');
  const loadList = Array.isArray(loads) ? loads : [];
  const activeLoads = count('activeLoads', loadList.filter(l => l.status === 'active').length);
  const pendingReq = count('pendingRequests', list.reduce((n, d) => n + (Number(d.pendingRequests) || 0), 0));
  const activeLoadByDriver = {};
  loadList.forEach(l => { if (l.status === 'active' && l.driverId != null) activeLoadByDriver[l.driverId] = l; });
  const rcByLoad = buildRcByLoad(rcs, loadList);
  const locByDriver = {};
  (Array.isArray(locs) ? locs : []).map(effectiveDriverLoc).forEach(l => { locByDriver[l.driverId] = l; });
  const LIVE_MS = 15 * 60 * 1000;
  const locFresh = (loc) => !!(loc && loc.updatedAt && (Date.now() - Date.parse(loc.updatedAt) < LIVE_MS));
  const isLive = (d) => d.active !== false && locFresh(locByDriver[d.id] || d.location);
  const cfMonth = (cfData && cfData.month) || null;
  let cfDonutHtml = '';
  if (cfMonth && (cfMonth.outGroups || []).length) {
    const groups = [...cfMonth.outGroups].sort((a, b) => b.amountCents - a.amountCents);
    const top = groups.slice(0, 6);
    const restAmt = groups.slice(6).reduce((sum, g) => sum + g.amountCents, 0);
    if (restAmt > 0) top.push({ category: 'Other', amountCents: restAmt });
    const totalOut = top.reduce((sum, g) => sum + g.amountCents, 0) || 1;
    const colors = ['#F2B705', '#4DA3FF', '#4ade80', '#f87171', '#c084fc', '#facc15', '#94a3b8'];
    const R = 54; const CC = 2 * Math.PI * R;
    let acc = 0;
    const segs = top.map((g, i) => {
      const frac = g.amountCents / totalOut;
      const seg = '<circle cx="70" cy="70" r="' + R + '" fill="none" stroke="' + colors[i % colors.length] + '" stroke-width="20" stroke-dasharray="' + (frac * CC).toFixed(2) + ' ' + (CC - frac * CC).toFixed(2) + '" stroke-dashoffset="' + (-acc * CC).toFixed(2) + '" transform="rotate(-90 70 70)"></circle>';
      acc += frac;
      return seg;
    }).join('');
    const legend = top.map((g, i) => '<div class="cf-donut-row"><span class="cf-donut-dot" style="background:' + colors[i % colors.length] + '"></span><span>' + esc(g.category) + '</span><strong>' + fmtMoney(g.amountCents) + '</strong></div>').join('');
    const mName = new Date(cfMonth.key + '-15T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    cfDonutHtml = '<div class="cf-donut-wrap"><svg width="140" height="140" viewBox="0 0 140 140">' + segs +
      '<text x="70" y="66" text-anchor="middle" fill="#F2B705" font-size="15" font-weight="700">' + fmtMoney(cfMonth.profitCents) + '</text>' +
      '<text x="70" y="84" text-anchor="middle" fill="#cbd5e1" font-size="10">profit</text></svg>' +
      '<div class="cf-donut-legend"><div class="small muted" style="margin-bottom:6px">Money out in ' + esc(mName) + ' — total ' + fmtMoney(cfMonth.outTotalCents) + ' · money in ' + fmtMoney(cfMonth.inTotalCents) + '</div>' + legend + '</div></div>';
  }
  const bb = cfData && cfData.bankBalance;
  let bankCircleHtml = '';
  if (bb && Number.isFinite(bb.currentCents)) {
    const upd = bb.at ? new Date(bb.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    // The headline is the AVAILABLE balance — the number BofA itself
    // headlines in its app (owner, 2026-11-17); the posted (ledger)
    // balance rides underneath.
    const headline = Number.isFinite(bb.availableCents) ? bb.availableCents : bb.currentCents;
    bankCircleHtml = '<div class="bank-circle">' +
      '<svg width="140" height="140" viewBox="0 0 140 140">' +
      '<circle cx="70" cy="70" r="54" fill="none" stroke="#F2B705" stroke-width="20"></circle>' +
      '<text x="70" y="66" text-anchor="middle" fill="#ffffff" font-size="16" font-weight="700">' + fmtMoney(headline) + '</text>' +
      '<text x="70" y="84" text-anchor="middle" fill="#cbd5e1" font-size="10">bank balance</text></svg>' +
      '<div class="small muted" style="text-align:center;margin-top:2px">' + esc(bb.name || 'Bank account') + (bb.mask ? ' ••' + esc(bb.mask) : '') + '</div>' +
      '<div class="small" style="text-align:center">Posted ' + fmtMoney(bb.currentCents) + '</div>' +
      (upd ? '<div class="small muted" style="text-align:center">Updated ' + esc(upd) + '</div>' : '') +
      '</div>';
  }
  main.innerHTML = '<div class="dash-head"><h1 style="margin:0">Dashboard</h1><span class="status-pill live"><span class="dot"></span>Live</span></div>' +
    '<div class="dash-stats">' +
    '<div class="glass-panel dash-stat"><div class="stat-num">' + count('drivers', list.length) + '</div><div class="stat-label">Drivers</div></div>' +
    '<div class="glass-panel dash-stat"><div class="stat-num">' + truckCount + '</div><div class="stat-label">Trucks</div></div>' +
    '<div class="glass-panel dash-stat"><div class="stat-num">' + trailerCount + '</div><div class="stat-label">Trailers</div></div>' +
    '<div class="glass-panel dash-stat"><div class="stat-num">' + activeLoads + '</div><div class="stat-label">Active loads</div></div>' +
    '<div class="glass-panel dash-stat"><div class="stat-num">' + pendingReq + '</div><div class="stat-label">Pending requests</div></div>' +
    '</div>' +
    '<div class="dash-main">' +
    '<div class="dash-left">' +
    '<div class="glass-panel" style="margin-bottom:14px"><h2 style="margin-top:0">Cash flow — this month</h2><div class="cf-circles">' + (cfDonutHtml || '<p class="empty">No cash flow recorded yet this month.</p>') + bankCircleHtml + '</div></div>' +
    '<div class="dash-drivers"><h2>Drivers</h2>' +
    (list.length ? list.map(d => dashDriverCard(d, activeLoadByDriver[d.id], rcByLoad, locByDriver[d.id] || d.location, isLive(d))).join('') : '<p class="empty">No drivers yet. Add one from the Drivers page.</p>') +
    '</div>' +
    '</div>' +
    '<div class="dash-track">' +
    '<div class="glass-panel"><h2 style="margin-top:0"><span class="live-dot off" id="dashLiveDot"></span>Live tracking</h2><div id="dashMap" class="dash-map"></div><p class="small muted" id="dashMapNote" style="display:none"></p></div>' +
    '<div class="glass-panel mt" id="dashFleet"></div>' +
    '</div></div>';
  renderAdminSidebar(pendingReq);
  fillCitySlots();
  const compass = (h) => {
    if (typeof h !== 'number') return '—';
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round(h / 45) % 8] + ' (' + Math.round(h) + '°)';
  };
  const speedText = (l) => {
    const base = typeof l.speedMph === 'number' ? Math.round(l.speedMph) + ' mph' : '—';
    // A stale fix must not read as live speed (owner, 2026-12-11: an
    // offline card showed a 12-hour-old 64 mph as if it were current).
    const stale = typeof l.speedMph === 'number' && l.updatedAt && (Date.now() - Date.parse(l.updatedAt) >= LIVE_MS);
    return stale ? base + ' (last known)' : base;
  };
  const renderFleet = (locList, driverList) => {
    const el = document.getElementById('dashFleet');
    if (!el) return;
    const drivers = driverList || list;
    const byId = {};
    locList.forEach(l => { byId[l.driverId] = l; });
    // The dot before "Live tracking" blinks green while at least one
    // driver is live (fresh location), grey when nobody is.
    const liveDot = document.getElementById('dashLiveDot');
    if (liveDot) {
      const anyLive = drivers.some(d => d.active !== false && locFresh(byId[d.id] || d.location));
      liveDot.className = 'live-dot' + (anyLive ? '' : ' off');
    }
    el.innerHTML = '<h2 style="margin-top:0">Fleet</h2>' + (drivers.length ? drivers.map(d => {
      const l = byId[d.id] || d.location;
      const on = d.active !== false && locFresh(l);
      const right = on
        ? (typeof l.speedMph === 'number' ? Math.round(l.speedMph) + ' mph' : 'Live')
        : (l && l.updatedAt ? 'Last seen ' + esc(fmtDate(l.updatedAt)) : 'No location yet');
      const truckNo = d.truck ? (d.truck.unitNumber || '') : (d.truckUnitNumber || '');
      const trailerNo = d.trailer ? (d.trailer.unitNumber || '') : (d.trailerUnitNumber || '');
      const citySlot = l ? '<div class="small city-slot" data-city-lat="' + esc(l.lat) + '" data-city-lng="' + esc(l.lng) + '">Locating…</div>' : '';
      return '<div class="fleet-row"><span class="fleet-dot' + (on ? '' : ' off') + '"' + (on ? ' style="background:' + driverColor(d.id) + '"' : '') + '></span><div style="flex:1;min-width:0"><strong>' + esc(d.name) + '</strong><div class="small muted">' + esc(truckNo) + (truckNo && trailerNo ? ' · ' : '') + esc(trailerNo) + '</div>' + citySlot + '</div><span class="small muted">' + right + '</span></div>';
    }).join('') : '<p class="empty">No drivers yet.</p>');
    fillCitySlots();
  };
  const refreshPills = (locList, driverList) => {
    const byId = {};
    locList.forEach(l => { byId[l.driverId] = l; });
    const drivers = driverList || list;
    drivers.forEach(d => {
      const pill = document.querySelector('[data-dash-status="' + d.id + '"]');
      if (!pill) return;
      const l = byId[d.id] || d.location;
      const on = d.active !== false && locFresh(l);
      pill.className = 'status-pill ' + (on ? 'live' : 'off');
      pill.innerHTML = '<span class="dot"></span>' + (d.active === false ? 'Inactive' : (on ? 'On the road' : 'Offline'));
    });
  };
  const drawMarkers = (locList) => {
    if (!state.dashMap || !window.google || !google.maps) return;
    (state.dashMapMarkers || []).forEach(m => m.setMap(null));
    state.dashMapMarkers = [];
    const bounds = new google.maps.LatLngBounds();
    locList.forEach(l => {
      if (l.lat === undefined || l.lng === undefined) return;
      const pos = { lat: Number(l.lat), lng: Number(l.lng) };
      const marker = new google.maps.Marker({
        position: pos, map: state.dashMap, title: l.driverName || ('Driver ' + l.driverId),
        icon: driverPinIcon(l.driverName || '', l.driverId),
      });
      marker.addListener('click', () => {
        if (state.dashInfo) state.dashInfo.close();
        state.dashInfo = new google.maps.InfoWindow({
          content: '<div style="color:#111827;font-size:14px;line-height:1.55;min-width:200px"><strong>' + esc(l.driverName || ('Driver ' + l.driverId)) + '</strong><br>Near: <span id="dash-iw-city-' + l.driverId + '">Locating…</span><br>Speed: ' + speedText(l) + '<br>Heading: ' + compass(l.heading) + '<br>Last update: ' + esc(fmtDate(l.updatedAt)) + '</div>',
        });
        state.dashInfo.open(state.dashMap, marker);
        getCityState(l.lat, l.lng).then(place => {
          const cel = document.getElementById('dash-iw-city-' + l.driverId);
          if (cel) cel.textContent = place || '—';
        });
      });
      state.dashMapMarkers.push(marker);
      bounds.extend(pos);
    });
    if (state.dashMapMarkers.length === 1 && !state.dashMapFitted) { state.dashMap.setCenter(state.dashMapMarkers[0].getPosition()); state.dashMap.setZoom(12); state.dashMapFitted = true; }
    else if (state.dashMapMarkers.length > 1 && !state.dashMapFitted) { state.dashMap.fitBounds(bounds); state.dashMapFitted = true; }
  };
  const refreshDashboard = async () => {
    if (state.adminView !== 'dashboard') return;
    try {
      const [d2, trucks2, trailers2, loads2, rcs2, locs2] = await Promise.all([
        api('/api/admin/overview'),
        api('/api/admin/trucks').catch(() => []),
        api('/api/admin/trailers').catch(() => []),
        api('/api/admin/loads').catch(() => []),
        api('/api/admin/rate-confirmations').catch(() => []),
        api('/api/admin/locations').catch(() => []),
      ]);
      const drivers2 = d2.drivers || d2 || [];
      const list2 = Array.isArray(drivers2) ? drivers2 : [];
      const counts2 = d2.counts || {};
      const count2 = (key, fallback) => (counts2[key] !== undefined ? counts2[key] : fallback);
      const loadList2 = Array.isArray(loads2) ? loads2 : [];
      const activeLoadByDriver2 = {};
      loadList2.forEach(l => { if (l.status === 'active' && l.driverId != null) activeLoadByDriver2[l.driverId] = l; });
      const rcByLoad2 = buildRcByLoad(rcs2, loadList2);
      const locByDriver2 = {};
      (Array.isArray(locs2) ? locs2 : []).map(effectiveDriverLoc).forEach(l => { locByDriver2[l.driverId] = l; });
      const locList = (Array.isArray(locs2) ? locs2 : []).map(effectiveDriverLoc);
      const statsEl = document.querySelector('.dash-stats');
      if (statsEl) {
        statsEl.innerHTML =
          '<div class="glass-panel dash-stat"><div class="stat-num">' + count2('drivers', list2.length) + '</div><div class="stat-label">Drivers</div></div>' +
          '<div class="glass-panel dash-stat"><div class="stat-num">' + count2('trucks', Array.isArray(trucks2) ? trucks2.length : '—') + '</div><div class="stat-label">Trucks</div></div>' +
          '<div class="glass-panel dash-stat"><div class="stat-num">' + count2('trailers', Array.isArray(trailers2) ? trailers2.length : '—') + '</div><div class="stat-label">Trailers</div></div>' +
          '<div class="glass-panel dash-stat"><div class="stat-num">' + count2('activeLoads', loadList2.filter(l => l.status === 'active').length) + '</div><div class="stat-label">Active loads</div></div>' +
          '<div class="glass-panel dash-stat"><div class="stat-num">' + count2('pendingRequests', list2.reduce((n, d) => n + (Number(d.pendingRequests) || 0), 0)) + '</div><div class="stat-label">Pending requests</div></div>';
      }
      const driversEl = document.querySelector('.dash-drivers');
      if (driversEl) {
        driversEl.innerHTML = '<h2>Drivers</h2>' +
          (list2.length ? list2.map(d => dashDriverCard(d, activeLoadByDriver2[d.id], rcByLoad2, locByDriver2[d.id] || d.location, d.active !== false && locFresh(locByDriver2[d.id] || d.location))).join('') : '<p class="empty">No drivers yet. Add one from the Drivers page.</p>');
        fillCitySlots();
      }
      renderFleet(locList, list2);
      refreshPills(locList, list2);
      if (!state.dashMap) {
        const g = await ensureGoogleMaps();
        const mapEl = document.getElementById('dashMap');
        if (!mapEl) return;
        if (!g) {
          const note = document.getElementById('dashMapNote');
          if (note) { note.style.display = 'block'; note.textContent = 'Google Maps is not set up yet — the map key is missing. Driver locations are listed below.'; }
          return;
        }
        state.dashMap = new g.Map(mapEl, { center: { lat: 39.7684, lng: -86.1581 }, zoom: 5, mapTypeId: 'hybrid', streetViewControl: false });
      }
      drawMarkers(locList);
    } catch (e) { /* keep the last good dashboard on refresh errors */ }
  };
  renderFleet((Array.isArray(locs) ? locs : []).map(effectiveDriverLoc));
  await refreshDashboard();
  // The whole dashboard refreshes itself every 10 seconds — stats, driver
  // cards, fleet list and map markers — so changes pop up on their own.
  addTimer(refreshDashboard, 10000);
}
function dashDriverCard(d, load, rcByLoad, loc, live) {
  const truck = d.truck ? (d.truck.unitNumber || d.truck) : (d.truckUnitNumber || '—');
  const trailer = d.trailer ? (d.trailer.unitNumber || d.trailer) : (d.trailerUnitNumber || '—');
  const initial = String(d.name || '?').trim().charAt(0).toUpperCase();
  const status = d.active === false
    ? '<span class="status-pill off" data-dash-status="' + d.id + '"><span class="dot"></span>Inactive</span>'
    : (live
      ? '<span class="status-pill live" data-dash-status="' + d.id + '"><span class="dot"></span>On the road</span>'
      : '<span class="status-pill off" data-dash-status="' + d.id + '"><span class="dot"></span>Offline</span>');
  const chips = '<span class="chip">Truck ' + esc(truck) + '</span><span class="chip">Trailer ' + esc(trailer) + '</span>' +
    (load ? '<span class="chip">' + esc(load.reference || '') + '</span>' : '') +
    (load && rcByLoad[load.id] ? '<span class="chip gold">' + fmtMoney(rcByLoad[load.id].rateCents) + '</span>' : '');
  let route = '';
  if (load) {
    const prog = routeProgress(load);
    route = '<div class="dw-route">' +
      '<div class="dw-route-places">' + routeChain(load).map(esc).join(' &rarr; ') + '</div>' +
      (prog == null ? '' :
        '<div class="dw-route-bar"><div class="dw-route-fill" style="width:' + Math.round(prog * 100) + '%"></div></div>' +
        '<div class="dw-route-meta small muted">' + Math.round(prog * 100) + '% &middot; Pickup ' + esc(fmtShortTime(load.pickupAt, load.pickupTimezone)) + ' &rarr; Delivery ' + esc(fmtShortTime(load.deliveryAt, load.deliveryTimezone)) + '</div>') +
      '</div>';
  } else {
    route = '<p class="small muted mt">No active load</p>';
  }
  const speed = (live && loc && typeof loc.speedMph === 'number') ? ' &middot; ' + Math.round(loc.speedMph) + ' mph' : '';
  const citySlot = (live && loc && loc.lat !== undefined && loc.lng !== undefined) ? ' &middot; <span class="city-slot" data-city-lat="' + esc(loc.lat) + '" data-city-lng="' + esc(loc.lng) + '">Locating…</span>' : '';
  return '<div class="glass-panel dw">' +
    '<div class="dw-head"><div class="dw-avatar' + (d.active === false ? ' off' : '') + '"' + (d.active === false ? '' : ' style="background:' + driverColor(d.id) + ';color:#fff"') + '>' + esc(initial) + '</div>' +
    '<div class="dw-id"><h3>' + esc(d.name) + '</h3><div class="small muted">' + esc(d.phone || '') + (d.phone && d.email ? ' · ' : '') + esc(d.email || '') + '</div></div>' +
    status + '</div>' +
    '<div class="dw-chips">' + chips + '</div>' +
    route +
    '<p class="small muted dw-foot">Pending requests: <strong>' + (Number(d.pendingRequests) || 0) + '</strong> &middot; Unread messages: <strong>' + (Number(d.unreadMessages) || 0) + '</strong>' + speed + citySlot + '</p>' +
    '</div>';
}
/* Route progress for the dashboard bar, as a 0..1 fraction. Prefers the
   server's GPS-based progress (the same % the Loads page shows:
   distance travelled toward the delivery, 99 at the receiver, 100 when
   completed); falls back to the pickup/delivery time estimate only
   when the server has no GPS progress for the load yet. */
function routeProgress(load) {
  if (!load) return null;
  if (typeof load.progress === 'number') return load.progress / 100;
  if (!load.pickupAt || !load.deliveryAt) return null;
  const p = Date.parse(load.pickupAt), q = Date.parse(load.deliveryAt);
  if (isNaN(p) || isNaN(q) || q <= p) return null;
  return Math.max(0, Math.min(1, (Date.now() - p) / (q - p)));
}
/* "904 Edwards Dr, Lebanon IN 46052" -> "Lebanon, IN". Tolerant of
   missing commas / missing spaces / ALL-CAPS addresses, which is how
   the saved LXL-2038499 addresses came out ("...Lebno,IN 46052",
   "1513 N BROAD ST LANSDALE, PA 19446"). */
function titleCase(w) {
  const s = String(w || '');
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}
function shortPlace(addr) {
  if (!addr) return '—';
  const s = String(addr).replace(/,/g, ', ').replace(/\s+/g, ' ').trim();
  const m = s.match(/,\s*([^,]+?)[,\s]+([A-Z]{2})\s+\d{5}/);
  if (m) return m[1].trim() + ', ' + m[2];
  // No comma between street and city: the city is the last word before "ST ZIP".
  const m2 = s.match(/^(.*?)[,\s]+([A-Z]{2})\s+\d{5}\s*$/);
  if (m2) {
    const words = m2[1].trim().split(/\s+/);
    return titleCase(words[words.length - 1] || '') + ', ' + m2[2];
  }
  const cs = cityStateOf(addr);
  if (cs) return cs.city + ', ' + cs.state;
  return s;
}
function fmtShortTime(iso, tz) {
  if (!iso) return '—';
  const s = String(iso);
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    return isNaN(d) ? '—' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  try { return new Date(s).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz || 'America/Indiana/Indianapolis' }); } catch (e) { return '—'; }
}
/* Google Maps loader: fetches the browser key from the server (admin-only)
   and loads the Maps JavaScript API once. Returns google.maps, or null when
   no key is configured or the script fails — callers show a fallback note. */
let googleMapsPromise = null;
let googleMapsKey = null; // kept for the REST geocode fallback below
let googleMapsKeyPromise = null;
/* Fetches + caches the browser key (admin-only endpoint). Kept separate
   from the script loader: once the map script is loaded, ensureGoogleMaps
   returns early and would never fetch the key — which is exactly why the
   REST geocode fallback silently never ran (the key stayed null). */
async function ensureGoogleMapsKey() {
  if (googleMapsKey) return googleMapsKey;
  if (!googleMapsKeyPromise) {
    googleMapsKeyPromise = api('/api/admin/maps-config').catch(() => ({})).then(cfg => {
      googleMapsKey = cfg && cfg.googleMapsApiKey ? cfg.googleMapsApiKey : null;
      return googleMapsKey;
    });
  }
  return googleMapsKeyPromise;
}
async function ensureGoogleMaps() {
  if (window.google && google.maps) return google.maps;
  if (googleMapsPromise) return googleMapsPromise;
  googleMapsPromise = (async () => {
    try {
      const key = await ensureGoogleMapsKey();
      if (!key) return null;
      await new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(key);
        s.async = true; s.defer = true;
        s.onload = resolve; s.onerror = reject;
        document.head.appendChild(s);
      });
      return (window.google && google.maps) ? google.maps : null;
    } catch (e) { return null; }
  })();
  return googleMapsPromise;
}
/* One map colour per driver, stable by driver id — no more all-gold pins.
   Akash (id 3) gets royal blue, Test Driver (id 2) gets green. */
const DRIVER_COLORS = ['#DC2626', '#EA580C', '#16A34A', '#2563EB', '#9333EA', '#0891B2', '#DB2777', '#65A30D'];
function driverColor(driverId) {
  const n = Number(driverId);
  return DRIVER_COLORS[(Number.isFinite(n) ? Math.abs(n) : 0) % DRIVER_COLORS.length];
}
/* Coloured circle pin with the driver's initial. The selected driver's
   pin is bigger with a gold ring so it stands out on the Locations map. */
function driverPinIcon(name, driverId, selected) {
  const initial = String(name || '?').trim().charAt(0).toUpperCase();
  const color = driverColor(driverId);
  if (selected) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="21" fill="' + color + '" stroke="#F2B705" stroke-width="4"/><text x="24" y="31" font-size="20" font-weight="bold" text-anchor="middle" fill="#FFFFFF" font-family="Arial">' + initial + '</text></svg>';
    return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), scaledSize: new google.maps.Size(48, 48), anchor: new google.maps.Point(24, 24) };
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"><circle cx="18" cy="18" r="16" fill="' + color + '" stroke="#FFFFFF" stroke-width="2"/><text x="18" y="24" font-size="16" font-weight="bold" text-anchor="middle" fill="#FFFFFF" font-family="Arial">' + initial + '</text></svg>';
  return { url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg), scaledSize: new google.maps.Size(36, 36), anchor: new google.maps.Point(18, 18) };
}
/* City + state for a driver position: reverse-geocodes the coordinates
   through Google (Geocoding API, same key as the maps). Results are cached
   by rounded coordinates so the 10-second refresh doesn't re-geocode the
   same spot over and over. Returns e.g. "Lebanon, IN", or null. */
function placeFromComponents(comps) {
  if (!comps) return null;
  const find = (type) => { const c = comps.find(c => (c.types || []).includes(type)); return c ? c.short_name : null; };
  const city = find('locality') || find('sublocality') || find('postal_town') || find('administrative_area_level_2');
  const state = find('administrative_area_level_1');
  const zip = find('postal_code');
  return (city && state) ? (city + ', ' + state + (zip ? ' ' + zip : '')) : (city || state || null);
}
const geoCache = new Map();
async function getCityState(lat, lng) {
  const key = Number(lat).toFixed(3) + ',' + Number(lng).toFixed(3);
  if (geoCache.has(key)) return geoCache.get(key);
  const pr = (async () => {
    // 1) Server-side reverse-geocode — the reliable route (the browser
    // Geocoder and the REST fetch both failed silently in the live app).
    try {
      const r = await api('/api/admin/geocode?lat=' + Number(lat) + '&lng=' + Number(lng));
      if (r && r.place) return r.place;
      console.warn('city/state: server geocode returned', r && r.status, (r && r.error) || '');
    } catch (e) { console.warn('city/state: server geocode failed', e && e.message); }
    // 2) Google Maps JS Geocoder (modular "geocoding" library).
    try {
      const g = await ensureGoogleMaps();
      if (g && google.maps.importLibrary) {
        const { Geocoder } = await google.maps.importLibrary('geocoding');
        const geocoder = new Geocoder();
        const out = await new Promise((resolve) => geocoder.geocode({ location: { lat: Number(lat), lng: Number(lng) } }, (results, status) => resolve({ results, status })));
        const place = placeFromComponents(out.status === 'OK' && out.results ? out.results.flatMap(r => r.address_components || []) : null);
        if (place) return place;
        console.warn('city/state: JS Geocoder returned', out.status);
      } else {
        console.warn('city/state: Maps API or importLibrary unavailable');
      }
    } catch (e) { console.warn('city/state: JS Geocoder failed', e && e.message); }
    // 3) Fallback: Geocoding API over plain HTTPS with the same key.
    // (The JS path stayed silent before, so a second route + a console
    // note means the next check can say WHY it failed instead of "—".)
    try {
      if (!googleMapsKey) await ensureGoogleMapsKey();
      if (!googleMapsKey) return null;
      const r = await fetch('https://maps.googleapis.com/maps/api/geocode/json?latlng=' + Number(lat) + ',' + Number(lng) + '&key=' + encodeURIComponent(googleMapsKey));
      const j = await r.json();
      const place = placeFromComponents(j.status === 'OK' && j.results ? j.results.flatMap(r => r.address_components || []) : null);
      if (place) return place;
      console.warn('city/state: REST geocode returned', j.status, j.error_message || '');
    } catch (e) { console.warn('city/state: REST geocode failed', e && e.message); }
    return null;
  })();
  geoCache.set(key, pr);
  // Don't pin a ZIP-less result in cache — retry next refresh so the
  // label upgrades to City, ST ZIP as soon as a source returns it.
  pr.then(place => { if (!place || !/\d{5}\s*$/.test(place)) geoCache.delete(key); });
  return pr;
}
/* Fills every .city-slot that hasn't been filled yet (each carries its
   coordinates in data-city-lat / data-city-lng). Call after any render
   that adds slots — fleet list, driver widgets, Locations table. */
function fillCitySlots() {
  document.querySelectorAll('.zip-slot:not([data-city-done])').forEach(el => {
    el.setAttribute('data-city-done', '1');
    const lat = el.getAttribute('data-city-lat'), lng = el.getAttribute('data-city-lng');
    if (lat === null || lng === null) return;
    getCityState(lat, lng).then(place => {
      if (!document.contains(el)) return;
      const m = place && place.match(/(\d{5})(?:-\d{4})?\s*$/);
      el.textContent = m ? m[1] : '';
    });
  });
  document.querySelectorAll('.city-slot:not([data-city-done])').forEach(el => {
    el.setAttribute('data-city-done', '1');
    const lat = el.getAttribute('data-city-lat'), lng = el.getAttribute('data-city-lng');
    if (lat === null || lng === null) return;
    getCityState(lat, lng).then(place => {
      if (!document.contains(el)) return;
      el.textContent = place || '—';
    });
  });
}
/* The dashboard background is a real fixed layer (not a body background):
   body backgrounds are unreliable for glass — backdrop filters don't
   always see them, and iOS Safari ignores background-attachment: fixed.
   Same pattern as the Rate Cons layer. */
function ensureDashBgLayer() {
  if (!document.getElementById('dashBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'dashBgLayer';
    document.body.prepend(layer);
  }
}
function removeDashBgLayer() {
  const layer = document.getElementById('dashBgLayer');
  if (layer) layer.remove();
}
/* The Locations background is a real fixed layer too — same pattern as
   the dashboard / Rate Cons / Documents layers. */
function ensureLocBgLayer() {
  if (!document.getElementById('locBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'locBgLayer';
    document.body.prepend(layer);
  }
}
function removeLocBgLayer() {
  const layer = document.getElementById('locBgLayer');
  if (layer) layer.remove();
}
/* The Loads background is a real fixed layer too — same pattern. */
function ensureLoadsBgLayer() {
  if (!document.getElementById('loadsBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'loadsBgLayer';
    document.body.prepend(layer);
  }
}
function removeLoadsBgLayer() {
  const layer = document.getElementById('loadsBgLayer');
  if (layer) layer.remove();
}
/* Trucks & Trailers background: the LXL reefer yard — same pattern. */
function ensureTrucksBgLayer() {
  if (!document.getElementById('trucksBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'trucksBgLayer';
    document.body.prepend(layer);
  }
}
function removeTrucksBgLayer() {
  const layer = document.getElementById('trucksBgLayer');
  if (layer) layer.remove();
}
/* Drivers background: the light-trails photo — same pattern. */
const ADMIN_CARD_COLORS = ['#2563EB', '#9333EA', '#0891B2', '#DB2777', '#EA580C', '#16A34A', '#65A30D', '#DC2626'];

function ensureRequestsBgLayer() {
  if (!document.getElementById('requestsBgLayer')) {
    const d = document.createElement('div');
    d.id = 'requestsBgLayer';
    document.body.prepend(d);
  }
}

function ensureMaintenanceBgLayer() {
  if (!document.getElementById('maintenanceBgLayer')) {
    const d = document.createElement('div');
    d.id = 'maintenanceBgLayer';
    document.body.prepend(d);
  }
}

function ensureCashflowBgLayer() {
  if (!document.getElementById('cashflowBgLayer')) {
    const d = document.createElement('div');
    d.id = 'cashflowBgLayer';
    document.body.prepend(d);
  }
}

function ensureAdminsBgLayer() {
  if (!document.getElementById('adminsBgLayer')) {
    const d = document.createElement('div');
    d.id = 'adminsBgLayer';
    document.body.prepend(d);
  }
}

function ensureDriversBgLayer() {
  if (!document.getElementById('driversBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'driversBgLayer';
    document.body.prepend(layer);
  }
}
function removeDriversBgLayer() {
  const layer = document.getElementById('driversBgLayer');
  if (layer) layer.remove();
}
function removeAdminsBgLayer() {
  const layer = document.getElementById('adminsBgLayer');
  if (layer) layer.remove();
}
function removeRequestsBgLayer() {
  const layer = document.getElementById('requestsBgLayer');
  if (layer) layer.remove();
}
function removeMaintenanceBgLayer() {
  const layer = document.getElementById('maintenanceBgLayer');
  if (layer) layer.remove();
}
function removeCashflowBgLayer() {
  const layer = document.getElementById('cashflowBgLayer');
  if (layer) layer.remove();
}
/* The Chat background is a real fixed layer too — same pattern. */
function ensureChatBgLayer() {
  if (!document.getElementById('chatBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'chatBgLayer';
    document.body.prepend(layer);
  }
}
function removeChatBgLayer() {
  const layer = document.getElementById('chatBgLayer');
  if (layer) layer.remove();
}

/* ---------- Drivers ---------- */
/* Display a stored phone number as 718-717-6440. */
function fmtPhone(p) {
  const raw = String(p || '').trim();
  if (!raw) return '—';
  let d = raw.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  return d.length === 10 ? d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6) : raw;
}

/* Drivers — Option B driver cards (owner's pick, 2026-11-16) on the
   light-trails background. Phone numbers only: email is gone from this
   section — the add form and the cards show phone, never email. Each
   card also carries a Documents button to that driver's own documents
   page (license / application / other). */
async function viewDrivers(main) {
  ensureDriversBgLayer();
  document.body.classList.add('drivers-bg');
  const drivers = await api('/api/admin/drivers');
  state.driversCache = Array.isArray(drivers) ? drivers : [];
  // /api/admin/drivers does not include assignments — merge them from /overview.
  const driverUnits = {};
  try {
    const overview = await api('/api/admin/overview');
    (Array.isArray(overview) ? overview : (overview.drivers || [])).forEach(o => {
      driverUnits[o.id] = { truck: o.truck || null, trailer: o.trailer || null };
    });
  } catch (e) { /* overview unavailable — assignment fields stay blank */ }
  const cardFor = (d) => {
    const u = driverUnits[d.id] || {};
    const dTruck = u.truck || d.truck;
    const dTrailer = u.trailer || d.trailer;
    const truckNo = dTruck ? (dTruck.unitNumber || dTruck) : (d.truckUnitNumber || '—');
    const trailerNo = dTrailer ? (dTrailer.unitNumber || dTrailer) : (d.trailerUnitNumber || '—');
    const color = driverColor(d.id);
    const initial = esc((String(d.name || '?').trim().charAt(0) || '?').toUpperCase());
    const inactive = d.active === false;
    return '<div class="driver-card">' +
      '<div class="dc-stripe" style="background:' + color + '"></div>' +
      '<div class="dc-body">' +
      '<div class="dc-head"><span class="dc-avatar" style="background:' + color + '">' + initial + '</span>' +
      '<div><div class="dc-name">' + esc(d.name) + '</div><div class="dc-sub">Driver</div></div>' +
      (inactive ? '<span class="pill red">Inactive</span>' : '<span class="pill green">Active</span>') + '</div>' +
      '<div class="dc-stats">' +
      '<div><span>PHONE</span><strong>' + esc(fmtPhone(d.phone)) + '</strong></div>' +
      '<div><span>TRUCK</span><strong>' + esc(truckNo) + '</strong></div>' +
      '<div><span>TRAILER</span><strong>' + esc(trailerNo) + '</strong></div>' +
      '<div><span>RELAY ID</span><strong>' + esc(d.relayDriverId || 'Not linked') + '</strong></div>' +
      '<div><span>START CODE</span><strong>' + esc(d.relayStartCode || 'Not set') + '</strong></div>' +
      '</div>' +
      '<div class="dc-actions">' +
      '<button class="btn btn-blue btn-sm" data-driver-docs="' + d.id + '" data-driver-name="' + esc(d.name) + '">Documents</button> ' +
      '<button class="btn btn-ghost btn-sm" data-relay-driver="' + d.id + '" data-driver-name="' + esc(d.name) + '" data-relay-id="' + esc(d.relayDriverId || '') + '">Relay ID</button> ' +
      '<button class="btn btn-ghost btn-sm" data-relay-start="' + d.id + '" data-driver-name="' + esc(d.name) + '" data-start-code="' + esc(d.relayStartCode || '') + '">Start code</button> ' +
      '<button class="btn btn-ghost btn-sm" data-relay-codes="' + d.id + '" data-driver-name="' + esc(d.name) + '">Fuel codes</button> ' +
      '<button class="btn btn-ghost btn-sm" data-toggle-driver="' + d.id + '" data-active="' + inactive + '">' +
      (inactive ? 'Activate' : 'Deactivate') + '</button> ' +
      '<button class="btn btn-ghost btn-sm" data-reset-driver="' + d.id + '" data-driver-name="' + esc(d.name) + '">Reset password</button> ' +
      '<button class="btn btn-danger btn-sm" data-delete-driver="' + d.id + '" data-driver-name="' + esc(d.name) + '">Delete</button>' +
      '</div></div></div>';
  };
  main.innerHTML = '<div class="rc-head"><h1>Drivers</h1>' +
    '<button class="btn btn-blue" id="addDriverToggle" type="button">+ Add driver</button></div>' +
    '<div class="card add-unit-card" id="addDriverCard" hidden><h3>Add driver</h3><form id="addDriverForm">' +
    '<div class="form-row">' +
    '<div class="field"><label for="ad-name">Name *</label><input id="ad-name" required></div>' +
    '<div class="field"><label for="ad-phone">Phone *</label><input id="ad-phone" type="tel" autocomplete="tel" required></div>' +
    '<div class="field"><label for="ad-pass">Password *</label><input id="ad-pass" type="password" required minlength="8" autocomplete="new-password"></div>' +
    '</div><p class="small muted">Drivers sign in with their phone number.</p>' +
    '<div class="form-actions"><button class="btn btn-blue" type="submit">Add driver</button>' +
    '<button class="btn btn-ghost" type="button" data-cancel-add="addDriverForm">Cancel</button></div>' +
    '</form></div>' +
    (state.driversCache.length ? '<div class="driver-grid">' + state.driversCache.map(cardFor).join('') + '</div>' : '<p class="empty">No drivers yet.</p>');

  const addBtn = document.getElementById('addDriverToggle');
  const addCard = document.getElementById('addDriverCard');
  if (addBtn && addCard) addBtn.addEventListener('click', () => { addCard.hidden = !addCard.hidden; });
  // Cancel: throw away whatever was typed and fold the form back up.
  main.querySelectorAll('[data-cancel-add]').forEach(b => b.addEventListener('click', () => {
    const form = document.getElementById(b.dataset.cancelAdd);
    if (!form) return;
    form.reset();
    const card = form.closest('.add-unit-card');
    if (card) card.hidden = true;
  }));
  document.getElementById('addDriverForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const phone = document.getElementById('ad-phone').value.trim();
    if (!phone) { toast('Enter the driver’s phone number.', 'error'); return; }
    try {
      const newPw = document.getElementById('ad-pass').value;
      await api('/api/admin/drivers', { method: 'POST', body: JSON.stringify({
        name: document.getElementById('ad-name').value.trim(),
        phone,
        password: newPw,
      }) });
      toast('Driver added.', 'ok');
      renderAdminView('drivers');
    } catch (err) { showError(err); }
  });
  main.querySelectorAll('[data-driver-docs]').forEach(b => b.addEventListener('click', () => {
    state.driverDocsTarget = { id: parseInt(b.dataset.driverDocs, 10), name: b.dataset.driverName || '' };
    try { localStorage.setItem('lxl_driverdocs_target', JSON.stringify(state.driverDocsTarget)); } catch (e) {}
    renderAdminView('driverDocs');
  }));
  main.querySelectorAll('[data-toggle-driver]').forEach(btn => btn.addEventListener('click', async () => {
    const id = btn.dataset.toggleDriver;
    const active = btn.dataset.active === 'true';
    if (!(await confirmModal({ title: (active ? 'Activate' : 'Deactivate') + ' driver', message: (active ? 'Activate' : 'Deactivate') + ' this driver?', confirmLabel: active ? 'Activate' : 'Deactivate', danger: !active }))) return;
    try {
      await api('/api/admin/drivers/' + id + '/active', { method: 'POST', body: JSON.stringify({ active }) });
      toast('Driver ' + (active ? 'activated' : 'deactivated') + '.', 'ok');
      renderAdminView('drivers');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-delete-driver]').forEach(btn => btn.addEventListener('click', async () => {
    const id = btn.dataset.deleteDriver;
    const name = btn.dataset.driverName || 'this driver';
    if (!(await confirmModal({ title: 'Delete driver', message: 'Delete ' + name + '? This removes the driver profile and unassigns their truck and trailer. It cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/drivers/' + id, { method: 'DELETE' });
      toast('Driver deleted.', 'ok');
      renderAdminView('drivers');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-relay-driver]').forEach(btn => btn.addEventListener('click', () => {
    const id = btn.dataset.relayDriver;
    const name = btn.dataset.driverName || 'this driver';
    const current = btn.dataset.relayId || '';
    // In-page dialog, NOT window.prompt(): native prompt() is silently
    // swallowed (returns null at once, showing nothing) in embedded
    // browsers / in-app webviews, which made this button look dead —
    // the click fired, prompt() bailed, and the handler returned.
    // The docs-modal pattern below renders in every client.
    const old = document.getElementById('relayIdModal');
    if (old) old.remove();
    const modal = document.createElement('div');
    modal.id = 'relayIdModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal" style="max-width:440px"><div class="docs-modal-head"><strong>Relay Driver ID — ' + esc(name) + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="relayIdClose" type="button">✕</button></div>' +
      '<p class="small muted">The 16-digit ID from the Relay portal (Drivers → profile → Settings). Leave empty to unlink.</p>' +
      '<div class="field"><label for="relayIdInput">Relay Driver ID</label>' +
      '<input id="relayIdInput" inputmode="numeric" autocomplete="off" value="' + esc(current) + '"></div>' +
      '<div class="form-actions"><button class="btn btn-blue" id="relayIdSave" type="button">Save</button>' +
      '<button class="btn btn-ghost" id="relayIdCancel" type="button">Cancel</button></div></div>';
    document.body.appendChild(modal);
    const close = () => modal.remove();
    document.getElementById('relayIdClose').addEventListener('click', close);
    document.getElementById('relayIdCancel').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    const input = document.getElementById('relayIdInput');
    input.focus();
    input.select();
    document.getElementById('relayIdSave').addEventListener('click', async () => {
      const value = input.value.trim();
      try {
        await api('/api/admin/drivers/' + id + '/relay-id', { method: 'POST', body: JSON.stringify({ relayDriverId: value }) });
        toast(value ? ('Relay ID saved for ' + name + '.') : ('Relay ID removed for ' + name + '.'), 'ok');
        close();
        renderAdminView('drivers');
      } catch (err) { showError(err); }
    });
  }));
  main.querySelectorAll('[data-relay-start]').forEach(btn => btn.addEventListener('click', () => {
    const id = btn.dataset.relayStart;
    const name = btn.dataset.driverName || 'this driver';
    const current = btn.dataset.startCode || '';
    // Same in-page dialog pattern as the Relay ID modal above —
    // never window.prompt() (silently swallowed in some clients).
    const old = document.getElementById('relayStartModal');
    if (old) old.remove();
    const modal = document.createElement('div');
    modal.id = 'relayStartModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal" style="max-width:440px"><div class="docs-modal-head"><strong>Relay Start Code — ' + esc(name) + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="relayStartClose" type="button">✕</button></div>' +
      '<p class="small muted">The short number from the driver’s Relay text message — he enters it at the pump BEFORE the fuel code. The app shows it as Step 1. Leave empty to clear.</p>' +
      '<div class="field"><label for="relayStartInput">Relay Start Code</label>' +
      '<input id="relayStartInput" inputmode="numeric" autocomplete="off" value="' + esc(current) + '"></div>' +
      '<div class="form-actions"><button class="btn btn-blue" id="relayStartSave" type="button">Save</button>' +
      '<button class="btn btn-ghost" id="relayStartCancel" type="button">Cancel</button></div></div>';
    document.body.appendChild(modal);
    const close = () => modal.remove();
    document.getElementById('relayStartClose').addEventListener('click', close);
    document.getElementById('relayStartCancel').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    const input = document.getElementById('relayStartInput');
    input.focus();
    input.select();
    document.getElementById('relayStartSave').addEventListener('click', async () => {
      const value = input.value.trim();
      try {
        await api('/api/admin/drivers/' + id + '/relay-start-code', { method: 'POST', body: JSON.stringify({ relayStartCode: value }) });
        toast(value ? ('Start code saved for ' + name + '.') : ('Start code cleared for ' + name + '.'), 'ok');
        close();
        renderAdminView('drivers');
      } catch (err) { showError(err); }
    });
  }));
  main.querySelectorAll('[data-relay-codes]').forEach(btn => btn.addEventListener('click', () => {
    const id = btn.dataset.relayCodes;
    const name = btn.dataset.driverName || 'this driver';
    // Active Relay fuel codes for this driver (build 34): lists the
    // codes Relay is holding today via GET /api/admin/relay/fuel-codes
    // and cancels through the admin cancel endpoint. Same in-page
    // docs-modal pattern as Relay ID / Start code — the confirm is
    // inline in the row, never window.confirm() (silently swallowed
    // in some clients).
    const old = document.getElementById('relayCodesModal');
    if (old) old.remove();
    const modal = document.createElement('div');
    modal.id = 'relayCodesModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal" style="max-width:520px"><div class="docs-modal-head"><strong>Active Relay fuel codes — ' + esc(name) + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="relayCodesClose" type="button">✕</button></div>' +
      '<p class="small muted">Codes Relay is holding for this driver today (active or locked). Cancelling kills the code at Relay — it can’t be used at the pump after.</p>' +
      '<div id="relayCodesError"></div><div id="relayCodesBody"><p class="small muted">Loading…</p></div>' +
      '<div class="form-actions"><button class="btn btn-ghost" id="relayCodesDone" type="button">Close</button></div></div>';
    document.body.appendChild(modal);
    const close = () => modal.remove();
    document.getElementById('relayCodesClose').addEventListener('click', close);
    document.getElementById('relayCodesDone').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    const body = document.getElementById('relayCodesBody');
    const errorBox = document.getElementById('relayCodesError');
    const groupCode = (code) => {
      const digits = String(code || '').replace(/\D/g, '');
      if (!digits) return esc(code || '');
      const parts = [];
      for (let i = 0; i < digits.length; i += 4) parts.push(digits.slice(i, i + 4));
      return esc(parts.join('-'));
    };
    const loadCodes = async () => {
      body.innerHTML = '<p class="small muted">Loading…</p>';
      let codes;
      try {
        codes = await api('/api/admin/relay/fuel-codes?user_id=' + encodeURIComponent(id));
      } catch (err) {
        body.innerHTML = '<p class="small" style="color:#FF9C9C">' + esc(err.message || 'Could not load fuel codes.') + '</p>';
        return;
      }
      if (!codes || !codes.length) {
        body.innerHTML = '<p class="small muted">No active fuel codes for this driver today.</p>';
        return;
      }
      body.innerHTML = codes.map((c) =>
        '<div data-code-row="' + esc(c.code_id) + '" style="display:flex;align-items:center;gap:10px;padding:10px 0;border-top:1px solid rgba(255,255,255,0.08)">' +
        '<div style="flex:1;min-width:0"><div style="font-weight:800;font-size:16px;letter-spacing:1px">' + groupCode(c.code) + '</div>' +
        '<div class="small muted">' +
        (c.constraint_amount ? ('Up to $' + esc(c.constraint_amount)) : 'Fuel code') +
        (c.status ? (' · ' + esc(c.status)) : '') +
        (c.created_at ? (' · ' + esc(fmtShortTime(c.created_at))) : '') +
        '</div></div>' +
        '<button class="btn btn-danger btn-sm" type="button" data-cancel-relay-code="' + esc(c.code_id) + '">Cancel code</button>' +
        '</div>').join('');
      body.querySelectorAll('[data-cancel-relay-code]').forEach(cb => cb.addEventListener('click', () => {
        const codeId = cb.dataset.cancelRelayCode;
        const row = cb.closest('[data-code-row]');
        if (!row) return;
        row.innerHTML = '<div style="flex:1"><strong>Cancel this code?</strong><div class="small muted">It can’t be used after.</div></div>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-rc-keep="1">Keep code</button>' +
          '<button class="btn btn-danger btn-sm" type="button" data-rc-yes="1">Yes, cancel</button>';
        row.querySelector('[data-rc-keep]').addEventListener('click', () => { void loadCodes(); });
        row.querySelector('[data-rc-yes]').addEventListener('click', async (ev) => {
          ev.target.disabled = true;
          try {
            await api('/api/admin/relay/fuel-codes/cancel', { method: 'POST', body: JSON.stringify({ code_id: codeId }) });
            errorBox.innerHTML = '';
            toast('Fuel code cancelled at Relay.', 'ok');
            void loadCodes();
          } catch (err) {
            // Relay's refusal, verbatim — the server passes its
            // message straight through.
            errorBox.innerHTML = '<p class="small" style="color:#FF9C9C">' + esc(err.message || 'Relay could not cancel that code.') + '</p>';
            void loadCodes();
          }
        });
      }));
    };
    void loadCodes();
  }));
  main.querySelectorAll('[data-reset-driver]').forEach(btn => btn.addEventListener('click', async () => {
    const id = btn.dataset.resetDriver;
    const name = btn.dataset.driverName || 'this driver';
    // In-page dialog, never window.prompt() (silently swallowed in
    // some clients — see passwordModal above).
    const pw = await passwordModal(name);
    if (pw === null) return;
    try {
      await api('/api/admin/drivers/' + id + '/password', { method: 'POST', body: JSON.stringify({ password: pw }) });
      toast('Password reset. ' + name + ' will need to sign in again with the new password.', 'ok');
    } catch (err) { showError(err); }
  }));
}

/* ---------- Driver documents ---------- */
/* A driver's own documents page (owner's ask, 2026-11-16), built the
   same as the truck/trailer documents page: tiles, summary pills,
   issued/expiry dates read off the upload automatically. Separate from
   the BOL Documents section and from the unit documents. */
const DRIVER_DOC_LABELS = {
  driver_license: 'Driver License',
  driver_application: 'Driver Application',
  other: 'Other Documents',
};
const DRIVER_DOC_TYPES_ALL = Object.keys(DRIVER_DOC_LABELS);
const DRIVER_DOC_CORE = ['driver_license', 'driver_application', 'other'];

async function viewDriverDocuments(main) {
  const target = state.driverDocsTarget;
  if (!target) { renderAdminView('drivers'); return; }
  const [drivers, docs] = await Promise.all([
    api('/api/admin/drivers').catch(() => []),
    api('/api/admin/driver-documents?driverId=' + target.id).catch(() => []),
  ]);
  const driver = (Array.isArray(drivers) ? drivers : []).find(u => u.id === target.id);
  if (!driver) { toast('That driver no longer exists.', 'err'); renderAdminView('drivers'); return; }
  const list = Array.isArray(docs) ? docs : [];
  const byType = new Map();
  for (const d of list) {
    if (!byType.has(d.docType)) byType.set(d.docType, []);
    byType.get(d.docType).push(d);
  }
  let nActive = 0, nSoon = 0, nExpired = 0;
  for (const d of list) {
    const st = equipDocStatus(d.expiryDate);
    if (st.key === 'active') nActive++;
    else if (st.key === 'soon') nSoon++;
    else if (st.key === 'expired') nExpired++;
  }
  const nMissing = DRIVER_DOC_CORE.filter(t => !byType.has(t)).length;
  const countdown = (d) => {
    const st = equipDocStatus(d.expiryDate);
    if (st.key === 'expired') return 'Expired ' + fmtExpiry(d.expiryDate);
    if (st.key === 'soon' || st.key === 'active') return st.days + (st.days === 1 ? ' day' : ' days') + ' left · expires ' + fmtExpiry(d.expiryDate);
    return 'No expiry date — add it below';
  };
  const tileHtml = (d) => {
    const st = equipDocStatus(d.expiryDate);
    return '<div class="ud-tile ' + st.cls + '">' +
      '<div class="ud-tile-top"><span class="ud-tile-name">' + esc(DRIVER_DOC_LABELS[d.docType] || d.docType) + '</span>' +
      '<span class="doc-pill ' + st.cls + '">' + st.label + '</span></div>' +
      '<div class="ud-file">' + esc(d.filename || '') + (d.note ? ' · ' + esc(d.note) : '') + '</div>' +
      '<div class="ud-count">' + countdown(d) + '</div>' +
      '<div class="ud-dates">' +
      '<label>Issued<input type="date" data-ddoc-issued="' + d.id + '" value="' + esc(d.issuedDate || '') + '"></label>' +
      '<label>Expires<input type="date" data-ddoc-exp="' + d.id + '" value="' + esc(d.expiryDate || '') + '"></label></div>' +
      '<div class="ud-acts"><button class="btn btn-ghost btn-sm" type="button" data-ddoc-view="' + d.id + '">View</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-ddoc-pick="' + d.docType + '">Replace</button>' +
      '<button class="btn btn-danger btn-sm" type="button" data-ddoc-del="' + d.id + '">Delete</button></div></div>';
  };
  const missingTile = (t) =>
    '<div class="ud-tile missing"><div class="ud-tile-top"><span class="ud-tile-name">' + DRIVER_DOC_LABELS[t] + '</span>' +
    '<span class="doc-pill grey">Missing</span></div>' +
    '<div class="ud-count">Not uploaded yet</div>' +
    '<div class="ud-acts"><button class="btn btn-sm" type="button" data-ddoc-pick="' + t + '">Upload</button></div></div>';
  const coreTiles = DRIVER_DOC_CORE.map(t => {
    const ds = byType.get(t) || [];
    return ds.length ? ds.map(tileHtml).join('') : missingTile(t);
  }).join('');
  const extraTiles = list.filter(d => !DRIVER_DOC_CORE.includes(d.docType)).map(tileHtml).join('');
  main.innerHTML = '<button class="btn btn-ghost btn-sm" id="ddBack" type="button">← Drivers</button>' +
    '<div class="rc-head"><h1>Documents — ' + esc(driver.name) + '</h1>' +
    (driver.active === false ? '<span class="pill red">Inactive</span>' : '<span class="pill green">Active</span>') + '</div>' +
    '<p class="muted">' + esc('Driver' + (driver.phone ? ' · ' + fmtPhone(driver.phone) : '')) + '</p>' +
    '<div class="ud-summary">' +
    '<span class="doc-pill green">' + nActive + ' Active</span>' +
    '<span class="doc-pill amber">' + nSoon + ' Expiring</span>' +
    '<span class="doc-pill red">' + nExpired + ' Expired</span>' +
    '<span class="doc-pill grey">' + nMissing + ' Missing</span></div>' +
    '<p class="small muted">Upload a photo or scan of a paper and the dates are read off it automatically — check them on the tile and fix any date with the date boxes.</p>' +
    '<div class="ud-grid">' + coreTiles + extraTiles + '</div>' +
    '<div class="card"><h3>Add another document</h3>' +
    '<form class="unit-doc-form" id="ddAddForm">' +
    '<div class="field"><label>Document type</label><select name="docType">' +
    DRIVER_DOC_TYPES_ALL.map(t => '<option value="' + t + '">' + DRIVER_DOC_LABELS[t] + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>File *</label><input type="file" name="file" required></div>' +
    '<div class="field"><label>Note</label><input name="note"></div>' +
    '<button class="btn btn-sm" type="submit">Upload</button></form></div>' +
    '<input type="file" id="ddTileFile" hidden>';
  document.getElementById('ddBack').addEventListener('click', () => renderAdminView('drivers'));
  const uploadFor = async (docType, file) => {
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    fd.append('driverId', String(target.id));
    fd.append('docType', docType);
    try {
      const r = await api('/api/admin/driver-documents', { method: 'POST', body: fd });
      const label = DRIVER_DOC_LABELS[docType] || docType;
      if (r && r.detected && (r.detected.expiryDate || r.detected.issuedDate)) {
        toast(label + ' saved — dates read automatically' +
          (r.detected.issuedDate ? ' · issued ' + fmtExpiry(r.detected.issuedDate) : '') +
          (r.detected.expiryDate ? ' · expires ' + fmtExpiry(r.detected.expiryDate) : '') + '.', 'ok');
      } else {
        toast(label + ' saved — no dates found on it; add them on the tile.', 'ok');
      }
      renderAdminView('driverDocs');
    } catch (err) { showError(err); }
  };
  const tileFile = document.getElementById('ddTileFile');
  let pendingType = null;
  main.querySelectorAll('[data-ddoc-pick]').forEach(b => b.addEventListener('click', () => {
    pendingType = b.dataset.ddocPick;
    tileFile.value = '';
    tileFile.click();
  }));
  tileFile.addEventListener('change', () => {
    if (pendingType && tileFile.files && tileFile.files[0]) uploadFor(pendingType, tileFile.files[0]);
    pendingType = null;
  });
  main.querySelectorAll('[data-ddoc-view]').forEach(b => b.addEventListener('click', () => {
    const d = list.find(x => String(x.id) === b.dataset.ddocView);
    if (d) downloadFile(d.url, d.filename, true, d.mimeType);
  }));
  main.querySelectorAll('[data-ddoc-del]').forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Delete document', message: 'Delete this document?', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/driver-documents/' + b.dataset.ddocDel, { method: 'DELETE' });
      toast('Document deleted.', 'ok');
      renderAdminView('driverDocs');
    } catch (err) { showError(err); }
  }));
  const patchDate = async (id, body) => {
    try {
      await api('/api/admin/driver-documents/' + id, { method: 'PATCH', body: JSON.stringify(body) });
      toast('Date saved.', 'ok');
      renderAdminView('driverDocs');
    } catch (err) { showError(err); }
  };
  main.querySelectorAll('[data-ddoc-exp]').forEach(inp => inp.addEventListener('change', () =>
    patchDate(inp.dataset.ddocExp, { expiryDate: inp.value || null })));
  main.querySelectorAll('[data-ddoc-issued]').forEach(inp => inp.addEventListener('change', () =>
    patchDate(inp.dataset.ddocIssued, { issuedDate: inp.value || null })));
  document.getElementById('ddAddForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const file = form.file.files && form.file.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    fd.append('driverId', String(target.id));
    fd.append('docType', form.docType.value);
    if (form.note.value) fd.append('note', form.note.value);
    try {
      const r = await api('/api/admin/driver-documents', { method: 'POST', body: fd });
      const label = DRIVER_DOC_LABELS[form.docType.value] || 'Document';
      if (r && r.detected && r.detected.expiryDate) toast(label + ' saved — expires ' + fmtExpiry(r.detected.expiryDate) + ' (read automatically).', 'ok');
      else toast(label + ' saved.', 'ok');
      renderAdminView('driverDocs');
    } catch (err) { showError(err); }
  });
}

/* ---------- Admins & Dispatchers ---------- */
async function viewAdmins(main) {
  document.body.classList.add('admins-bg'); // control-room photo + liquid glass (removed on view switch)
  ensureAdminsBgLayer();
  const [admins, tracking] = await Promise.all([
    api('/api/admin/admins'),
    api('/api/admin/dispatcher-tracking').catch(() => null),
  ]);
  const list = Array.isArray(admins) ? admins : [];
  const roleOf = (a) => a.isMainAdmin ? 'Main Admin' : (a.adminKind === 'admin' ? 'Admin' : 'Dispatcher');
  main.innerHTML =
    '<div class="rc-head"><h1>Admins / Dispatchers</h1>' +
    '<button class="btn btn-blue" type="button" data-toggle-add="addAdminCard">+ Add admin</button></div>' +
    '<div class="card add-unit-card" id="addAdminCard" hidden><h3>Add admin / dispatcher</h3><form id="addAdminForm">' +
    '<div class="form-row">' +
    '<div class="field"><label for="aa-name">Name *</label><input id="aa-name" required></div>' +
    '<div class="field"><label for="aa-email">Email *</label><input id="aa-email" type="email" required autocomplete="email"></div>' +
    '<div class="field"><label for="aa-pass">Password *</label><input id="aa-pass" type="password" required minlength="8" autocomplete="new-password"></div>' +
    '<div class="field"><label for="aa-role">Role *</label><select id="aa-role"><option value="dispatcher">Dispatcher</option><option value="admin">Admin</option></select></div>' +
    '</div><p class="small muted">Admins sign in to the Admin Portal with their email and password. Dispatchers can do everything except manage admin accounts. Admins can also add, reset and delete other admin accounts — the main admin (owner) account can never be deleted.</p>' +
    '<div class="form-actions"><button class="btn btn-blue" type="submit">Add admin</button> ' +
    '<button class="btn btn-ghost" type="button" data-cancel-add="addAdminForm">Cancel</button></div>' +
    '</form></div>' +
    (list.length ? '<div class="driver-grid">' + list.map((a, i) => {
      const color = ADMIN_CARD_COLORS[i % ADMIN_CARD_COLORS.length];
      const initial = esc((String(a.name || '?').trim().charAt(0) || '?').toUpperCase());
      const isSelf = !!(state.user && a.id === state.user.id);
      return '<div class="driver-card">' +
        '<div class="dc-stripe" style="background:' + color + '"></div>' +
        '<div class="dc-body">' +
        '<div class="dc-head"><span class="dc-avatar" style="background:' + color + '">' + initial + '</span>' +
        '<div><div class="dc-name">' + esc(a.name) + '</div><div class="dc-sub">' + roleOf(a) + (isSelf ? ' · You' : '') + '</div></div>' +
        (a.isMainAdmin ? '<span class="pill gold">Main Admin</span>' : (a.active === false ? '<span class="pill red">Inactive</span>' : '<span class="pill green">Active</span>')) + '</div>' +
        '<div class="dc-stats">' +
        '<div><span>EMAIL</span><strong>' + esc(a.email || '—') + '</strong></div>' +
        '<div><span>ROLE</span><strong>' + roleOf(a) + '</strong></div>' +
        '<div><span>ACCESS</span><strong>' + (roleOf(a) === 'Dispatcher' ? 'All but admin accounts' : 'Everything') + '</strong></div>' +
        '</div>' +
        '<div class="dc-actions">' +
        '<button class="btn btn-ghost btn-sm" data-reset-admin="' + a.id + '" data-admin-name="' + esc(a.name) + '">Reset password</button> ' +
        (isSelf || a.isMainAdmin
          ? '<span class="small muted">' + (a.isMainAdmin ? 'Main admin — can’t be deleted' : '') + '</span>'
          : '<button class="btn btn-danger btn-sm" data-delete-admin="' + a.id + '" data-admin-name="' + esc(a.name) + '">Delete</button>') +
        '</div></div></div>';
    }).join('') + '</div>' : '<p class="empty">No admins yet.</p>') +
    dispatcherTrackingHtml(tracking);

  const addCard = document.getElementById('addAdminCard');
  main.querySelector('[data-toggle-add]').addEventListener('click', () => { addCard.hidden = !addCard.hidden; });
  main.querySelector('[data-cancel-add]').addEventListener('click', () => {
    document.getElementById('addAdminForm').reset();
    addCard.hidden = true;
  });
  document.getElementById('addAdminForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const newPw = document.getElementById('aa-pass').value;
    try {
      await api('/api/admin/admins', { method: 'POST', body: JSON.stringify({
        name: document.getElementById('aa-name').value.trim(),
        email: document.getElementById('aa-email').value.trim(),
        password: newPw,
        adminKind: document.getElementById('aa-role').value,
      }) });
      toast('Admin added.', 'ok');
      renderAdminView('admins');
    } catch (err) { showError(err); }
  });
  main.querySelectorAll('[data-reset-admin]').forEach(btn => btn.addEventListener('click', async () => {
    const id = btn.dataset.resetAdmin;
    const name = btn.dataset.adminName || 'this admin';
    // In-page dialog, never window.prompt() (silently swallowed in
    // some clients — see passwordModal above).
    const pw = await passwordModal(name);
    if (pw === null) return;
    try {
      await api('/api/admin/admins/' + id + '/password', { method: 'POST', body: JSON.stringify({ password: pw }) });
      toast('Password reset. ' + name + ' will need to sign in again with the new password.', 'ok');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-delete-admin]').forEach(btn => btn.addEventListener('click', async () => {
    const id = btn.dataset.deleteAdmin;
    const name = btn.dataset.adminName || 'this admin';
    if (!(await confirmModal({ title: 'Delete admin', message: 'Delete ' + name + '? They will no longer be able to sign in to the Admin Portal.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/admins/' + id, { method: 'DELETE' });
      toast('Admin deleted.', 'ok');
      renderAdminView('admins');
    } catch (err) { showError(err); }
  }));
}

/* ---------- Trucks & Trailers (yard board + paperwork) ---------- */
async function viewEquipment(main) {
  document.body.classList.add('trucks-bg'); // LXL reefer yard photo + liquid glass (removed on view switch)
  ensureTrucksBgLayer();
  const [trucks, trailers, drivers] = await Promise.all([
    api('/api/admin/trucks'), api('/api/admin/trailers'), api('/api/admin/drivers'),
  ]);
  state.driversCache = Array.isArray(drivers) ? drivers : [];
  const tList = Array.isArray(trucks) ? trucks : [];
  const rList = Array.isArray(trailers) ? trailers : [];
  const yardCount = tList.concat(rList).filter(u => u.yardStatus === 'yard').length;
  const roadCount = tList.concat(rList).filter(u => u.yardStatus === 'road').length;
  const chip = (key, label, n) => '<button class="chip' + (state.yardFilter === key ? ' active' : '') +
    '" data-yard="' + key + '">' + esc(label) + ' (' + n + ')</button>';
  const pairFor = (u, type) => {
    if (!u.driverId) return null;
    const pool = type === 'truck' ? rList : tList;
    return pool.find(x => x.driverId === u.driverId) || null;
  };
  main.innerHTML = '<div class="rc-head"><h1>Trucks &amp; Trailers</h1>' +
    '<button class="btn" id="addTruckToggle" type="button">+ Add truck</button></div>' +
    '<div class="chips">' + chip('all', 'All units', tList.length + rList.length) +
    chip('yard', 'In the Yard', yardCount) + chip('road', 'On the Road', roadCount) + '</div>' +
    '<div class="card add-unit-card" id="addTruckCard" hidden><h3>Add truck</h3><form id="addTruckForm"><div class="form-row">' +
    '<div class="field"><label>Unit number *</label><input name="unitNumber" required></div>' +
    '<div class="field"><label>Make</label><input name="make"></div>' +
    '<div class="field"><label>Model</label><input name="model"></div>' +
    '<div class="field"><label>Year</label><input name="year" type="number"></div>' +
    '<div class="field"><label>Plate</label><input name="plate"></div>' +
    '<div class="field"><label>VIN</label><input name="vin"></div>' +
    '</div><div class="form-actions"><button class="btn btn-blue" type="submit">Add truck</button><button class="btn btn-ghost" type="button" data-cancel-add="addTruckForm">Cancel</button></div></form></div>' +
    '<div class="unit-grid">' + tList.map(u => unitCard(u, 'truck', pairFor(u, 'truck'))).join('') + '</div>' +
    '<div class="rc-head"><h2>Trailers</h2>' +
    '<button class="btn" id="addTrailerToggle" type="button">+ Add trailer</button></div>' +
    '<div class="card add-unit-card" id="addTrailerCard" hidden><h3>Add trailer</h3><form id="addTrailerForm"><div class="form-row">' +
    '<div class="field"><label>Unit number *</label><input name="unitNumber" required></div>' +
    '<div class="field"><label>Kind / type</label><input name="kind" placeholder="e.g. Reefer"></div>' +
    '<div class="field"><label>Year</label><input name="year" type="number"></div>' +
    '<div class="field"><label>Plate</label><input name="plate"></div>' +
    '<div class="field"><label>VIN</label><input name="vin"></div>' +
    '</div><div class="form-actions"><button class="btn btn-blue" type="submit">Add trailer</button><button class="btn btn-ghost" type="button" data-cancel-add="addTrailerForm">Cancel</button></div></form></div>' +
    '<div class="unit-grid">' + rList.map(u => unitCard(u, 'trailer', pairFor(u, 'trailer'))).join('') + '</div>';

  main.querySelectorAll('[data-yard]').forEach(b => b.addEventListener('click', () => {
    state.yardFilter = b.dataset.yard;
    renderAdminView('equipment');
  }));
  const toggleCard = (btnId, cardId) => {
    const btn = document.getElementById(btnId);
    const card = document.getElementById(cardId);
    if (btn && card) btn.addEventListener('click', () => { card.hidden = !card.hidden; });
  };
  toggleCard('addTruckToggle', 'addTruckCard');
  toggleCard('addTrailerToggle', 'addTrailerCard');
  // Cancel: throw away whatever was typed and fold the form back up.
  main.querySelectorAll('[data-cancel-add]').forEach(b => b.addEventListener('click', () => {
    const form = document.getElementById(b.dataset.cancelAdd);
    if (!form) return;
    form.reset();
    const card = form.closest('.add-unit-card');
    if (card) card.hidden = true;
  }));
  bindUnitCards(main, 'truck');
  bindUnitCards(main, 'trailer');
  document.getElementById('addTruckForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { unitNumber: f.get('unitNumber').trim() };
    ['make', 'model', 'plate', 'vin'].forEach(k => { if (f.get(k)) body[k] = f.get(k).trim(); });
    if (f.get('year')) body.year = parseInt(f.get('year'), 10);
    try { await api('/api/admin/trucks', { method: 'POST', body: JSON.stringify(body) }); toast('Truck added.', 'ok'); renderAdminView('equipment'); }
    catch (err) { showError(err); }
  });
  document.getElementById('addTrailerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { unitNumber: f.get('unitNumber').trim() };
    ['kind', 'plate', 'vin'].forEach(k => { if (f.get(k)) body[k] = f.get(k).trim(); });
    if (f.get('year')) body.year = parseInt(f.get('year'), 10);
    try { await api('/api/admin/trailers', { method: 'POST', body: JSON.stringify(body) }); toast('Trailer added.', 'ok'); renderAdminView('equipment'); }
    catch (err) { showError(err); }
  });
}

function unitVisible(u) {
  if (state.yardFilter === 'all') return true;
  return u.yardStatus === state.yardFilter;
}
function unitCard(u, type, pair) {
  if (!unitVisible(u)) return '';
  const desc = type === 'truck'
    ? [u.year, u.make, u.model].filter(Boolean).join(' ')
    : (u.make ? [u.year, u.make, u.model].filter(Boolean).join(' ') : [u.year, u.kind].filter(Boolean).join(' '));
  const driverOpts = '<option value="">— Unassigned —</option>' + state.driversCache.map(d =>
    '<option value="' + d.id + '"' + (u.driverId === d.id ? ' selected' : '') + '>' + esc(d.name) + '</option>').join('');
  const stat = (lbl, val, gold) => '<div class="unit-stat"><div class="lbl">' + lbl + '</div>' +
    '<div class="v' + (gold ? ' gold' : '') + '">' + esc(val) + '</div></div>';
  const stats = type === 'truck'
    ? stat('DRIVER', u.driverName || 'None') +
      stat('TRAILER', pair ? pair.unitNumber : '—') +
      stat('ODOMETER', u.odometerMi != null ? Number(u.odometerMi).toLocaleString('en-US') + ' mi' : '—', true)
    : stat('DRIVER', u.driverName || 'None') +
      stat('TRUCK', pair ? pair.unitNumber : '—') +
      stat('PLATE', u.plate || '—');
  return '<div class="unit-card tile" data-unit="' + type + '" data-id="' + u.id + '">' +
    '<div class="tile-stripe ' + (u.yardStatus === 'road' ? 'road' : 'yard') + '"></div>' +
    '<div class="tile-body">' +
    '<span class="tile-status ' + (u.yardStatus === 'road' ? 'road' : 'yard') + '">' + (u.yardStatus === 'road' ? '● ON THE ROAD' : '● IN THE YARD') + '</span>' +
    '<div class="tile-num">' + esc(u.unitNumber) + '</div>' +
    '<p class="muted small">' + esc(desc || '—') + (u.vin ? ' · VIN ' + esc(u.vin) : '') + (type === 'truck' && u.plate ? ' · Plate ' + esc(u.plate) : '') + '</p>' +
    '<div class="unit-stats">' + stats + '</div>' +
    '<div class="row">' +
    '<button class="btn btn-blue btn-sm" data-doc-btn>Documents</button>' +
    '<button class="btn btn-ghost btn-sm" data-yard-toggle>Move to ' + (u.yardStatus === 'road' ? 'Yard' : 'Road') + '</button>' +
    '<select data-assign-select>' + driverOpts + '</select>' +
    '<button class="btn btn-gold btn-sm" data-assign-btn>Assign</button>' +
    '<button class="btn btn-ghost btn-sm" data-edit-btn>Edit</button>' +
    '</div>' +
    '<div class="card add-unit-card" data-edit-card hidden><h3>Edit ' + type + ' ' + esc(u.unitNumber) + '</h3>' +
    '<form data-edit-form><div class="form-row">' +
    (type === 'truck'
      ? '<div class="field"><label>Make</label><input name="make" value="' + esc(u.make || '') + '"></div>' +
        '<div class="field"><label>Model</label><input name="model" value="' + esc(u.model || '') + '"></div>'
      : '<div class="field"><label>Kind / type</label><input name="kind" placeholder="e.g. Reefer" value="' + esc(u.kind || '') + '"></div>') +
    '<div class="field"><label>Year</label><input name="year" type="number" value="' + (u.year != null ? u.year : '') + '"></div>' +
    '<div class="field"><label>Plate</label><input name="plate" value="' + esc(u.plate || '') + '"></div>' +
    '<div class="field"><label>VIN</label><input name="vin" value="' + esc(u.vin || '') + '"></div>' +
    '</div><div class="form-actions"><button class="btn btn-blue" type="submit">Save changes</button>' +
    '<button class="btn btn-ghost" type="button" data-edit-cancel>Cancel</button></div></form></div>' +
    (type === 'truck'
      ? (u.odometerUpdatedAt ? '<p class="muted small" style="margin-top:8px">Odometer live from TRC eLOGS · Updated ' + esc(fmtDate(u.odometerUpdatedAt)) + '</p>' : '') +
        '<details class="odo-override"><summary>Manual odometer override</summary>' +
        '<div class="row"><label class="small" for="odo-' + u.id + '">Odometer (mi)</label>' +
        '<input type="number" min="0" step="1" id="odo-' + u.id + '" data-odo-input data-odo-orig="' + (u.odometerMi ?? '') + '" value="' + (u.odometerMi ?? '') + '" placeholder="No reading yet">' +
        '<button class="btn btn-ghost btn-sm" data-odo-btn>Save odometer</button></div>' +
        '<div class="row"><label class="small" for="eldplace-' + u.id + '">ELD location (TRC)</label>' +
        '<input type="text" id="eldplace-' + u.id + '" data-eld-place value="' + esc(u.eldPlace || '') + '" placeholder="e.g. Center Township, IA">' +
        '<input type="text" id="eldlat-' + u.id + '" data-eld-lat value="' + (u.eldLat ?? '') + '" placeholder="Lat (optional)">' +
        '<input type="text" id="eldlng-' + u.id + '" data-eld-lng value="' + (u.eldLng ?? '') + '" placeholder="Lng (optional)">' +
        '<input type="text" id="eldat-' + u.id + '" data-eld-at value="' + esc(u.eldLocationAt || '') + '" placeholder="Event time ISO (optional)">' +
        '<button class="btn btn-ghost btn-sm" data-eld-btn>Save ELD location</button></div></details>'
      : '') +
    '</div></div>';
}
function bindUnitCards(main, type) {
  const base = type === 'truck' ? '/api/admin/trucks' : '/api/admin/trailers';
  main.querySelectorAll('.unit-card[data-unit="' + type + '"]').forEach(card => {
    const id = card.dataset.id;
    card.querySelector('[data-yard-toggle]').addEventListener('click', async () => {
      const cur = card.querySelector('.pill').textContent.indexOf('Road') !== -1 ? 'road' : 'yard';
      try {
        await api(base + '/' + id + '/yard-status', { method: 'POST', body: JSON.stringify({ yardStatus: cur === 'road' ? 'yard' : 'road' }) });
        toast('Yard status updated.', 'ok');
        renderAdminView('equipment');
      } catch (err) { showError(err); }
    });
    card.querySelector('[data-assign-btn]').addEventListener('click', async () => {
      const sel = card.querySelector('[data-assign-select]');
      const driverId = sel.value ? parseInt(sel.value, 10) : null;
      try {
        await api(base + '/' + id + '/assign', { method: 'POST', body: JSON.stringify({ driverId }) });
        toast(driverId ? 'Driver assigned.' : 'Driver unassigned.', 'ok');
        renderAdminView('equipment');
      } catch (err) { showError(err); }
    });
    card.querySelector('[data-doc-btn]').addEventListener('click', () => {
      state.unitDocsTarget = { type, id: parseInt(id, 10) };
      renderAdminView('unitDocs');
    });
    const editCard = card.querySelector('[data-edit-card]');
    const editForm = card.querySelector('[data-edit-form]');
    card.querySelector('[data-edit-btn]').addEventListener('click', () => { editCard.hidden = !editCard.hidden; });
    card.querySelector('[data-edit-cancel]').addEventListener('click', () => {
      editForm.reset();
      editCard.hidden = true;
    });
    editForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = new FormData(editForm);
      const body = {};
      (type === 'truck' ? ['make', 'model', 'plate', 'vin'] : ['kind', 'plate', 'vin'])
        .forEach(k => { body[k] = String(f.get(k) || '').trim(); });
      body.year = f.get('year') ? parseInt(f.get('year'), 10) : null;
      try {
        await api(base + '/' + id, { method: 'PATCH', body: JSON.stringify(body) });
        toast((type === 'truck' ? 'Truck' : 'Trailer') + ' updated.', 'ok');
        renderAdminView('equipment');
      } catch (err) { showError(err); }
    });
    if (type === 'truck') {
      const odoInput = card.querySelector('[data-odo-input]');
      card.querySelector('[data-odo-btn]').addEventListener('click', async () => {
        const raw = odoInput.value.trim();
        const miles = Number(raw);
        if (raw === '' || !Number.isFinite(miles) || miles < 0) {
          showError(new Error('Enter a valid odometer reading (0 or more).'));
          return;
        }
        // Unchanged since the card rendered — nothing to save.
        if (odoInput.dataset.odoOrig !== '' && miles === Number(odoInput.dataset.odoOrig)) return;
        try {
          await api('/api/admin/trucks/' + id + '/odometer', { method: 'POST', body: JSON.stringify({ odometerMi: miles }) });
          toast('Odometer updated.', 'ok');
          renderAdminView('equipment');
        } catch (err) { showError(err); }
      });
      const eldBtn = card.querySelector('[data-eld-btn]');
      if (eldBtn) eldBtn.addEventListener('click', async () => {
        const place = card.querySelector('[data-eld-place]').value.trim();
        const latRaw = card.querySelector('[data-eld-lat]').value.trim();
        const lngRaw = card.querySelector('[data-eld-lng]').value.trim();
        const atRaw = card.querySelector('[data-eld-at]').value.trim();
        if (!place && !latRaw && !lngRaw) { showError(new Error('Enter the ELD location place or coordinates.')); return; }
        const body = {};
        if (place) body.place = place;
        if (latRaw) body.lat = Number(latRaw);
        if (lngRaw) body.lng = Number(lngRaw);
        if (atRaw) body.recordedAt = atRaw;
        try {
          await api('/api/admin/trucks/' + id + '/eld-location', { method: 'POST', body: JSON.stringify(body) });
          toast('ELD location updated.', 'ok');
          renderAdminView('equipment');
        } catch (err) { showError(err); }
      });
    }
  });
}

/* ---------- Loads ---------- */
/* ISO -> "YYYY-MM-DDTHH:mm" in local time, for datetime-local inputs. */
/* The browser's IANA timezone, sent with load pickup/delivery times so
   the server stores them against the place they were entered for. */
function browserTimezone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Indiana/Indianapolis'; }
  catch { return 'America/Indiana/Indianapolis'; }
}

function toLocalInput(iso, tz) {
  if (!iso) return '';
  const s = String(iso);
  // Naive wall-clock values (the current format) fill the field as-is.
  const naive = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
  if (naive && !/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return naive[1] + 'T' + naive[2];
  const d = new Date(s);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  // Legacy UTC values: show the wall time in the zone the load was
  // entered in, so editing shows the time the admin originally typed.
  if (tz) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
      const g = ty => parts.find(x => x.type === ty).value;
      return g('year') + '-' + g('month') + '-' + g('day') + 'T' + g('hour') + ':' + g('minute');
    } catch (e) { /* fall through to browser-local */ }
  }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}
/* City/state from a location string's last segment:
   "904 Edwards Dr, Lebanon IN 46052" -> { city: 'Lebanon', state: 'IN' } */
function cityStateOf(location) {
  if (!location) return null;
  const parts = String(location).split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) {
    const last = parts[parts.length - 1] || '';
    const m = last.match(/^(.+?)\s+([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/);
    if (m) return { city: m[1], state: m[2].toUpperCase() };
  }
  // No usable comma form — addresses typed or read off a rate con
  // with no commas and mixed case ("1 arizona way keasbey Nj 08832",
  // "601 highway 52 e opp al") used to fall back to showing the full
  // street address as the card headline (owner, 2026-11-17: show
  // only the city and state like the other loads). The state code is
  // the final word (ZIP optional); the city is what follows the
  // street part of the address.
  const s = String(location).replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const m2 = s.match(/^(.*?)\s+([A-Za-z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*$/);
  if (m2) {
    const suffixes = new Set(['STREET', 'ST', 'AVENUE', 'AVE', 'ROAD', 'RD', 'BOULEVARD', 'BLVD', 'DRIVE', 'DR', 'LANE', 'LN', 'HIGHWAY', 'HWY', 'COURT', 'CT', 'PARKWAY', 'PKWY', 'CIRCLE', 'CIR', 'TRAIL', 'TRL', 'PLACE', 'PL', 'WAY']);
    const words = m2[1].split(/\s+/).filter(Boolean);
    let cut = -1;
    words.forEach((w, i) => { if (suffixes.has(w.toUpperCase().replace(/\.$/, ''))) cut = i; });
    const rest = cut >= 0 ? words.slice(cut + 1) : words;
    const cityWords = rest.filter((w) => /^[A-Za-z][A-Za-z.'-]*$/.test(w) && w.length > 1);
    if (cityWords.length) return { city: cityWords.slice(-3).map(titleCase).join(' '), state: m2[2].toUpperCase() };
  }
  return null;
}

/* The full route chain for a load as short "City, ST" places: every
   pickup in order, then every delivery (owner, 2026-11-17: show
   both pickups, then the delivery). Loads without extra stops give
   the plain pickup -> delivery pair. */
function routeChain(l) {
  const s = l && l.stops;
  if (s && Array.isArray(s.pickups) && Array.isArray(s.deliveries) && (s.pickups.length > 1 || s.deliveries.length > 1)) {
    return s.pickups.concat(s.deliveries).map((x) => shortPlace(x.location));
  }
  return [shortPlace(l.pickupLocation), shortPlace(l.deliveryLocation)];
}

/* One load as a route card: big city-pair headline, bold blue reference,
   the route line as a live progress bar (server-computed %), Edit /
   Reopen / Reactivate / Delete along the bottom. */
function loadCardHtml(l) {
  const headline = routeChain(l).map(esc).join(' <span class="lc-arrow">&rarr;</span> ');
  const pct = typeof l.progress === 'number' ? l.progress : null;
  const pillCls = l.status === 'active' ? 'blue' : l.status === 'completed' ? 'green' : 'red';
  return '<div class="load-card">' +
    '<div class="lc-top"><div class="lc-cities">' + headline + '</div>' +
    '<span class="pill ' + pillCls + '">' + esc(l.status) + '</span></div>' +
    '<div class="lc-refrow"><span class="lc-ref">' + esc(l.reference) + '</span>' +
    '<span class="lc-bol">BOL: ' + esc(l.bolStatus ? (l.bolStatus === 'clean' ? 'Clean' : 'Wrong') : '—') + '</span></div>' +
    '<div class="lc-route">' +
      '<div class="lc-end"><div class="lc-tag">PICKUP</div><div class="lc-wh">' + esc(l.pickupWarehouse || l.pickupLocation) + '</div>' +
      (l.pickupWarehouse ? '<div class="lc-addr">' + esc(l.pickupLocation) + '</div>' : '') +
      '<div class="lc-date">' + fmtDate(l.pickupAt) + '</div></div>' +
      '<div class="lc-trackwrap"><div class="lc-track">' +
        (pct !== null ? '<div class="lc-fill" style="width:' + pct + '%"></div><div class="lc-marker" style="left:' + pct + '%"></div>' : '') +
      '</div>' + (pct !== null ? '<div class="lc-pct">' + pct + '%</div>' : '') + '</div>' +
      '<div class="lc-end lc-end-r"><div class="lc-tag">DELIVERY</div><div class="lc-wh">' + esc(l.deliveryWarehouse || l.deliveryLocation) + '</div>' +
      (l.deliveryWarehouse ? '<div class="lc-addr">' + esc(l.deliveryLocation) + '</div>' : '') +
      '<div class="lc-date">' + fmtDate(l.deliveryAt) + '</div></div>' +
    '</div>' +
    (l.stops && (l.stops.pickups.length > 1 || l.stops.deliveries.length > 1)
      ? '<div class="small muted" style="margin-top:6px">Stops: ' + [...l.stops.pickups.map((s, i) => 'Pickup ' + (i + 1) + ' ' + esc(s.location)), ...l.stops.deliveries.map((s, i) => 'Delivery ' + (i + 1) + ' ' + esc(s.location))].join(' &middot; ') + '</div>'
      : '') +
    '<div class="lc-bottom"><span class="lc-driver">Driver: ' + esc(l.driverName || '—') +
      (l.truckUnit ? ' &middot; Truck ' + esc(l.truckUnit) : '') + (l.trailerUnit ? ' &middot; Trailer ' + esc(l.trailerUnit) : '') + '</span>' +
    '<span class="lc-actions"><button class="btn btn-ghost btn-sm" data-edit-load="' + l.id + '">Edit</button> ' +
      (l.status === 'active' ? '<button class="btn btn-ghost btn-sm" data-complete-load="' + l.id + '">Complete</button> ' : '') +
      (l.status === 'completed' ? '<button class="btn btn-ghost btn-sm" data-reopen-load="' + l.id + '">Reopen</button> ' : '') +
      (l.status === 'cancelled' ? '<button class="btn btn-ghost btn-sm" data-reactivate-load="' + l.id + '">Reactivate</button> ' : '') +
      '<button class="btn btn-danger-o btn-sm" data-delete-load="' + l.id + '">Delete</button></span></div>' +
  '</div>';
}

/* ---------- per-driver folders (owner, 2026-11-19) ---------- */
/* Loads, Documents and Payroll open to a list of driver folders —
   never driver tabs or pills swapping one page. A folder opens that
   driver's own page: the section's existing page, filtered to him,
   with a back link to the list. Folders derive from the drivers list
   itself, so every driver has one from his first login. */
function folderStatHtml(label, value) {
  return '<span class="folder-stat"><strong>' + esc(value) + '</strong><small>' + esc(label) + '</small></span>';
}
function folderCardHtml(key, name, sub, statsHtml) {
  return '<button class="folder-card" type="button" data-folder="' + esc(key) + '">' +
    '<span class="folder-name">' + esc(name) + '</span>' +
    (sub ? '<span class="folder-sub">' + esc(sub) + '</span>' : '') +
    (statsHtml ? '<span class="folder-stats">' + statsHtml + '</span>' : '') +
    '</button>';
}
function renderFolderList(main, title, sub, cardsHtml, onOpen) {
  main.innerHTML = '<div class="folder-head"><h2>' + esc(title) + '</h2>' +
    '<p class="muted">' + esc(sub) + '</p></div>' +
    (cardsHtml ? '<div class="folder-grid">' + cardsHtml + '</div>' : '<div class="card"><p class="empty">No drivers yet.</p></div>');
  main.querySelectorAll('[data-folder]').forEach((el) => el.addEventListener('click', () => onOpen(el.dataset.folder)));
}
async function driverUnitsById() {
  const [trucks, trailers] = await Promise.all([
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/trailers').catch(() => []),
  ]);
  const map = new Map();
  for (const t of Array.isArray(trucks) ? trucks : [])
    if (t && t.driverId) map.set(String(t.driverId), { ...(map.get(String(t.driverId)) || {}), truck: t.unitNumber });
  for (const t of Array.isArray(trailers) ? trailers : [])
    if (t && t.driverId) map.set(String(t.driverId), { ...(map.get(String(t.driverId)) || {}), trailer: t.unitNumber });
  return map;
}
function folderUnitsSub(units, driverId) {
  const u = units.get(String(driverId));
  if (!u) return '';
  return [u.truck ? 'Truck ' + u.truck : '', u.trailer ? 'Trailer ' + u.trailer : ''].filter(Boolean).join(' · ');
}

function renderLoadsFolders(main, loads, drivers, rcByLoad) {
  driverUnitsById().then((units) => {
    const statsFor = (mine) =>
      folderStatHtml('Active', mine.filter((l) => l.status !== 'completed' && l.status !== 'cancelled').length) +
      folderStatHtml('Completed', mine.filter((l) => l.status === 'completed').length) +
      folderStatHtml('Booked', fmtMoney(mine.reduce((s, l) => s + ((rcByLoad && rcByLoad[l.id] && rcByLoad[l.id].rateCents) || 0), 0)));
    const cards = drivers.map((d) =>
      folderCardHtml(d.id, d.name, folderUnitsSub(units, d.id), statsFor(loads.filter((l) => String(l.driverId) === String(d.id)))));
    const unassigned = loads.filter((l) => !l.driverId);
    if (unassigned.length)
      cards.push(folderCardHtml('unassigned', 'Unassigned', 'Loads with no driver yet', statsFor(unassigned)));
    renderFolderList(main, 'Loads', 'Pick a driver to open his loads.', cards.join(''), (key) => {
      state.loadsFolder = key;
      viewLoads(main);
    });
  }).catch(() => {});
}

async function viewLoads(main) {
  state.editingLoadId = null;
  document.body.classList.add('loads-bg'); // reefer dock-row photo + liquid glass (removed on view switch)
  ensureLoadsBgLayer();
  const [loads, drivers, rcs] = await Promise.all([api('/api/admin/loads'), api('/api/admin/drivers'), api('/api/admin/rate-confirmations').catch(() => [])]);
  state.driversCache = Array.isArray(drivers) ? drivers : [];
  const rcByLoad = buildRcByLoad(rcs, loads);
  if (state.loadsFolder === null) { renderLoadsFolders(main, Array.isArray(loads) ? loads : [], state.driversCache, rcByLoad); return; }
  const driverOptions = (sel) =>
    state.driversCache.map((d) => '<option value="' + d.id + '"' + (String(d.id) === String(sel) ? ' selected' : '') + '>' + esc(d.name) + '</option>').join('');
  let list = Array.isArray(loads) ? loads : [];
  if (state.loadsFolder === 'unassigned') list = list.filter((l) => !l.driverId);
  else list = list.filter((l) => String(l.driverId) === String(state.loadsFolder));
  const folderDriver = state.loadsFolder === 'unassigned' ? null : state.driversCache.find((d) => String(d.id) === String(state.loadsFolder));
  const folderName = state.loadsFolder === 'unassigned' ? 'Unassigned' : folderDriver ? folderDriver.name : 'Driver';
  main.innerHTML = '<div class="loads-page">' +
    '<button class="btn btn-ghost btn-sm folder-back" type="button" id="loadsFolderBack">← All drivers</button>' +
    '<div class="loads-head"><h1>' + esc(folderName) + ' — Loads</h1><button class="btn" type="button" id="toggleAssignBtn">+ Add load</button></div>' +
    '<div class="card" id="assignCard" hidden><h2>Assign load</h2><form id="addLoadForm">' +
    '<label>Driver<select id="al-driver" required>' + driverOptions(state.loadsFolder !== 'unassigned' ? state.loadsFolder : undefined) + '</select></label>' +
    '<label>Reference<input id="al-ref" required placeholder="e.g. LXL-1001"></label>' +
    '<div id="al-pickups"><div class="al-stop-block">' +
    '<div style="display:flex;justify-content:space-between;align-items:center"><strong>Pickup 1</strong>' +
    '<button class="btn btn-ghost btn-sm" type="button" data-remove-stop>Remove</button></div>' +
    '<label>Pickup location<input id="al-pickup" class="al-s-loc" required placeholder="City, ST or full address"></label>' +
    '<label>Pickup warehouse name <span class="muted">(optional)</span><input id="al-pickup-wh" class="al-s-wh" placeholder="e.g. Walmart DC 6048"></label>' +
    '<label>Pickup date &amp; time<input id="al-pickup-at" class="al-s-at" type="datetime-local" required></label>' +
    '<label>Pickup number<input id="al-pickup-no" class="al-s-no" placeholder="Optional"></label>' +
    '</div></div>' +
    '<div style="text-align:right;margin:2px 0 10px"><button class="btn btn-sm" type="button" id="al-add-pickup">+ Pickup</button></div>' +
    '<div id="al-deliveries"><div class="al-stop-block">' +
    '<div style="display:flex;justify-content:space-between;align-items:center"><strong>Delivery 1</strong>' +
    '<button class="btn btn-ghost btn-sm" type="button" data-remove-stop>Remove</button></div>' +
    '<label>Delivery location<input id="al-delivery" class="al-s-loc" required placeholder="City, ST or full address"></label>' +
    '<label>Delivery warehouse name <span class="muted">(optional)</span><input id="al-delivery-wh" class="al-s-wh" placeholder="e.g. Costco Depot"></label>' +
    '<label>Delivery date &amp; time<input id="al-delivery-at" class="al-s-at" type="datetime-local" required></label>' +
    '<label>Delivery number<input id="al-delivery-no" class="al-s-no" placeholder="Optional"></label>' +
    '</div></div>' +
    '<div style="text-align:right;margin:2px 0 10px"><button class="btn btn-sm" type="button" id="al-add-delivery">+ Delivery</button></div>' +
    '<label>Notes<textarea id="al-notes" rows="2" placeholder="Optional"></textarea></label>' +
    '<button class="btn" type="submit">Assign load</button></form></div>' +
    (list.length
      ? '<div class="load-list">' + list.map(loadCardHtml).join('') + '</div>'
      : '<div class="card"><p class="empty">No loads yet.</p></div>') +
    '</div>';

  document.getElementById('loadsFolderBack').addEventListener('click', () => { state.loadsFolder = null; viewLoads(main); });
  const assignCard = document.getElementById('assignCard');
  const toggleBtn = document.getElementById('toggleAssignBtn');
  const setAssignOpen = (open) => {
    assignCard.hidden = !open;
    toggleBtn.textContent = open ? 'Close' : '+ Add load';
  };
  toggleBtn.addEventListener('click', () => setAssignOpen(assignCard.hidden));

  const form = document.getElementById('addLoadForm');

  // Multi-stop support: "+ Pickup" / "+ Delivery" add another stop
  // block (location, warehouse, date & time, and its own pickup /
  // delivery number). The default stays one pickup + one delivery.
  const stopBlockHtml = (kind, n) => {
    const cap = kind === 'pickup' ? 'Pickup' : 'Delivery';
    return '<div class="al-stop-block"><div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px"><strong>' + cap + ' ' + n + '</strong>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remove-stop>Remove</button></div>' +
      '<label>' + cap + ' location<input class="al-s-loc" required placeholder="City, ST or full address"></label>' +
      '<label>' + cap + ' warehouse name <span class="muted">(optional)</span><input class="al-s-wh" placeholder="e.g. ' + (kind === 'pickup' ? 'Walmart DC 6048' : 'Costco Depot') + '"></label>' +
      '<label>' + cap + ' date &amp; time<input class="al-s-at" type="datetime-local" required></label>' +
      '<label>' + cap + ' number<input class="al-s-no" placeholder="Optional"></label></div>';
  };
  const renumberStops = (containerId, kind) => {
    document.querySelectorAll('#' + containerId + ' .al-stop-block').forEach((b, i) => {
      const h = b.querySelector('strong');
      if (h) h.textContent = (kind === 'pickup' ? 'Pickup ' : 'Delivery ') + (i + 1);
    });
  };
  const addStopBlock = (kind, values, insertFirst) => {
    const container = document.getElementById(kind === 'pickup' ? 'al-pickups' : 'al-deliveries');
    if (container.querySelectorAll('.al-stop-block').length >= 4) { toast('Up to 4 stops of each kind per load.', 'err'); return null; }
    const wrap = document.createElement('div');
    wrap.innerHTML = stopBlockHtml(kind, container.querySelectorAll('.al-stop-block').length + 1);
    const block = wrap.firstElementChild;
    if (insertFirst) container.insertBefore(block, container.firstElementChild);
    else container.appendChild(block);
    if (values) {
      block.querySelector('.al-s-loc').value = values.location || '';
      block.querySelector('.al-s-wh').value = values.warehouse || '';
      block.querySelector('.al-s-at').value = values.at ? toLocalInput(values.at) : '';
      block.querySelector('.al-s-no').value = values.number || '';
    }
    renumberStops(container.id, kind);
    return block;
  };
  document.getElementById('al-add-pickup').addEventListener('click', () => addStopBlock('pickup'));
  document.getElementById('al-add-delivery').addEventListener('click', () => addStopBlock('delivery'));
  form.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-stop]');
    if (!btn) return;
    const block = btn.closest('.al-stop-block');
    const container = block.parentElement;
    const kind = container.id === 'al-pickups' ? 'pickup' : 'delivery';
    // Per-stop remove (owner, 2026-12-12): EVERY stop block — the
    // first one included — carries its own Remove that removes
    // exactly that stop. The last remaining stop of a kind stays:
    // a load must keep at least one pickup and one delivery.
    if (container.querySelectorAll('.al-stop-block').length <= 1) {
      toast('A load needs at least one ' + kind + '.', 'err');
      return;
    }
    block.remove();
    renumberStops(container.id, kind);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const readBlock = (b) => ({
      location: b.querySelector('.al-s-loc').value.trim(),
      warehouse: b.querySelector('.al-s-wh').value.trim() || undefined,
      // Appointment times are facility wall-clock times (owner rule,
      // 2026-11-23): the time typed is the time, in every timezone.
      // Send the naive value as-is — converting through the browser's
      // timezone shifted appointments by hours whenever the admin and
      // the driver were in different zones.
      at: b.querySelector('.al-s-at').value ? (b.querySelector('.al-s-at').value.length === 16 ? b.querySelector('.al-s-at').value + ':00' : b.querySelector('.al-s-at').value) : undefined,
      number: b.querySelector('.al-s-no').value.trim() || undefined,
    });
    const pickups = [...document.querySelectorAll('#al-pickups .al-stop-block')].map(readBlock);
    const deliveries = [...document.querySelectorAll('#al-deliveries .al-stop-block')].map(readBlock);
    const p0 = pickups[0];
    const dN = deliveries[deliveries.length - 1];
    const body = {
      // Empty selection = "Unassigned" (edit mode only): send null so
      // the server takes the load off its driver (owner, 2026-11-24).
      driverId: document.getElementById('al-driver').value === '' ? null : Number(document.getElementById('al-driver').value),
      reference: document.getElementById('al-ref').value.trim(),
      pickupLocation: p0.location,
      pickupWarehouse: p0.warehouse,
      pickupAt: p0.at,
      pickupTimezone: browserTimezone(),
      pickupNumber: p0.number,
      deliveryLocation: dN.location,
      deliveryWarehouse: dN.warehouse,
      deliveryAt: dN.at,
      deliveryTimezone: browserTimezone(),
      deliveryNumber: dN.number,
      notes: document.getElementById('al-notes').value.trim() || undefined,
      stops: { pickups, deliveries },
    };
    try {
      if (state.editingLoadId) {
        await api('/api/admin/loads/' + state.editingLoadId + '/edit', { method: 'POST', body: JSON.stringify(body) });
        toast('Load updated.', 'ok');
      } else {
        await api('/api/admin/loads', { method: 'POST', body: JSON.stringify(body) });
        toast('Load assigned.', 'ok');
      }
      state.editingLoadId = null;
      renderAdminView('loads');
    } catch (err) { showError(err); }
  });

  main.querySelectorAll('[data-edit-load]').forEach((b) => b.addEventListener('click', () => {
    const l = list.find((x) => String(x.id) === b.dataset.editLoad);
    if (!l) return;
    state.editingLoadId = l.id;
    // Unassign support (owner, 2026-11-24): in edit mode the Driver
    // dropdown gains an "Unassigned" choice, so a cancelled load can
    // be taken off its driver and then deleted from the list. The
    // select's `required` must go, or the browser blocks saving with
    // Unassigned picked.
    const driverSel = document.getElementById('al-driver');
    if (!driverSel.querySelector('option[value=""]')) {
      const un = document.createElement('option');
      un.value = '';
      un.textContent = 'Unassigned';
      driverSel.prepend(un);
    }
    driverSel.required = false;
    driverSel.value = l.driverId != null ? String(l.driverId) : '';
    document.getElementById('al-ref').value = l.reference || '';
    // Fill by block POSITION, not by input id (owner, 2026-12-12):
    // any stop block — the primary ones included — can have been
    // removed earlier in the session, which would orphan the ids.
    // At this point the form holds exactly one block of each kind:
    // the first pickup block carries the load's pickup fields and
    // the last delivery block its delivery fields.
    const fillStopBlock = (block, loc, wh, at, tz, no) => {
      if (!block) return;
      block.querySelector('.al-s-loc').value = loc || '';
      block.querySelector('.al-s-wh').value = wh || '';
      block.querySelector('.al-s-at').value = toLocalInput(at, tz);
      block.querySelector('.al-s-no').value = no || '';
    };
    const pBlocks = document.querySelectorAll('#al-pickups .al-stop-block');
    fillStopBlock(pBlocks[0], l.pickupLocation, l.pickupWarehouse, l.pickupAt, l.pickupTimezone, l.pickupNumber);
    const dBlocks = document.querySelectorAll('#al-deliveries .al-stop-block');
    fillStopBlock(dBlocks[dBlocks.length - 1], l.deliveryLocation, l.deliveryWarehouse, l.deliveryAt, l.deliveryTimezone, l.deliveryNumber);
    document.getElementById('al-notes').value = l.notes || '';
    // Multi-stop loads: rebuild the extra stop blocks. Extra pickups
    // append after Pickup 1; extra deliveries go BEFORE the final
    // delivery block (which holds the load's delivery fields), so the
    // on-screen order stays the travel order.
    if (l.stops) {
      (l.stops.pickups || []).slice(1).forEach((s) => addStopBlock('pickup', s));
      [...(l.stops.deliveries || []).slice(0, -1)].reverse().forEach((s) => addStopBlock('delivery', s, true));
    }
    form.closest('.card').querySelector('h2').textContent = 'Edit load ' + (l.reference || '');
    form.querySelector('button[type="submit"]').textContent = 'Save changes';
    let cancelBtn = document.getElementById('cancelEditBtn');
    if (!cancelBtn) {
      cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost';
      cancelBtn.id = 'cancelEditBtn';
      cancelBtn.textContent = 'Close';
      cancelBtn.style.marginLeft = '8px';
      form.querySelector('button[type="submit"]').after(cancelBtn);
      cancelBtn.addEventListener('click', () => { state.editingLoadId = null; renderAdminView('loads'); });
    }
    setAssignOpen(true);
    assignCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));

  main.querySelectorAll('[data-delete-load]').forEach((b) => b.addEventListener('click', async () => {
    const l = list.find((x) => String(x.id) === b.dataset.deleteLoad);
    if (!(await confirmModal({ title: 'Delete load', message: 'Delete load ' + (l ? l.reference : '') + '? This removes the load completely, and it stays deleted — it will not come back from email imports. This can\'t be undone.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/loads/' + b.dataset.deleteLoad, { method: 'DELETE' });
      toast('Load deleted.', 'ok');
      renderAdminView('loads');
    } catch (err) { showError(err); }
  }));

  main.querySelectorAll('[data-complete-load]').forEach((b) => b.addEventListener('click', async () => {
    // Two-step in-page confirm (native window.confirm is auto-dismissed
    // by some browsers, which silently cancelled the action).
    if (b.dataset.armed !== '1') {
      b.dataset.armed = '1';
      b.textContent = 'Confirm complete?';
      setTimeout(() => { if (b.isConnected) { b.dataset.armed = ''; b.textContent = 'Complete'; } }, 5000);
      return;
    }
    try {
      await api('/api/admin/loads/' + b.dataset.completeLoad + '/status', { method: 'POST', body: JSON.stringify({ status: 'completed' }) });
      toast('Load marked completed.', 'ok');
      renderAdminView('loads');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-reopen-load]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Reopen load', message: 'Reopen this load? It becomes active again for the driver.', confirmLabel: 'Reopen' }))) return;
    try {
      await api('/api/admin/loads/' + b.dataset.reopenLoad + '/status', { method: 'POST', body: JSON.stringify({ status: 'active' }) });
      toast('Load reopened.', 'ok');
      renderAdminView('loads');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-reactivate-load]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api('/api/admin/loads/' + b.dataset.reactivateLoad + '/status', { method: 'POST', body: JSON.stringify({ status: 'active' }) });
      toast('Load reactivated.', 'ok');
      renderAdminView('loads');
    } catch (err) { showError(err); }
  }));
}

/* ---------- Documents (fleet-wide) ---------- */
/* ---------- Documents ---------- */
/* Full-page paperwork background + liquid glass, same fixed-layer
   pattern as Rate Cons (see ensureRcBgLayer). */
function ensureDocsBgLayer() {
  if (!document.getElementById('docsBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'docsBgLayer';
    document.body.prepend(layer);
  }
}
function removeDocsBgLayer() {
  const layer = document.getElementById('docsBgLayer');
  if (layer) layer.remove();
}
function ensurePayrollBgLayer() {
  if (!document.getElementById('payrollBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'payrollBgLayer';
    document.body.prepend(layer);
  }
}
function removePayrollBgLayer() {
  const layer = document.getElementById('payrollBgLayer');
  if (layer) layer.remove();
}

// Click-anywhere-to-compact: registered by viewDocuments, replaced on
// every visit. It self-guards on #docsPage existing, so it stays inert
// on other views. Clicks on the type buttons, inside an open panel, in
// the send bar or in the send window do not compact.
let docsCompactHandler = null;
function setDocsCompactHandler(fn) {
  if (docsCompactHandler) document.removeEventListener('click', docsCompactHandler);
  docsCompactHandler = fn;
  if (fn) document.addEventListener('click', fn);
}

async function viewDocuments(main) {
  document.body.classList.add('docs-bg');
  ensureDocsBgLayer();
  const [docs, loads, outlook, folderDrivers] = await Promise.all([
    api('/api/admin/documents'),
    api('/api/admin/loads').catch(() => []),
    api('/api/admin/outlook/status').catch(() => ({ configured: false, connected: false, email: null })),
    api('/api/admin/drivers').catch(() => []),
  ]);
  if (state.docsFolder === null) {
    // Folder list first (owner, 2026-11-19): driver cards only; the
    // Documents page below opens inside the picked driver's folder.
    const allLoads = Array.isArray(loads) ? loads : [];
    const allDocs = Array.isArray(docs) ? docs : [];
    const units = await driverUnitsById();
    const cards = (Array.isArray(folderDrivers) ? folderDrivers : []).map((d) => {
      const mine = allLoads.filter((l) => String(l.driverId) === String(d.id));
      const mineIds = new Set(mine.map((l) => l.id));
      const docCount = allDocs.filter((x) => x.loadId != null && mineIds.has(x.loadId)).length +
        allDocs.filter((x) => x.loadId == null && String(x.driverId) === String(d.id) &&
          (x.kind === 'receipt' || (x.kind === 'fuel_receipt' && x.category && x.category !== 'fuel'))).length;
      return folderCardHtml(d.id, d.name, folderUnitsSub(units, d.id),
        folderStatHtml('Loads', mine.length) + folderStatHtml('Documents', docCount));
    });
    // Documents belong to the LOAD (owner, 2026-12-12): a load with
    // no driver must not vanish from Documents — it gets an
    // Unassigned folder, same as the Loads page, so its paperwork
    // stays visible (and intact) until it is reassigned.
    const unassignedLoads = allLoads.filter((l) => !l.driverId);
    if (unassignedLoads.length) {
      const unIds = new Set(unassignedLoads.map((l) => l.id));
      const unDocCount = allDocs.filter((x) => x.loadId != null && unIds.has(x.loadId)).length;
      cards.push(folderCardHtml('unassigned', 'Unassigned', 'Loads with no driver yet',
        folderStatHtml('Loads', unassignedLoads.length) + folderStatHtml('Documents', unDocCount)));
    }
    renderFolderList(main, 'Documents', 'Pick a driver to open his documents.', cards.join(''), (key) => {
      state.docsFolder = key;
      viewDocuments(main);
    });
    return;
  }
  const KINDS = {
    pickup: { kinds: ['pickup_bol'], label: 'Pickup BOLs', empty: 'No pickup BOLs yet' },
    unit: { kinds: ['unit_picture'], label: 'Unit Pictures', empty: 'No unit pictures yet' },
    seal: { kinds: ['seal_picture'], label: 'Seal Pictures', empty: 'No seal pictures yet' },
    load: { kinds: ['load_picture'], label: 'Load Pictures', empty: 'No load pictures yet' },
    fuel: { kinds: ['fuel_receipt', 'receipt'], label: 'Fuel Receipts', empty: 'No fuel receipts yet' },
    expenses: { kinds: ['receipt', 'fuel_receipt'], label: 'Expenses', empty: 'No expense receipts yet' },
    delivery: { kinds: ['delivery_bol'], label: 'Delivery BOL', empty: 'No delivery BOL yet' },
  };
  const TYPE_ORDER = ['pickup', 'unit', 'seal', 'load', 'fuel', 'expenses', 'delivery'];
  const docList = (Array.isArray(docs) ? docs : []).filter(d => d.loadId != null && TYPE_ORDER.some(t => KINDS[t].kinds.includes(d.kind)));
  const loadList = (Array.isArray(loads) ? loads : []).filter(l => l && l.reference);
  const byLoad = new Map();
  for (const d of docList) {
    if (!byLoad.has(d.loadId)) byLoad.set(d.loadId, []);
    byLoad.get(d.loadId).push(d);
  }
  // EVERY load gets a document section here — active and completed,
  // with or without papers yet (owner, 2026-11-17: "every load we
  // have, mine and Arsh's, all of them"). Ordered latest trip first:
  // newest pickup on top, oldest at the bottom.
  const tripTime = (l) => {
    for (const v of [l.pickupAt, l.deliveryAt, l.createdAt]) {
      const t = Date.parse(v || '');
      if (!Number.isNaN(t)) return t;
    }
    return 0;
  };
  const shownAll = loadList.slice().sort((a, b) => tripTime(b) - tripTime(a));
  const shown = state.docsFolder === 'unassigned'
    ? shownAll.filter((l) => !l.driverId)
    : shownAll.filter((l) => String(l.driverId) === String(state.docsFolder));
  const folderDriverName = (() => {
    if (state.docsFolder === 'unassigned') return 'Unassigned';
    const d = (Array.isArray(folderDrivers) ? folderDrivers : []).find((x) => String(x.id) === String(state.docsFolder));
    return d ? d.name : 'Driver';
  })();
  // Expense receipts with NO load (owner, 2026-11-30): a driver can
  // upload an expense receipt from the app while no load is
  // assigned. Those were saved but invisible here — this page only
  // showed papers grouped under a load — so they get their own
  // Expenses card below. FUEL receipts do NOT go in it (owner's
  // rule: expenses only); unattached fuel still counts in Trucks.
  // The app files every receipt upload as kind 'fuel_receipt' and
  // separates fuel from expenses by the category chip the driver
  // picks (fuel / tolls / parking / repairs / other) — so expenses
  // here = a non-fuel category, plus any 'receipt'-kind document.
  const expenseDocs = (Array.isArray(docs) ? docs : []).filter(d =>
    d.loadId == null && String(d.driverId) === String(state.docsFolder) &&
    (d.kind === 'receipt' || (d.kind === 'fuel_receipt' && d.category && d.category !== 'fuel')));
  const docById = new Map(docList.map(d => [d.id, d]));
  for (const d of expenseDocs) docById.set(d.id, d);
  const selected = new Set();
  const shortPlace = (a) => (a || '').split(',').pop().replace(/\s*\d{5}(-\d{4})?\s*$/, '').trim();
  // Fuel vs Expenses split (owner, 2026-12-12): the app files every
  // receipt as kind 'fuel_receipt' with the category the driver
  // picked at upload. Fuel receipts show in the Fuel section ONLY;
  // every other picked category (scale ticket, truck wash, tolls,
  // parking, repairs, other…) shows in the Expenses section. A bare
  // 'receipt'-kind document counts as an expense (the same
  // convention as the no-load Expenses card below); a category-less
  // 'fuel_receipt' is fuel (portal fuel uploads carry no category).
  const isReceiptKind = (d) => d.kind === 'fuel_receipt' || d.kind === 'receipt';
  const isFuelReceiptDoc = (d) => {
    if (!isReceiptKind(d)) return false;
    const cat = String(d.category || '').trim().toLowerCase();
    if (cat === 'fuel') return true;
    if (cat !== '') return false;
    return d.kind === 'fuel_receipt';
  };
  const typeDocs = (loadId, t) => {
    const all = byLoad.get(loadId) || [];
    if (t === 'fuel') return all.filter(isFuelReceiptDoc);
    if (t === 'expenses') return all.filter(d => isReceiptKind(d) && !isFuelReceiptDoc(d));
    return all.filter(d => KINDS[t].kinds.includes(d.kind));
  };
  // Nothing opens by itself — every panel stays closed until its
  // type button is tapped (owner's rule, 2026-11-15).
  const openKey = null;

  const docRow = (d) => {
    const meta = [d.driverName || null, d.amountCents != null ? fmtMoney(d.amountCents) : null, fmtDate(d.createdAt)].filter(Boolean).join(' • ');
    return '<div class="doc-row"><input type="checkbox" data-doc-check="' + d.id + '">' +
      '<div class="doc-row-main"><div class="doc-row-title">' + esc(d.label || d.filename || '—') + '</div>' +
      '<div class="muted small">' + esc(meta) + '</div></div>' +
      '<button class="btn btn-ghost btn-sm" data-doc-view="' + d.id + '">View</button>' +
      '<button class="btn btn-ghost btn-sm" data-doc-dl="' + d.id + '">Download</button></div>';
  };
  const panelHtml = (load, t) => {
    const items = typeDocs(load.id, t);
    const key = load.id + ':' + t;
    return '<div class="doc-panel" data-doc-panel="' + key + '"' + (key === openKey ? '' : ' hidden') + '>' +
      (items.length
        ? '<label class="doc-selectall"><input type="checkbox" data-doc-all="' + key + '"> Select all</label>' + items.map(docRow).join('')
        : '<p class="empty">' + KINDS[t].empty + '</p>') +
      '<div class="doc-upload"><label class="btn btn-ghost btn-sm">+ Upload file<input type="file" hidden data-doc-upload="' + load.id + ':' + KINDS[t].kinds[0] + '"></label></div></div>';
  };
  const sectionHtml = (load) => {
    const badge = load.bolStatus
      ? '<span class="pill ' + (String(load.bolStatus).toLowerCase() === 'clean' ? 'green' : 'red') + '">BOL: ' + esc(String(load.bolStatus).toUpperCase()) + '</span>'
      : '';
    const statusPill = load.status === 'active'
      ? '<span class="doc-status"><span class="dot"></span>Active load</span>'
      : load.status === 'completed'
        ? '<span class="doc-status done"><span class="dot"></span>Completed</span>'
        : (load.status ? '<span class="doc-status done"><span class="dot"></span>' + esc(String(load.status)) + '</span>' : '');
    const equip = [load.truckUnit ? 'Truck ' + load.truckUnit : null, load.trailerUnit ? 'Trailer ' + load.trailerUnit : null].filter(Boolean).join(' / ');
    return '<div class="card doc-load" data-ref="' + esc(load.reference) + '"><div class="doc-load-head"><div>' +
      '<div class="doc-load-ref">' + esc(load.reference) + '</div>' +
      '<div class="muted">' + esc(shortPlace(load.pickupLocation)) + ' → ' + esc(shortPlace(load.deliveryLocation)) +
      (load.driverName ? ' · ' + esc(load.driverName) : '') + (equip ? ' · ' + esc(equip) : '') + '</div>' +
      '<div class="muted small">Pickup ' + fmtDate(load.pickupAt) + ' → Delivery ' + fmtDate(load.deliveryAt) + '</div>' +
      '</div><div class="doc-load-side">' + statusPill + badge + '</div></div>' +
      '<div class="doc-btns">' + TYPE_ORDER.map(t =>
        '<button class="doc-btn' + (load.id + ':' + t === openKey ? ' active' : '') + '" data-doc-btn="' + load.id + ':' + t + '">' +
        KINDS[t].label + ' (' + typeDocs(load.id, t).length + ')</button>').join('') + '</div>' +
      TYPE_ORDER.map(t => panelHtml(load, t)).join('') + '</div>';
  };

  const expenseHtml =
    '<div class="card doc-expenses"><div class="doc-load-head"><div>' +
    '<div class="doc-load-ref">Expenses — no load</div>' +
    '<div class="muted">Expense receipts (tolls, parking, repairs, other) ' + esc(folderDriverName) + ' uploaded from the app with no load assigned. Fuel receipts are not kept here.</div>' +
    '</div></div>' +
    '<div class="doc-btns"><button class="doc-btn" data-doc-btn="expenses:receipt">Expense Receipts (' + expenseDocs.length + ')</button></div>' +
    '<div class="doc-panel" data-doc-panel="expenses:receipt" hidden>' +
    (expenseDocs.length
      ? '<label class="doc-selectall"><input type="checkbox" data-doc-all="expenses:receipt"> Select all</label>' + expenseDocs.map(docRow).join('')
      : '<p class="empty">No expense receipts yet</p>') +
    '</div></div>';

  main.innerHTML = '<div class="docs-page" id="docsPage">' +
    '<button class="btn btn-ghost btn-sm folder-back" type="button" id="docsFolderBack">← All drivers</button>' +
    '<div class="rc-head"><h1>' + esc(folderDriverName) + ' — Documents</h1>' +
    '<input id="docsSearch" class="docs-search" type="search" placeholder="Search load # — e.g. 2038499" autocomplete="off"></div>' +

    '<p class="docs-quote">“Every mile counts. Every paper proves it.”</p>' +
    expenseHtml +
    (shown.length ? shown.map(sectionHtml).join('') : (expenseDocs.length ? '' : '<div class="card"><p class="empty">No documents yet.</p></div>')) +
    '<p class="docs-nomatch" id="docsNoMatch" hidden>No load matches that number.</p>' +
    '<div class="docs-sendbar" id="docsSendBar" hidden><span id="docsSendCount"></span>' +
    '<button class="btn" id="docsSendOpen">Send to broker</button>' +
    '<button class="btn btn-danger" id="docsDeleteSelected">Delete</button>' +
    '<button class="btn btn-ghost" id="docsSendClear">Clear</button></div></div>';

  document.getElementById('docsFolderBack').addEventListener('click', () => { state.docsFolder = null; viewDocuments(main); });
  const docsSearch = document.getElementById('docsSearch');
  if (docsSearch) docsSearch.addEventListener('input', () => {
    const q = docsSearch.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
    let visible = 0;
    main.querySelectorAll('.doc-load').forEach((card) => {
      const ref = (card.dataset.ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const show = !q || ref.indexOf(q) !== -1;
      card.style.display = show ? '' : 'none';
      if (show) visible++;
    });
    const none = document.getElementById('docsNoMatch');
    if (none) none.hidden = !(q && visible === 0);
  });

  const updateSendBar = () => {
    const bar = document.getElementById('docsSendBar');
    if (!bar) return;
    bar.hidden = selected.size === 0;
    const count = document.getElementById('docsSendCount');
    if (count) count.textContent = selected.size + ' file' + (selected.size === 1 ? '' : 's') + ' selected';
  };

  main.querySelectorAll('[data-doc-btn]').forEach(b => b.addEventListener('click', () => {
    const key = b.dataset.docBtn;
    const loadId = key.split(':')[0];
    const panel = main.querySelector('[data-doc-panel="' + key + '"]');
    const willOpen = panel.hidden;
    main.querySelectorAll('[data-doc-panel]').forEach(p => { if (p.dataset.docPanel.split(':')[0] === loadId) p.hidden = true; });
    main.querySelectorAll('[data-doc-btn]').forEach(x => { if (x.dataset.docBtn.split(':')[0] === loadId) x.classList.remove('active'); });
    if (willOpen) { panel.hidden = false; b.classList.add('active'); }
  }));
  main.querySelectorAll('[data-doc-upload]').forEach(inp => inp.addEventListener('change', async () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    const parts = String(inp.dataset.docUpload).split(':');
    const fd = new FormData();
    fd.append('file', f);
    fd.append('kind', parts[1]);
    fd.append('loadId', parts[0]);
    try {
      await api('/api/admin/documents', { method: 'POST', body: fd });
      toast('File uploaded.', 'ok');
      renderAdminView('documents');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-doc-check]').forEach(c => c.addEventListener('change', () => {
    const id = Number(c.dataset.docCheck);
    if (c.checked) selected.add(id); else selected.delete(id);
    updateSendBar();
  }));
  main.querySelectorAll('[data-doc-all]').forEach(c => c.addEventListener('change', () => {
    const panel = c.closest('.doc-panel');
    panel.querySelectorAll('[data-doc-check]').forEach(x => {
      x.checked = c.checked;
      const id = Number(x.dataset.docCheck);
      if (c.checked) selected.add(id); else selected.delete(id);
    });
    updateSendBar();
  }));
  main.querySelectorAll('[data-doc-view]').forEach(b => b.addEventListener('click', () => {
    const d = docById.get(Number(b.dataset.docView));
    if (d) downloadFile(d.url, d.filename, true, d.mimeType);
  }));
  // Download (owner, 2026-12-12): next to View in EVERY document
  // section — saves the actual file (download-token route inside
  // downloadFile) instead of opening the viewer.
  main.querySelectorAll('[data-doc-dl]').forEach(b => b.addEventListener('click', () => {
    const d = docById.get(Number(b.dataset.docDl));
    if (d) downloadFile(d.url, d.filename, false, d.mimeType);
  }));

  setDocsCompactHandler((e) => {
    const page = document.getElementById('docsPage');
    if (!page) return;
    if (document.getElementById('docsModal')) return;
    if (e.target.closest('[data-doc-btn]') || e.target.closest('.doc-panel') || e.target.closest('#docsSendBar') || e.target.closest('#docsSearch')) return;
    page.querySelectorAll('[data-doc-panel]').forEach(p => { p.hidden = true; });
    page.querySelectorAll('[data-doc-btn]').forEach(x => x.classList.remove('active'));
  });

  /* ----- Send to broker ----- */
  const closeSendModal = () => { const m = document.getElementById('docsModal'); if (m) m.remove(); };
  const connectOutlook = async () => {
    try {
      const res = await api('/api/admin/outlook/auth-url');
      window.open(res.url, '_blank');
      toast('Sign in to Microsoft in the new tab, then come back here.', 'ok');
    } catch (err) { showError(err); }
  };
  const loadConversations = async () => {
    const body = document.getElementById('docsModalBody');
    if (!body) return;
    if (!outlook.configured) { body.innerHTML = '<p class="muted">Outlook email is not set up on the server yet.</p>'; return; }
    if (!outlook.connected) {
      body.innerHTML = '<p class="muted">Connect your Outlook mailbox — then pick the broker conversation and send the files in that thread.</p>' +
        '<div class="form-actions"><button class="btn btn-sm" id="docsOutlookConnect">Connect Outlook</button></div>';
      document.getElementById('docsOutlookConnect').addEventListener('click', connectOutlook);
      return;
    }
    body.innerHTML = '<p class="muted">Loading your inbox…</p>';
    try {
      const convs = await api('/api/admin/outlook/conversations');
      const list = Array.isArray(convs) ? convs : [];
      body.innerHTML = '<p class="small muted">Connected as <strong>' + esc(outlook.email || '') + '</strong> — tap the conversation to send to.</p>' +
        (list.length
          ? '<input id="docsConvSearch" class="docs-search" type="search" placeholder="Search broker — name, email or subject" autocomplete="off" style="width:100%;margin-bottom:10px">' +
            list.map(c => '<button class="conv-row" data-conv="' + esc(c.conversationId) + '"><span class="conv-main">' +
            '<span class="conv-name">' + esc(c.fromName || c.fromEmail || '') + '</span>' +
            '<span class="conv-subject">' + esc(c.subject || '') + '</span>' +
            '<span class="conv-snippet muted small">' + esc(c.snippet || '') + '</span></span>' +
            '<span class="conv-date muted small">' + fmtDate(c.lastAt) + '</span></button>').join('') +
            '<p class="empty" id="docsConvNone" hidden>No conversation matches that search.</p>'
          : '<p class="empty">No conversations in your inbox yet.</p>');
      body.querySelectorAll('[data-conv]').forEach(b => b.addEventListener('click', () => loadThread(b.dataset.conv)));
      const convSearch = document.getElementById('docsConvSearch');
      if (convSearch) convSearch.addEventListener('input', () => {
        const q = convSearch.value.trim().toLowerCase();
        let visible = 0;
        body.querySelectorAll('[data-conv]').forEach((row) => {
          const show = !q || row.textContent.toLowerCase().includes(q);
          row.style.display = show ? '' : 'none';
          if (show) visible++;
        });
        const none = document.getElementById('docsConvNone');
        if (none) none.hidden = !(q && visible === 0);
      });
    } catch (err) {
      body.innerHTML = '<p class="muted">' + esc(err.message || 'Could not load conversations.') + '</p>';
    }
  };
  const loadThread = async (conversationId) => {
    const body = document.getElementById('docsModalBody');
    if (!body) return;
    body.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const t = await api('/api/admin/outlook/thread?conversationId=' + encodeURIComponent(conversationId));
      const files = [...selected].map(id => docById.get(id)).filter(Boolean);
      body.innerHTML = '<button class="btn btn-ghost btn-sm" id="docsThreadBack">← All conversations</button>' +
        '<p class="small" style="margin-top:10px">To: ' + ((t.recipients && t.recipients.length)
          ? t.recipients.map(r => '<strong>' + esc(r.name || '') + '</strong> &lt;' + esc(r.email || '') + '&gt;').join(', ')
          : '<strong>' + esc(t.toName || '') + '</strong> &lt;' + esc(t.toEmail || '') + '&gt;') + '<br>' +
        '<span class="muted">' + esc(t.subject || '') + '</span></p>' +
        '<div class="thread-list">' + (t.messages || []).map(m =>
          '<div class="thread-msg' + (m.mine ? ' mine' : '') + '"><div><strong>' + esc(m.fromName || '') + '</strong> ' +
          '<span class="muted small">' + fmtDate(m.at) + '</span></div>' +
          '<div class="thread-text">' + esc(m.text || '') + '</div></div>').join('') + '</div>' +
        '<div class="field"><label>Message</label><textarea id="docsSendText" rows="3" placeholder="Add a note for the broker…"></textarea></div>' +
        '<p class="small"><strong>Files attached (' + files.length + '):</strong><br>' + files.map(f => esc(f.filename || f.label || '')).join('<br>') + '</p>' +
        '<div class="form-actions"><button class="btn" id="docsSendNow">Send</button></div>' +
        '<p id="docsSendResult" class="small mt"></p>';
      document.getElementById('docsThreadBack').addEventListener('click', loadConversations);
      document.getElementById('docsSendNow').addEventListener('click', async () => {
        const btn = document.getElementById('docsSendNow');
        btn.disabled = true;
        btn.textContent = 'Sending…';
        try {
          await api('/api/admin/outlook/send-documents', {
            method: 'POST',
            body: JSON.stringify({ conversationId, body: document.getElementById('docsSendText').value, documentIds: [...selected] }),
          });
          toast('Sent to ' + ((t.recipients && t.recipients.length > 1)
            ? (t.recipients[0].name || t.recipients[0].email) + ' and ' + (t.recipients.length - 1) + ' other' + (t.recipients.length === 2 ? '' : 's')
            : (t.toName || 'the broker')) + ' with ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '.', 'ok');
          selected.clear();
          main.querySelectorAll('[data-doc-check]').forEach(x => { x.checked = false; });
          updateSendBar();
          closeSendModal();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = 'Send';
          const res = document.getElementById('docsSendResult');
          if (res) res.innerHTML = '<span style="color:#f87171">' + esc(err.message || 'Send failed.') + '</span>' +
            (/reconnect/i.test(err.message || '') ? ' <button class="btn btn-sm" id="docsReconnect">Reconnect Outlook</button>' : '');
          const rc = document.getElementById('docsReconnect');
          if (rc) rc.addEventListener('click', connectOutlook);
        }
      });
    } catch (err) {
      body.innerHTML = '<p class="muted">' + esc(err.message || 'Could not load the conversation.') + '</p>';
    }
  };
  const openSendModal = () => {
    closeSendModal();
    const modal = document.createElement('div');
    modal.id = 'docsModal';
    modal.className = 'docs-modal-backdrop';
    modal.innerHTML = '<div class="docs-modal"><div class="docs-modal-head"><strong>Send to broker</strong>' +
      '<button class="btn btn-ghost btn-sm" id="docsModalClose">✕</button></div><div id="docsModalBody"><p class="muted">Loading…</p></div></div>';
    document.body.appendChild(modal);
    document.getElementById('docsModalClose').addEventListener('click', closeSendModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeSendModal(); });
    loadConversations();
  };
  document.getElementById('docsSendOpen').addEventListener('click', openSendModal);
  document.getElementById('docsSendClear').addEventListener('click', () => {
    selected.clear();
    main.querySelectorAll('[data-doc-check]').forEach(x => { x.checked = false; });
    updateSendBar();
  });
  document.getElementById('docsDeleteSelected').addEventListener('click', async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const ok = await confirmModal({
      title: 'Delete documents',
      message: 'Delete ' + ids.length + ' selected file' + (ids.length === 1 ? '' : 's') + '? This cannot be undone.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!ok) return;
    try {
      for (const id of ids) {
        await api('/api/admin/documents/' + id, { method: 'DELETE' });
      }
      selected.clear();
      toast(ids.length + ' file' + (ids.length === 1 ? '' : 's') + ' deleted.', 'ok');
      renderAdminView('documents');
    } catch (err) { showError(err); }
  });
}

/* ---------- Payroll (admin) ---------- */
/* Per-driver folders over the money photo — the same picture the
   driver's app Payroll tab uses. A trip starts as the driver's own
   sheet ("Trip sheet received"); dispatch answers with a final
   statement the driver approves or rejects (reason required); only
   an approved statement can be marked Paid, after he is actually
   paid outside the app. Completed trips keep BOTH documents open. */
const PAYROLL_STATUS = {
  received: { label: 'Trip sheet received', cls: 'gold' },
  statement_uploaded: { label: 'PENDING — waiting for driver', cls: 'gold' },
  approved: { label: 'Approved — ready to pay', cls: 'blue' },
  rejected: { label: 'Rejected by driver', cls: 'red' },
  paid: { label: 'PAID', cls: 'green' },
};
function payrollMoney(v) { return v == null ? '—' : fmtMoney(v); }
function payrollMiles(v) { return v == null ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' mi'; }

async function viewPayroll(main) {
  document.body.classList.add('payroll-bg');
  ensurePayrollBgLayer();
  if (state.payrollFolder === null) {
    const drivers = await api('/api/admin/payroll/drivers').catch(() => []);
    const cards = (Array.isArray(drivers) ? drivers : []).map((d) => {
      const sub = [d.truck && d.truck.unitNumber ? 'Truck ' + d.truck.unitNumber : '', d.trailer && d.trailer.unitNumber ? 'Trailer ' + d.trailer.unitNumber : ''].filter(Boolean).join(' · ');
      return folderCardHtml(d.id, d.name, sub,
        folderStatHtml('Pending', d.payroll ? d.payroll.pendingCount : 0) +
        folderStatHtml('Paid total', fmtMoney(d.payroll ? d.payroll.paidTotalCents : 0)));
    });
    renderFolderList(main, 'Payroll', 'Pick a driver to open his payroll folder.', cards.join(''), (key) => {
      state.payrollFolder = key;
      state.payrollStatementDraft = null;
      viewPayroll(main);
    });
    return;
  }
  await renderPayrollDriver(main);
}

async function renderPayrollDriver(main) {
  const driverId = state.payrollFolder;
  const [drivers, trips] = await Promise.all([
    api('/api/admin/payroll/drivers').catch(() => []),
    api('/api/admin/payroll/trips?driverId=' + encodeURIComponent(driverId)).catch(() => []),
  ]);
  const me = (Array.isArray(drivers) ? drivers : []).find((d) => String(d.id) === String(driverId));
  if (!me) { state.payrollFolder = null; viewPayroll(main); return; }
  const bank = me.bank || {};
  const tripRows = (Array.isArray(trips) ? trips : []).map((t) => payrollTripHtml(t)).join('');
  main.innerHTML = '<div class="payroll-page">' +
    '<button class="btn btn-ghost btn-sm folder-back" type="button" id="payrollFolderBack">← All drivers</button>' +
    '<div class="payroll-head"><h1>' + esc(me.name) + ' — Payroll</h1>' +
    '<p class="muted">' + esc([me.truck && me.truck.unitNumber ? 'Truck ' + me.truck.unitNumber : '', me.trailer && me.trailer.unitNumber ? 'Trailer ' + me.trailer.unitNumber : ''].filter(Boolean).join(' · ')) + '</p></div>' +
    '<div class="card payroll-bank"><h3>Bank details</h3>' +
    '<div class="payroll-bank-grid">' +
    '<label>Bank name<input id="pb-bank" value="' + esc(bank.bankName || '') + '" placeholder="e.g. Bank of America"></label>' +
    '<label>Routing number<input id="pb-routing" value="' + esc(bank.routingNumber || '') + '" inputmode="numeric" autocomplete="off"></label>' +
    '<label>Account number<input id="pb-account" value="' + esc(bank.accountNumber || '') + '" inputmode="numeric" autocomplete="off"></label>' +
    '</div><button class="btn btn-sm" type="button" id="pb-save">Save bank details</button></div>' +
    '<div class="card"><h3>Trips &amp; statements</h3>' +
    (tripRows || '<p class="empty">No trip sheets yet. When ' + esc(me.name.split(' ')[0]) + ' finishes a trip, his sheet lands here.</p>') +
    '</div></div>';

  document.getElementById('payrollFolderBack').addEventListener('click', () => {
    state.payrollFolder = null;
    state.payrollStatementDraft = null;
    viewPayroll(main);
  });
  document.getElementById('pb-save').addEventListener('click', async () => {
    try {
      await api('/api/admin/drivers/' + driverId + '/bank', {
        method: 'POST',
        body: JSON.stringify({
          bankName: document.getElementById('pb-bank').value.trim(),
          routingNumber: document.getElementById('pb-routing').value.trim(),
          accountNumber: document.getElementById('pb-account').value.trim(),
        }),
      });
      toast('Bank details saved.', 'ok');
    } catch (e) { showError(e); }
  });
  wirePayrollTrips(main);
}

function payrollTripHtml(t) {
  const st = PAYROLL_STATUS[t.status] || { label: t.status, cls: '' };
  const dn = t.driverNumbers || {};
  const sn = t.statementNumbers || null;
  const nums = (n) =>
    '<div class="payroll-nums">' +
    '<span><small>Total miles</small><strong>' + payrollMiles(n.totalMiles) + '</strong></span>' +
    '<span><small>Total fuel</small><strong>' + payrollMoney(n.totalFuelCents) + '</strong></span>' +
    '<span><small>Expenses</small><strong>' + payrollMoney(n.expensesCents) + '</strong></span>' +
    (n.netPayCents !== undefined ? '<span><small>Net pay</small><strong>' + payrollMoney(n.netPayCents) + '</strong></span>' : '') +
    '</div>';
  const docBtn = (f, label) => f ? '<button class="btn btn-ghost btn-sm" type="button" data-payroll-view="' + esc(f.url || ('/files/' + f.fileId)) + '" data-payroll-name="' + esc(f.filename || '') + '" data-payroll-mime="' + esc(f.mimeType || '') + '">' + esc(label) + '</button>' : '';
  let action = '';
  if (t.status === 'received' || t.status === 'rejected') action = payrollStatementFormHtml(t);
  if (t.status === 'approved')
    action = '<div class="payroll-action"><p class="muted">The driver approved this statement. Pay him outside the app, then mark it paid.</p>' +
      '<button class="btn" type="button" data-payroll-paid="' + t.id + '">Mark paid</button></div>';
  return '<div class="payroll-trip" data-trip="' + t.id + '">' +
    '<div class="payroll-trip-head"><div><strong>' + esc(t.label || 'Trip sheet') + '</strong>' +
    '<div class="muted small">Submitted ' + fmtDate(t.createdAt) + '</div></div>' +
    '<span class="pill ' + st.cls + '">' + esc(st.label) + '</span></div>' +
    '<div class="payroll-cols"><div><h4>Driver\u2019s trip sheet</h4>' + nums(dn) +
    '<div class="payroll-docs">' + docBtn(t.sheet, 'View trip sheet') + '</div></div>' +
    '<div><h4>Final statement</h4>' + (sn ? nums(sn) : '<p class="muted">Not uploaded yet.</p>') +
    '<div class="payroll-docs">' + docBtn(t.statement, 'View statement') + '</div></div></div>' +
    (t.status === 'rejected' && t.rejectReason ? '<p class="payroll-reject"><strong>Driver rejected:</strong> ' + esc(t.rejectReason) + '</p>' : '') +
    action +
    '</div>';
}

/* The staged statement upload: pick a picture or file → it stages
   (nothing is sent) → click the staged file to view it → the server
   reads its numbers into the three boxes → adjust → the final
   "Upload statement" click is the only thing that saves + sends. */
function payrollStatementFormHtml(t) {
  const draft = state.payrollStatementDraft && state.payrollStatementDraft.tripId === t.id ? state.payrollStatementDraft : null;
  const val = (k) => draft && draft[k] != null ? draft[k] : '';
  return '<div class="payroll-action" data-stmt-form="' + t.id + '">' +
    '<h4>' + (t.status === 'rejected' ? 'Upload corrected statement' : 'Upload final statement') + '</h4>' +
    '<div class="payroll-stage-btns">' +
    '<button class="btn btn-ghost btn-sm" type="button" data-stmt-pick="' + t.id + '">Choose picture / file</button>' +
    '<span class="muted small">PDF or picture</span></div>' +
    '<input type="file" accept="image/*,application/pdf" data-stmt-file="' + t.id + '" hidden>' +
    (draft && draft.fileName
      ? '<button class="payroll-staged" type="button" data-stmt-view="' + t.id + '">📄 ' + esc(draft.fileName) + ' — tap to view</button>'
      : '<p class="muted small">No file picked yet — nothing uploads until you press Upload statement.</p>') +
    '<div class="payroll-nums-edit">' +
    '<label>Total miles<input type="number" step="0.1" min="0" data-stmt-num="totalMiles" value="' + esc(val('totalMiles')) + '" placeholder="Auto-read"></label>' +
    '<label>Total fuel $<input type="number" step="0.01" min="0" data-stmt-num="totalFuelDollars" value="' + esc(val('totalFuelDollars')) + '" placeholder="Auto-read"></label>' +
    '<label>Expenses $<input type="number" step="0.01" min="0" data-stmt-num="expensesDollars" value="' + esc(val('expensesDollars')) + '" placeholder="Auto-read"></label>' +
    '<label>Additions $<input type="number" step="0.01" min="0" data-stmt-num="additionsDollars" value="' + esc(val('additionsDollars')) + '"></label>' +
    '<label>Deductions $<input type="number" step="0.01" min="0" data-stmt-num="deductionsDollars" value="' + esc(val('deductionsDollars')) + '"></label>' +
    '<label>Net pay $<input type="number" step="0.01" min="0" data-stmt-num="netPayDollars" value="' + esc(val('netPayDollars')) + '" placeholder="Miles × $0.65"></label>' +
    '</div>' +
    '<button class="btn" type="button" data-stmt-send="' + t.id + '">Upload statement — send to driver for approval</button>' +
    '</div>';
}

function wirePayrollTrips(main) {
  main.querySelectorAll('[data-payroll-view]').forEach((b) => b.addEventListener('click', () => {
    // /files/:id requires the Bearer token — a bare window.open lands on
    // {"error":"Authentication required"} (owner report, 2026-11-27).
    // Route through the shared authenticated viewer, like every other
    // document in the portal.
    window.viewFile(b.dataset.payrollView, b.dataset.payrollName || undefined, b.dataset.payrollMime || undefined);
  }));
  main.querySelectorAll('[data-payroll-paid]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api('/api/admin/payroll/trips/' + b.dataset.payrollPaid + '/mark-paid', { method: 'POST', body: '{}' });
      toast('Marked paid. The driver got the notification.', 'ok');
      renderPayrollDriver(main);
    } catch (e) { showError(e); }
  }));
  main.querySelectorAll('[data-stmt-pick]').forEach((b) => b.addEventListener('click', () => {
    const input = main.querySelector('[data-stmt-file="' + b.dataset.stmtPick + '"]');
    if (input) input.click();
  }));
  main.querySelectorAll('[data-stmt-file]').forEach((input) => input.addEventListener('change', async () => {
    const tripId = input.dataset.stmtFile;
    const file = input.files && input.files[0];
    if (!file) return;
    const prev = state.payrollStatementDraft && state.payrollStatementDraft.tripId === Number(tripId) ? state.payrollStatementDraft : {};
    const draft = { ...prev, tripId: Number(tripId), file, fileName: file.name, objectUrl: URL.createObjectURL(file) };
    state.payrollStatementDraft = draft;
    renderPayrollDriver(main);
    // Read the staged file's numbers into the three boxes (the admin
    // can still adjust every one before sending).
    try {
      const fd = new FormData();
      fd.append('file', file);
      const det = await api('/api/admin/payroll/trips/' + tripId + '/statement-detect', { method: 'POST', body: fd });
      if (state.payrollStatementDraft === draft && det) {
        if (det.totalMiles != null && draft.totalMiles == null) draft.totalMiles = det.totalMiles;
        if (det.totalFuelCents != null && draft.totalFuelDollars == null) draft.totalFuelDollars = (det.totalFuelCents / 100).toFixed(2);
        if (det.expensesCents != null && draft.expensesDollars == null) draft.expensesDollars = (det.expensesCents / 100).toFixed(2);
        renderPayrollDriver(main);
      }
    } catch { /* detection is a helper only — the boxes stay typable */ }
  }));
  main.querySelectorAll('[data-stmt-view]').forEach((b) => b.addEventListener('click', () => {
    const draft = state.payrollStatementDraft;
    if (draft && draft.objectUrl) window.open(draft.objectUrl, '_blank');
  }));
  main.querySelectorAll('[data-stmt-form]').forEach((form) => {
    // Keep typed numbers in the draft so a re-render never loses them.
    form.querySelectorAll('[data-stmt-num]').forEach((input) => input.addEventListener('input', () => {
      const tripId = Number(form.dataset.stmtForm);
      if (!state.payrollStatementDraft || state.payrollStatementDraft.tripId !== tripId)
        state.payrollStatementDraft = { tripId };
      const v = input.value === '' ? null : Number(input.value);
      state.payrollStatementDraft[input.dataset.stmtNum] = Number.isFinite(v) ? v : null;
    }));
  });
  main.querySelectorAll('[data-stmt-send]').forEach((b) => b.addEventListener('click', async () => {
    const tripId = b.dataset.stmtSend;
    const draft = state.payrollStatementDraft;
    if (!draft || draft.tripId !== Number(tripId) || !draft.file) {
      toast('Pick the statement file first — it stages above, then press Upload statement.', 'error');
      return;
    }
    const num = (k) => draft[k] != null && draft[k] !== '' ? Number(draft[k]) : null;
    const cents = (k) => { const n = num(k); return n == null ? null : Math.round(n * 100); };
    try {
      const fd = new FormData();
      fd.append('file', draft.file);
      const miles = num('totalMiles'); if (miles != null) fd.append('totalMiles', String(miles));
      const fuel = cents('totalFuelDollars'); if (fuel != null) fd.append('totalFuelCents', String(fuel));
      const exp = cents('expensesDollars'); if (exp != null) fd.append('expensesCents', String(exp));
      const add = cents('additionsDollars'); if (add != null) fd.append('additionsCents', String(add));
      const ded = cents('deductionsDollars'); if (ded != null) fd.append('deductionsCents', String(ded));
      const net = cents('netPayDollars'); if (net != null) fd.append('netPayCents', String(net));
      await api('/api/admin/payroll/trips/' + tripId + '/statement', { method: 'POST', body: fd });
      state.payrollStatementDraft = null;
      toast('Statement sent to the driver for approval.', 'ok');
      renderPayrollDriver(main);
    } catch (e) { showError(e); }
  }));
}

/* ---------- Requests ---------- */
async function viewRequests(main) {
  document.body.classList.add('requests-bg'); // dispatch request-board photo + liquid glass (removed on view switch)
  ensureRequestsBgLayer();
  const reqs = await api('/api/admin/requests');
  const list = Array.isArray(reqs) ? reqs : [];
  const pending = list.filter(r => r.status === 'pending').length;
  renderAdminSidebar(pending);
  const typeLabel = (t) => String(t || '').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const card = (r) => {
    const color = driverColor(r.driverId);
    const initial = esc((String(r.driverName || '?').trim().charAt(0) || '?').toUpperCase());
    const pill = r.status === 'pending' ? '<span class="pill gold">Pending</span>'
      : r.status === 'approved' ? '<span class="pill green">Approved</span>' : '<span class="pill red">Denied</span>';
    let foot = '';
    if (r.status === 'pending') {
      foot = '<div class="dc-actions rq-actions">' +
        '<input class="rq-note" data-note="' + r.id + '" placeholder="Note — reason required if denying">' +
        '<button class="btn btn-sm" data-approve="' + r.id + '">Approve</button> ' +
        '<button class="btn btn-danger btn-sm" data-deny="' + r.id + '">Deny</button></div>';
    } else {
      foot = '<div class="rq-decided">' +
        (r.adminNote
          ? (r.status === 'denied'
            ? '<p class="rq-denied-reason">Decline reason: ' + esc(r.adminNote) + '</p>'
            : '<p class="small muted">Admin note: ' + esc(r.adminNote) + '</p>')
          : '') +
        '<p class="small muted">Decided ' + (r.decidedAt ? fmtDate(r.decidedAt) : '') + '</p></div>';
    }
    return '<div class="driver-card">' +
      '<div class="dc-stripe" style="background:' + color + '"></div>' +
      '<div class="dc-body">' +
      '<div class="dc-head"><span class="dc-avatar" style="background:' + color + '">' + initial + '</span>' +
      '<div><div class="dc-name">' + esc(r.driverName || '—') + '</div><div class="dc-sub">' + esc(typeLabel(r.type)) + '</div></div>' +
      pill + '</div>' +
      '<div class="rq-reason">' + esc(r.reason || '') + '</div>' +
      (r.details ? '<div class="rq-details">' + esc(r.details) + '</div>' : '') +
      '<div class="rq-amount">' + fmtMoney(r.amountCents) + '</div>' +
      foot +
      '</div></div>';
  };
  main.innerHTML = '<div class="rc-head"><h1>Requests</h1><span class="muted">' + pending + ' pending</span></div>' +
    (list.length ? '<div class="driver-grid">' + list.map(card).join('') + '</div>' : '<p class="empty">No requests yet.</p>');
  const decide = async (id, decision) => {
    const noteEl = main.querySelector('[data-note="' + id + '"]');
    try {
      await api('/api/admin/requests/' + id + '/decide', { method: 'POST', body: JSON.stringify({ decision, note: noteEl ? noteEl.value.trim() || undefined : undefined }) });
      toast('Request ' + decision + '.', 'ok');
      renderAdminView('requests');
    } catch (err) { showError(err); }
  };
  main.querySelectorAll('[data-approve]').forEach(b => b.addEventListener('click', () => decide(b.dataset.approve, 'approved')));
  main.querySelectorAll('[data-deny]').forEach(b => b.addEventListener('click', async () => {
    const id = b.dataset.deny;
    const noteEl = main.querySelector('[data-note="' + id + '"]');
    const reason = noteEl ? noteEl.value.trim() : '';
    if (!reason) {
      toast('Write the reason for declining in the note box first.', 'error');
      if (noteEl) noteEl.focus();
      return;
    }
    if (!(await confirmModal({ title: 'Deny request', message: 'Deny this request?\n\nReason: ' + reason, confirmLabel: 'Deny', danger: true }))) return;
    decide(id, 'denied');
  }));
}

/* ---------- Maintenance (admin) ---------- */
async function viewMaintenance(main) {
  document.body.classList.add('maintenance-bg'); // truck shop photo + liquid glass (removed on view switch)
  ensureMaintenanceBgLayer();
  const data = await api('/api/admin/maintenance');
  const trucks = (data && data.trucks) || [];
  const trailers = (data && data.trailers) || [];
  const log = (data && data.log) || [];
  const fmtMi = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US'));
  const fmtHrs = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 1 }));
  const statusPill = (s) => s === 'overdue' ? '<span class="pill red">Overdue</span>'
    : s === 'soon' ? '<span class="pill gold">Due soon</span>'
    : s === 'unset' ? '<span class="pill">Not set</span>' : '<span class="pill green">OK</span>';
  const barColor = (s) => s === 'overdue' ? '#DC2626' : s === 'soon' ? '#F2B705' : '#16A34A';
  const doneForm = (it, restartNote) =>
    '<form class="maint-done-form hidden" data-doneform="' + it.id + '">' +
    '<div class="form-grid">' +
    '<label>Cost $ <input name="cost" type="number" min="0" step="0.01" placeholder="0.00"></label>' +
    '<label>Shop <input name="shop" placeholder="Shop name"></label>' +
    '<label>Note <input name="note" placeholder="Optional"></label>' +
    '<label>Invoice <input name="file" type="file" accept="image/*,.pdf"></label>' +
    '</div>' +
    '<div class="form-actions"><button class="btn btn-sm" type="submit">Save — service done</button> ' +
    '<button class="btn-ghost btn-sm" type="button" data-donecancel="' + it.id + '">Cancel</button></div>' +
    '<p class="small muted">' + restartNote + '</p></form>';
  const lastForm = (it, kind) =>
    '<form class="maint-done-form hidden" data-lastform="' + it.id + '" data-kind="' + kind + '">' +
    '<div class="form-grid">' +
    '<label>Last done at (' + (kind === 'hrs' ? 'hours' : 'miles') + ') <input name="lastDoneVal" type="number" min="0" step="any" required placeholder="' + (kind === 'hrs' ? 'e.g. 11800' : 'e.g. 543400') + '"></label>' +
    '<label>Date (optional) <input name="lastDoneDate" type="date"></label>' +
    '</div>' +
    '<div class="form-actions"><button class="btn btn-sm" type="submit">Save</button> ' +
    '<button class="btn-ghost btn-sm" type="button" data-lastcancel="' + it.id + '">Cancel</button></div></form>';
  const itemActions = (it) =>
    '<div class="maint-actions">' +
    '<button class="btn btn-sm" data-done="' + it.id + '">Mark done</button> ' +
    '<button class="btn-ghost btn-sm" data-setlast="' + it.id + '">Set last done</button> ' +
    '<button class="btn-ghost btn-sm" data-remind="' + it.id + '" data-name="' + esc(it.name) + '">Remind driver</button> ' +
    '<button class="btn-ghost btn-sm" data-delitem="' + it.id + '" data-name="' + esc(it.name) + '">Delete</button></div>';
  const itemRow = (t, it) => {
    const left = it.status === 'unset' ? 'Set when it was last done to start tracking'
      : it.status === 'overdue' ? Math.abs(it.remainingMi).toLocaleString('en-US') + ' mi OVERDUE'
      : it.remainingMi.toLocaleString('en-US') + ' mi left';
    return '<div class="maint-item">' +
      '<div class="maint-item-top"><strong>' + esc(it.name) + '</strong>' + statusPill(it.status) +
      '<span class="maint-left">' + left + '</span></div>' +
      '<div class="maint-bar"><div class="maint-fill" style="width:' + (it.pct || 0) + '%;background:' + barColor(it.status) + '"></div></div>' +
      '<div class="maint-meta">Every ' + fmtMi(it.intervalMi) + ' mi' +
      (it.lastDoneMi !== null && it.lastDoneMi !== undefined ? ' · Last done at ' + fmtMi(it.lastDoneMi) + ' mi' + (it.lastDoneAt ? ' · ' + esc(String(it.lastDoneAt).slice(0, 10)) : '') : ' · Last done not recorded') +
      (it.drivenMi !== null && it.drivenMi !== undefined ? ' · Driven since: ' + fmtMi(it.drivenMi) + ' mi' : '') + '</div>' +
      itemActions(it) +
      doneForm(it, 'Saving restarts the counter from the truck\'s current miles (' + fmtMi(t.odometerMi) + ') and adds the cost to Cash Flow.') +
      lastForm(it, 'mi') +
      '</div>';
  };
  const itemRowHrs = (tr, it) => {
    const left = it.status === 'unset' ? 'Set when it was last done to start tracking'
      : it.status === 'overdue' ? fmtHrs(Math.abs(it.remainingHrs)) + ' hrs OVERDUE'
      : fmtHrs(it.remainingHrs) + ' hrs left';
    return '<div class="maint-item">' +
      '<div class="maint-item-top"><strong>' + esc(it.name) + '</strong>' + statusPill(it.status) +
      '<span class="maint-left">' + left + '</span></div>' +
      '<div class="maint-bar"><div class="maint-fill" style="width:' + (it.pct || 0) + '%;background:' + barColor(it.status) + '"></div></div>' +
      '<div class="maint-meta">Every ' + fmtHrs(it.intervalHrs) + ' hrs' +
      (it.lastDoneHrs !== null && it.lastDoneHrs !== undefined ? ' · Last done at ' + fmtHrs(it.lastDoneHrs) + ' hrs' + (it.lastDoneAt ? ' · ' + esc(String(it.lastDoneAt).slice(0, 10)) : '') : ' · Last done not recorded') +
      (it.usedHrs !== null && it.usedHrs !== undefined ? ' · Run since: ' + fmtHrs(it.usedHrs) + ' hrs' : '') + '</div>' +
      itemActions(it) +
      doneForm(it, 'Saving restarts the counter from the trailer\'s current reefer total hours (' + fmtHrs(tr.reeferHours) + ') and adds the cost to Cash Flow.') +
      lastForm(it, 'hrs') +
      '</div>';
  };
  const truckPanel = (t) => '<section class="maint-panel">' +
    '<div class="maint-panel-head"><div><span class="maint-unit">' + esc(t.unitNumber) + '</span> ' +
    '<span class="muted">' + esc(t.desc || '') + '</span></div>' +
    '<div class="maint-odo">' + fmtMi(t.odometerMi) + ' <span>mi · live from TRC</span></div></div>' +
    (t.items.length ? t.items.map((it) => itemRow(t, it)).join('') : '<p class="empty">No services tracked for this truck yet — tap + Add service above.</p>') +
    '</section>';
  const fmtWhen = (v) => {
    if (!v) return '';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? String(v).slice(0, 10)
      : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  };
  const trailerPanel = (tr) => {
    const hrsUpdatedAt = tr.reeferHoursUpdatedAt || tr.reeferHoursAt;
    const hrsSource = tr.reeferHoursSource || (hrsUpdatedAt ? 'Manual entry' : null);
    const autoSynced = hrsSource && hrsSource !== 'Manual entry';
    const hrsNote = hrsUpdatedAt
      ? (autoSynced
        ? 'Total hours auto-updated from ' + esc(hrsSource) + ' · last update ' + esc(fmtWhen(hrsUpdatedAt))
          + (tr.reeferEngineHours !== null && tr.reeferEngineHours !== undefined ? ' · Engine ' + fmtHrs(tr.reeferEngineHours) + ' hrs' : '')
          + '. Update hours below overrides manually.'
        : 'Hours entered manually · last update ' + esc(fmtWhen(hrsUpdatedAt)) + '.')
      : 'Reefer hours not entered yet — tap Update hours and type in the reefer\'s hour meter.';
    return '<section class="maint-panel">' +
    '<div class="maint-panel-head"><div><span class="maint-unit">' + esc(tr.unitNumber) + '</span> ' +
    '<span class="muted">' + esc(tr.desc || '') + '</span></div>' +
    '<div class="maint-odo">' + fmtHrs(tr.reeferHours) + ' <span>total hrs · reefer</span></div></div>' +
    '<div style="display:flex;gap:8px;align-items:center;margin:2px 0 10px;flex-wrap:wrap">' +
    '<button class="btn-ghost btn-sm" data-hours-open="' + tr.id + '">Update hours</button>' +
    '<span class="small muted">' + hrsNote + '</span></div>' +
    '<form class="maint-done-form hidden" data-hoursform="' + tr.id + '">' +
    '<div class="form-grid"><label>Reefer hours <input name="hours" type="number" min="0" step="any" required placeholder="e.g. 12480"></label></div>' +
    '<div class="form-actions"><button class="btn btn-sm" type="submit">Save hours</button> ' +
    '<button class="btn-ghost btn-sm" type="button" data-hours-cancel="' + tr.id + '">Cancel</button></div></form>' +
    (tr.items.length ? tr.items.map((it) => itemRowHrs(tr, it)).join('') : '<p class="empty">No services tracked for this trailer yet — tap + Add service above.</p>') +
    '</section>';
  };
  const unitOptions = (units, newLabel) => units.map((u) => '<option value="' + u.id + '">' + esc(u.unitNumber) + (u.desc ? ' — ' + esc(u.desc) : '') + '</option>').join('') +
    '<option value="__new__">＋ Add new ' + newLabel + '…</option>';
  const addSvcForm = (kind) => {
    const isTruck = kind === 'truck';
    const units = isTruck ? trucks : trailers;
    return '<form class="maint-addsvc hidden" data-addsvc="' + kind + '" style="margin:0 0 14px">' +
      '<div class="form-grid">' +
      '<label>' + (isTruck ? 'Truck' : 'Trailer') + ' <select name="unitId">' + unitOptions(units, isTruck ? 'truck' : 'trailer') + '</select></label>' +
      '<label>Service name <input name="name" required placeholder="' + (isTruck ? 'e.g. Drive Tires' : 'e.g. Reefer Service') + '"></label>' +
      '<label>Every (' + (isTruck ? 'miles' : 'hours') + ') <input name="interval" type="number" min="1" step="any" required placeholder="' + (isTruck ? 'e.g. 20000' : 'e.g. 1000') + '"></label>' +
      '<label>Last done at (' + (isTruck ? 'miles' : 'hours') + ', optional) <input name="lastDone" type="number" min="0" step="any" placeholder="Blank = not done yet"></label>' +
      '</div>' +
      '<div class="form-grid hidden" data-newunit="' + kind + '">' +
      '<label>New ' + (isTruck ? 'truck' : 'trailer') + ' — unit number <input name="newUnitNumber" placeholder="' + (isTruck ? 'e.g. 1303' : 'e.g. 532') + '"></label>' +
      '<label>Year <input name="newYear" type="number" min="1980" max="2100" placeholder="2022"></label>' +
      (isTruck
        ? '<label>Make <input name="newMake" placeholder="Kenworth"></label><label>Model <input name="newModel" placeholder="T680"></label>'
        : '<label>Kind <input name="newKind" placeholder="Reefer"></label>') +
      '</div>' +
      '<div class="form-actions"><button class="btn btn-sm" type="submit">Add service</button> ' +
      '<button class="btn-ghost btn-sm" type="button" data-addsvc-cancel="' + kind + '">Cancel</button></div></form>';
  };
  const sectionHead = (title, kind) => '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin:24px 0 10px">' +
    '<h2 class="cf-h2" style="margin:0">' + title + '</h2>' +
    '<button class="btn btn-sm" data-addsvc-open="' + kind + '">+ Add service</button></div>';
  const logRows = log.map((l) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(l.itemName) + '</strong> ' +
    '<span class="muted">· ' + (l.trailerUnit ? 'Trailer ' + esc(l.trailerUnit) : 'Truck ' + esc(l.truckUnit || '')) + (l.shop ? ' · ' + esc(l.shop) : '') + (l.note ? ' · ' + esc(l.note) : '') + '</span></div>' +
    '<span class="muted">' + esc(String(l.doneAt || '').slice(0, 10)) + (l.doneHrs !== null && l.doneHrs !== undefined ? ' · ' + fmtHrs(l.doneHrs) + ' hrs' : (l.doneMi ? ' · ' + fmtMi(l.doneMi) + ' mi' : '')) + '</span>' +
    '<span class="cf-amt out">' + (l.costCents ? '−' + fmtMoney(l.costCents) : '—') + '</span>' +
    (l.url ? '<a class="btn-ghost btn-sm" href="' + l.url + '" target="_blank" rel="noopener">Invoice</a>' : '') + '</div>').join('');
  main.innerHTML = '<div class="rc-head"><h1>Maintenance</h1><span class="muted">Truck miles update by themselves from TRC — you only tap “Mark done”. Trailer services run on reefer hours.</span></div>' +
    sectionHead('Trucks', 'truck') + addSvcForm('truck') +
    (trucks.length ? trucks.map(truckPanel).join('') : '<p class="empty">No trucks yet.</p>') +
    sectionHead('Trailers', 'trailer') + addSvcForm('trailer') +
    (trailers.length ? trailers.map(trailerPanel).join('') : '<p class="empty">No trailers yet.</p>') +
    '<h2 class="cf-h2">Recent service history</h2>' + (logRows || '<p class="empty">Nothing serviced yet.</p>');
  main.querySelectorAll('[data-done]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-doneform="' + b.dataset.done + '"]');
    if (f) f.classList.toggle('hidden');
  }));
  main.querySelectorAll('[data-donecancel]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-doneform="' + b.dataset.donecancel + '"]');
    if (f) { f.reset(); f.classList.add('hidden'); }
  }));
  main.querySelectorAll('[data-doneform]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/admin/maintenance/items/' + f.dataset.doneform + '/done', { method: 'POST', body: new FormData(f) });
      toast('Service marked done.', 'ok');
      renderAdminView('maintenance');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-setlast]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-lastform="' + b.dataset.setlast + '"]');
    if (f) { f.classList.toggle('hidden'); const inp = f.querySelector('[name="lastDoneVal"]'); if (inp) inp.focus(); }
  }));
  main.querySelectorAll('[data-lastcancel]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-lastform="' + b.dataset.lastcancel + '"]');
    if (f) { f.reset(); f.classList.add('hidden'); }
  }));
  main.querySelectorAll('[data-lastform]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(f);
    const v = Number(fd.get('lastDoneVal'));
    if (!Number.isFinite(v) || v < 0) { toast('Enter it as a number.', 'error'); return; }
    const body = f.dataset.kind === 'hrs' ? { lastDoneHrs: v } : { lastDoneMi: Math.round(v) };
    const dt = fd.get('lastDoneDate');
    if (dt) body.lastDoneAt = dt;
    try {
      await api('/api/admin/maintenance/items/' + f.dataset.lastform, { method: 'PATCH', body: JSON.stringify(body) });
      toast('Last done saved.', 'ok');
      renderAdminView('maintenance');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-remind]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api('/api/admin/maintenance/items/' + b.dataset.remind + '/remind', { method: 'POST', body: JSON.stringify({}) });
      toast('Reminder sent to the driver.', 'ok');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-delitem]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Stop tracking', message: 'Stop tracking "' + b.dataset.name + '"? Its service history stays saved.', confirmLabel: 'Stop tracking', danger: true }))) return;
    try {
      await api('/api/admin/maintenance/items/' + b.dataset.delitem, { method: 'DELETE' });
      renderAdminView('maintenance');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-addsvc-open]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-addsvc="' + b.dataset.addsvcOpen + '"]');
    if (f) f.classList.toggle('hidden');
  }));
  main.querySelectorAll('[data-addsvc-cancel]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-addsvc="' + b.dataset.addsvcCancel + '"]');
    if (f) { f.reset(); f.classList.add('hidden'); }
  }));
  main.querySelectorAll('[data-addsvc] select[name="unitId"]').forEach((sel) => sel.addEventListener('change', () => {
    const form = sel.closest('[data-addsvc]');
    const block = form ? form.querySelector('[data-newunit]') : null;
    if (block) block.classList.toggle('hidden', sel.value !== '__new__');
  }));
  main.querySelectorAll('[data-addsvc]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = f.dataset.addsvc;
    const fd = new FormData(f);
    try {
      let unitId = fd.get('unitId');
      if (unitId === '__new__') {
        const unitNumber = String(fd.get('newUnitNumber') || '').trim();
        if (!unitNumber) { toast('Enter the new unit number.', 'error'); return; }
        const yr = Number(fd.get('newYear'));
        const payload = kind === 'truck'
          ? { unitNumber, year: Number.isFinite(yr) && yr ? yr : undefined, make: String(fd.get('newMake') || '').trim() || undefined, model: String(fd.get('newModel') || '').trim() || undefined }
          : { unitNumber, year: Number.isFinite(yr) && yr ? yr : undefined, kind: String(fd.get('newKind') || '').trim() || undefined };
        const created = await api(kind === 'truck' ? '/api/admin/trucks' : '/api/admin/trailers', { method: 'POST', body: JSON.stringify(payload) });
        unitId = created && created.id;
        if (!unitId) throw new Error('The new unit was added but its id did not come back.');
      }
      const name = String(fd.get('name') || '').trim();
      const interval = Number(fd.get('interval'));
      const lastRaw = fd.get('lastDone');
      const hasLast = lastRaw !== null && String(lastRaw).trim() !== '';
      const body = kind === 'truck'
        ? { truckId: Number(unitId), name, intervalMi: interval, ...(hasLast ? { lastDoneMi: Number(lastRaw) } : {}) }
        : { trailerId: Number(unitId), name, intervalHrs: interval, ...(hasLast ? { lastDoneHrs: Number(lastRaw) } : {}) };
      await api('/api/admin/maintenance/items', { method: 'POST', body: JSON.stringify(body) });
      toast('Service added.', 'ok');
      renderAdminView('maintenance');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-hours-open]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-hoursform="' + b.dataset.hoursOpen + '"]');
    if (f) { f.classList.toggle('hidden'); const inp = f.querySelector('[name="hours"]'); if (inp) inp.focus(); }
  }));
  main.querySelectorAll('[data-hours-cancel]').forEach((b) => b.addEventListener('click', () => {
    const f = main.querySelector('[data-hoursform="' + b.dataset.hoursCancel + '"]');
    if (f) { f.reset(); f.classList.add('hidden'); }
  }));
  main.querySelectorAll('[data-hoursform]').forEach((f) => f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const hrs = Number(new FormData(f).get('hours'));
    if (!Number.isFinite(hrs) || hrs < 0) { toast('Enter the reefer hours as a number.', 'error'); return; }
    try {
      await api('/api/admin/maintenance/trailers/' + f.dataset.hoursform + '/hours', { method: 'POST', body: JSON.stringify({ hours: hrs }) });
      toast('Reefer hours saved.', 'ok');
      renderAdminView('maintenance');
    } catch (err) { showError(err); }
  }));
}

/* ---------- Cash Flow (admin) ---------- */
let cfOutlookPick = null; // { messageId, attachmentId, subject } while an Outlook import is staged

let rcImportDoneMsg = ''; // last import result, kept visible across re-renders
let cfMonthKey = ''; // YYYY-MM shown in the monthly P&L; '' = current month
let cfWeekKey = ''; // YYYY-MM-DD (any day in the week) shown in Trucks weekly; '' = current week

async function cfDownload(section) {
  try {
    const q = '/api/admin/cashflow/report.csv?section=' + section + (cfMonthKey ? '&month=' + cfMonthKey : '') + (section === 'trucks-weekly' && cfWeekKey ? '&week=' + cfWeekKey : '');
    const r = await fetch(q, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('lxl_token') || '') } });
    if (!r.ok) throw new Error('download failed');
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'lxl-cashflow-' + section + (section === 'trucks-weekly' ? (cfWeekKey ? '-' + cfWeekKey : '') : (cfMonthKey ? '-' + cfMonthKey : '')) + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { toast('Could not download the report.', 'err'); }
}

// Read-only Cash Flow diagnostic (JSON): December loads with every
// rate-con row, duplicate-entry scan, category/source totals, Relay
// and receipt counts. Downloads only — changes no data.
async function cfDownloadDiagnostic() {
  try {
    const q = '/api/admin/cashflow/diagnostic' + (cfMonthKey ? '?month=' + cfMonthKey : '');
    const r = await fetch(q, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('lxl_token') || '') } });
    if (!r.ok) throw new Error('download failed');
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'lxl-cashflow-diagnostic' + (cfMonthKey ? '-' + cfMonthKey : '') + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) { toast('Could not download the diagnostic.', 'err'); }
}

function cfWeekLabelFor(start, end) {
  if (!start) return 'this week';
  const fmt = (ds, withYear) => new Date(ds + 'T12:00:00').toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
  const sameMonth = start.slice(0, 7) === end.slice(0, 7);
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  return 'Week of ' + fmt(start, !sameYear) + ' – ' + (sameMonth ? new Date(end + 'T12:00:00').getDate() : fmt(end, false)) + ', ' + end.slice(0, 4) + ' (Mon–Mon, by delivery)';
}
function cfTruckWeekRowsHtml(stats) {
  return (stats || []).map((t) => '<tr><td><strong>' + esc(t.unitNumber) + '</strong></td><td class="n">' + (t.loadsInPeriod != null ? t.loadsInPeriod : (t.trips ? t.trips.length : 0)) + '</td><td class="n">' + fmtMoney(t.revenueCents) + '</td><td class="n">' + fmtMoney(t.fuelCents) + '</td><td class="n">' + fmtMoney(t.driverPayCents) + '</td><td class="n">' + fmtMoney(t.maintCents) + '</td><td class="n">' + fmtMoney(t.otherCents) + '</td><td class="n" style="color:' + (t.profitCents >= 0 ? '#4ade80' : '#f87171') + ';font-weight:800">' + fmtMoney(t.profitCents) + '</td><td class="n">' + (t.revenueCents ? Math.round((t.profitCents / t.revenueCents) * 100) + '%' : '—') + '</td></tr>').join('');
}
function cfWeekReconHtml(r) {
  if (!r) return '';
  const row = (label, cents, bold) => '<div class="cf-row"><div class="cf-row-main">' + (bold ? '<strong>' + label + '</strong>' : label) + '</div><span class="cf-amt ' + (cents >= 0 ? 'in' : 'out') + '">' + (cents >= 0 ? '+' : '−') + fmtMoney(Math.abs(cents)) + '</span></div>';
  const lines = [
    ['Fuel basis difference (Pilot weekly bank − fuel receipts in truck rows)', r.fuelBasisCents],
    ['Driver pay basis difference (bank pay − mileage pay in truck rows)', r.payBasisCents],
    ['Unallocated maintenance/repairs (bank − receipt maint. in truck rows)', r.maintUnallocCents],
    ['Unallocated tolls/other/parking/office/insurance (bank − receipt other in truck rows)', r.otherUnallocCents],
  ];
  const residual = r.unallocatedCents - lines.reduce((a,l)=>a+l[1],0);
  if (residual) lines.push(['Other company categories not in truck rows', residual]);
  return '<div class="cf-truck-recon">' + row('Combined truck contribution', r.combinedCents, true) +
    lines.map((l)=>row('Less: '+esc(l[0]), -l[1], false)).join('') +
    row('Unallocated / company costs total', -r.unallocatedCents, true) +
    row('Company profit — week (before fixed monthly payments)', r.companyProfitCents, true) +
    '<p class="small muted">* Contribution = revenue by delivery − fuel receipts on the week\'s loads − mileage pay − receipt maintenance/other. Fixed monthly truck/trailer/dispatch payments are monthly, not allocated to a week.</p></div>';
}
let cfNavBusy = false;
async function cfShiftWeek(delta) {
  if (cfNavBusy) return; // double-tap must not queue stale renders
  const base = cfWeekKey || new Date().toISOString().slice(0, 10);
  const dt = new Date(base + 'T12:00:00');
  dt.setDate(dt.getDate() + delta * 7);
  const target = dt.toISOString().slice(0, 10);
  const panel = document.getElementById('cfWeekPanel');
  const label = document.getElementById('cfWeekLabel');
  const rows = document.getElementById('cfWeekRows');
  if (!panel || !label || !rows) { cfWeekKey = target; renderAdminView('cashflow'); return; }
  // Reload ONLY the weekly table: page, scroll and monthly data stay
  // put; small loading state on the weekly panel alone.
  cfNavBusy = true;
  const prevBtn = document.getElementById('cfWeekPrev');
  const nextBtn = document.getElementById('cfWeekNext');
  const prevText = prevBtn ? prevBtn.textContent : '';
  const nextText = nextBtn ? nextBtn.textContent : '';
  if (prevBtn) prevBtn.disabled = true;
  if (nextBtn) nextBtn.disabled = true;
  const clicked = delta < 0 ? prevBtn : nextBtn;
  if (clicked) clicked.textContent = 'Loading…';
  panel.style.opacity = '0.55';
  try {
    const d = await api('/api/admin/cashflow/trucks-weekly?week=' + target);
    if (d && d.week && d.week.start) cfWeekKey = d.week.start;
    else cfWeekKey = target;
    label.textContent = cfWeekLabelFor(d.week.start, d.week.end);
    rows.innerHTML = cfTruckWeekRowsHtml(d.truckWeekly); const wr=document.getElementById('cfWeekRecon'); if (wr) wr.innerHTML = cfWeekReconHtml(d.weekRecon);
    const dl = document.getElementById('cfDlTrucksWeekly');
    if (dl) dl.textContent = '⬇ Download per-truck ' + label.textContent + ' report (CSV)';
  } catch (e) {
    showError(e);
    rows.innerHTML = '<tr><td colspan="9">Could not load that week. <button class="btn-ghost btn-sm" id="cfWeekRetry">Retry</button></td></tr>';
    const rb = document.getElementById('cfWeekRetry');
    if (rb) rb.addEventListener('click', () => { cfWeekKey = base; cfShiftWeek(delta); });
  } finally {
    panel.style.opacity = '';
    if (prevBtn) { prevBtn.disabled = false; prevBtn.textContent = prevText; }
    if (nextBtn) { nextBtn.disabled = false; nextBtn.textContent = nextText; }
    cfNavBusy = false;
  }
}
function cfShiftMonth(delta) {
  if (cfNavBusy) return;
  cfNavBusy = true;
  document.querySelectorAll('#cfWeekPrev, #cfWeekNext, #cfMonthPrev, #cfMonthNext').forEach((b) => { b.disabled = true; b.textContent = 'Loading…'; });
  const base = cfMonthKey || new Date().toISOString().slice(0, 7);
  const dt = new Date(base + '-15T12:00:00');
  dt.setMonth(dt.getMonth() + delta);
  cfMonthKey = dt.toISOString().slice(0, 7);
  Promise.resolve(renderAdminView('cashflow')).finally(() => { cfNavBusy = false; });
}

async function viewCashflow(main) {
  document.body.classList.add('cashflow-bg'); // office desk photo + liquid glass (removed on view switch)
  ensureCashflowBgLayer();
  const [data, trucks, outlook] = await Promise.all([
    api('/api/admin/cashflow' + ((cfMonthKey || cfWeekKey) ? '?' + [cfMonthKey ? 'month=' + cfMonthKey : '', cfWeekKey ? 'week=' + cfWeekKey : ''].filter(Boolean).join('&') : '')),
    api('/api/admin/trucks').catch(() => []),
    api('/api/admin/outlook/status').catch(() => ({ configured: false, connected: false, email: null })),
  ]);
  const d = data || {};
  const entries = d.entries || [];
  const weekly = d.weekly || [];
  const mo = d.month || { key: '', inGroups: [], outGroups: [], inTotalCents: 0, outTotalCents: 0, profitCents: 0 };
  const fixed = d.fixed || [];
  const truckStats = d.trucks || [];
  const truckMonthStats = d.truckMonthly || [];
  const truckWeekStats = d.truckWeekly || [];
  const cfWeek = d.week || { start: '', end: '' };
  if (cfWeek.start) cfWeekKey = cfWeek.start; // anchor Prev/Next + CSV to the Monday actually shown
  const cfWeekLabel = (() => {
    if (!cfWeek.start) return 'this week';
    const fmt = (ds, withYear) => new Date(ds + 'T12:00:00').toLocaleDateString('en-US', withYear ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' });
    const sameMonth = cfWeek.start.slice(0, 7) === cfWeek.end.slice(0, 7);
    const sameYear = cfWeek.start.slice(0, 4) === cfWeek.end.slice(0, 4);
    return 'Week of ' + fmt(cfWeek.start, !sameYear) + ' – ' + (sameMonth ? new Date(cfWeek.end + 'T12:00:00').getDate() : fmt(cfWeek.end, false)) + ', ' + cfWeek.end.slice(0, 4) + ' (Mon–Mon, by delivery)';
  })();
  const totals = d.totals || { inGroups: [], outGroups: [] };
  const loads = d.loads || [];
  const maxW = Math.max(1, ...weekly.map((w) => Math.max(w.inCents, w.outCents)));
  const weekCols = weekly.map((w) => '<div class="cf-week">' +
    '<div class="cf-bars"><div class="cf-bar in" style="height:' + Math.round((w.inCents / maxW) * 100) + '%" title="In ' + fmtMoney(w.inCents) + '"></div>' +
    '<div class="cf-bar out" style="height:' + Math.round((w.outCents / maxW) * 100) + '%" title="Out ' + fmtMoney(w.outCents) + '"></div></div>' +
    '<span>' + esc(String(w.weekStart).slice(5)) + '</span></div>').join('');
  const truckOpts = '<option value="">All trucks / company</option>' + (trucks || []).map((t) => '<option value="' + t.id + '">Truck ' + esc(t.unitNumber) + '</option>').join('');
  const loadOpts = '<option value="">No specific trip</option>' + loads.map((l) => '<option value="' + l.id + '">' + esc(l.reference) + (l.driverName ? ' · ' + esc(l.driverName) : '') + '</option>').join('');
  const groupRows = (groups, sign) => groups.length ? groups.map((g) => '<div class="cf-group"><span>' + esc(g.category) + (g.fixed ? ' <span class="cf-src">Fixed</span>' : '') + '</span><strong>' + sign + fmtMoney(g.amountCents) + '</strong></div>').join('') : '<p class="small muted">Nothing this month yet.</p>';
  const monthName = mo.key ? new Date(mo.key + '-15T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : '';
  const fixedRows = fixed.map((f) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(f.category) + '</strong> ' +
    '<span class="muted">' + (f.note ? '· ' + esc(f.note) : '') + '</span></div><span class="cf-src">Fixed · monthly</span>' +
    '<span class="cf-amt out">−' + fmtMoney(f.amountCents) + '</span>' +
    '<button class="btn-ghost btn-sm" data-delfixed="' + f.id + '">Delete</button></div>').join('');
  const truckPanels = truckStats.map((t) => '<section class="maint-panel">' +
    '<div class="maint-panel-head"><div><span class="maint-unit">' + esc(t.unitNumber) + '</span></div>' +
    '<div class="maint-odo">' + fmtMoney(t.profitCents) + ' <span>profit</span></div></div>' +
    '<div class="cf-truck-stats">' +
    '<span>Made <strong>' + fmtMoney(t.revenueCents) + '</strong></span>' +
    '<span>Fuel · receipts <strong>−' + fmtMoney(t.fuelCents) + '</strong></span>' +
    '<span>Driver pay · mi × 65¢ <strong>−' + fmtMoney(t.driverPayCents) + '</strong></span>' +
    '<span>Maintenance <strong>−' + fmtMoney(t.maintCents) + '</strong></span>' +
    '<span>Other <strong>−' + fmtMoney(t.otherCents) + '</strong></span></div>' +
    (t.trips.length ? t.trips.map((trip) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(trip.reference) + '</strong></div>' +
      '<span class="muted">' + (trip.rateCents ? 'Rate ' + fmtMoney(trip.rateCents) : 'No rate con yet') + (trip.miles ? ' · ' + trip.miles + ' mi' : '') + '</span>' +
      '<span class="muted">' + (trip.fuelCents != null ? 'Fuel −' + fmtMoney(trip.fuelCents) + ' · Pay −' + fmtMoney(trip.driverPayCents) + (trip.otherCents ? ' · Other −' + fmtMoney(trip.otherCents) : '') : 'Trip expenses −' + fmtMoney(trip.expensesCents)) + '</span>' +
      '<span class="cf-amt ' + (trip.profitCents >= 0 ? 'in' : 'out') + '">' + (trip.profitCents >= 0 ? '+' : '−') + fmtMoney(Math.abs(trip.profitCents)) + '</span></div>').join('')
      : '<p class="empty">No trips with a rate con yet for this truck.</p>') +
    '</section>').join('');
  const truckMonthPanels = truckMonthStats.map((t) => '<section class="maint-panel">' +
    '<div class="maint-panel-head"><div><span class="maint-unit">' + esc(t.unitNumber) + '</span></div>' +
    '<div class="maint-odo">' + fmtMoney(t.profitCents) + ' <span>profit — ' + esc(monthName) + '</span></div></div>' +
    '<div class="cf-truck-stats">' +
    '<span>Made <strong>' + fmtMoney(t.revenueCents) + '</strong></span>' +
    '<span>Fuel · receipts <strong>−' + fmtMoney(t.fuelCents) + '</strong></span>' +
    '<span>Driver pay · mi × 65¢ <strong>−' + fmtMoney(t.driverPayCents) + '</strong></span>' +
    '<span>Maintenance <strong>−' + fmtMoney(t.maintCents) + '</strong></span>' +
    '<span>Other <strong>−' + fmtMoney(t.otherCents) + '</strong></span></div>' +
    (t.trips.length ? t.trips.map((trip) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(trip.reference) + '</strong></div>' +
      '<span class="muted">' + (trip.rateCents ? 'Rate ' + fmtMoney(trip.rateCents) : 'No rate con yet') + (trip.miles ? ' · ' + trip.miles + ' mi' : '') + '</span>' +
      '<span class="muted">' + (trip.fuelCents != null ? 'Fuel −' + fmtMoney(trip.fuelCents) + ' · Pay −' + fmtMoney(trip.driverPayCents) + (trip.otherCents ? ' · Other −' + fmtMoney(trip.otherCents) : '') : 'Trip expenses −' + fmtMoney(trip.expensesCents)) + '</span>' +
      '<span class="cf-amt ' + (trip.profitCents >= 0 ? 'in' : 'out') + '">' + (trip.profitCents >= 0 ? '+' : '−') + fmtMoney(Math.abs(trip.profitCents)) + '</span></div>').join('')
      : '<p class="empty">No trips booked this month for this truck.</p>') +
    '</section>').join('');
  const bankPending = d.bankPending || [];
  const bankSuggest = (name, dir) => {
    const s = String(name || '').toLowerCase();
    if (dir === 'in') return /otr|factor|bolt/.test(s) ? 'Factoring payment' : 'Other';
    if (s.includes('pilot')) return 'Fuel (Pilot weekly)';
    if (/prepass|e-zpass|ezpass|toll/.test(s)) return 'Tolls';
    if (/zelle/.test(s)) return 'Driver pay';
    if (/intuit|ringcentral|google|apple/.test(s)) return 'Office expenses';
    if (/insurance|geico|progressive/.test(s)) return 'Insurance';
    if (/leasing|lease|payment.*truck|truck.*payment/.test(s)) return 'Truck payment';
    return 'Other';
  };
  const bankCats = (dir, name) => {
    const opts = dir === 'in'
      ? ['Factoring payment', 'Broker payment', 'Other']
      : ['Fuel (Pilot weekly)', 'Tolls', 'Parking', 'Maintenance', 'Repairs', 'Driver pay', 'Dispatch pay', 'Truck payment', 'Trailer rental', 'Insurance', 'Office expenses', 'Loan repayment', 'Truck deposit', 'Other'];
    const sel = bankSuggest(name, dir);
    return opts.map((o) => '<option' + (o === sel ? ' selected' : '') + '>' + o + '</option>').join('');
  };
  const bankRow = (t) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(t.name) + '</strong></div>' +
    '<span class="muted">' + esc(t.date) + (t.plaidPending ? ' · pending at bank' : ' · uncategorized') + '</span>' +
    '<span class="cf-amt ' + (t.direction === 'in' ? 'in' : 'out') + '">' + (t.direction === 'in' ? '+' : '−') + fmtMoney(t.amountCents) + '</span>' +
    '<select id="bankcat-' + t.id + '">' + bankCats(t.direction, t.name) + '</select>' +
    '<button class="btn btn-sm" data-bankcat="' + t.id + '">Categorize</button> ' +
    '<button class="btn-ghost btn-sm" data-bankignore="' + t.id + '">Ignore</button></div>';
  const entryRow = (e) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(e.category) + '</strong> ' +
    '<span class="muted">' + (e.truckUnit ? '· Truck ' + esc(e.truckUnit) + ' ' : '') + (e.note ? '· ' + esc(e.note) : '') + '</span></div>' +
    '<span class="cf-src">' + esc(e.source === 'outlook' ? 'Outlook' : e.source === 'maintenance' ? 'Maintenance' : e.source === 'advance' ? 'Advance' : e.source === 'bank' ? 'Bank' : 'Manual') + '</span>' +
    '<span class="muted">' + esc(e.date || '') + '</span>' +
    '<span class="cf-amt ' + (e.direction === 'in' ? 'in' : 'out') + '">' + (e.direction === 'in' ? '+' : '−') + fmtMoney(e.amountCents) + '</span>' +
    (e.url ? '<a class="btn-ghost btn-sm" href="' + e.url + '" target="_blank" rel="noopener">File</a>' : '') +
    (e.virtual ? '' : '<button class="btn-ghost btn-sm" data-delentry="' + e.id + '">Delete</button>') + '</div>';
  // ---- Design 6 (KPI Wall + donut) display blocks, chosen 2026-11-17 ----
  const CF6_PALETTE = ['#F2B705', '#3B82F6', '#34d399', '#a78bfa', '#fb7185', '#22d3ee', '#f97316', '#94a3b8', '#e879f9', '#84cc16', '#facc15', '#38bdf8'];
  const cf6Tile = (label, cents, cls, sub) => '<div class="cf6-tile ' + (cls || '') + '"><div class="cf6-lab">' + label + '</div><div class="cf6-val">' + fmtMoney(cents) + '</div>' + (sub ? '<div class="cf6-sub">' + sub + '</div>' : '') + '</div>';
  const cf6Share = (part, total) => total > 0 ? Math.round((part / total) * 100) + '% of money out' : '';
  const bb = d.bankBalance || null;
  const bbWhen = bb && bb.at ? new Date(bb.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const mtd = !!mo.isCurrentMonth;
  const pendNote = mo.pendingCount ? 'incl. pending bank ' + fmtMoney(mo.pendingOutCents || 0) + ' out' + (mo.pendingInCents ? ' / ' + fmtMoney(mo.pendingInCents) + ' in' : '') + ' (' + mo.pendingCount + ' txns)' : '';
  const kpiWall = cf6Tile('Revenue booked — ' + monthName, mo.bookedCents != null ? mo.bookedCents : mo.inTotalCents, 'pos', 'Cash received ' + fmtMoney(mo.inTotalCents) + (mtd ? ' · booked incl. loads through month-end' : '')) +
    cf6Tile('Money out — ' + monthName + (mtd ? ' (to date)' : ''), mo.outTotalCents, 'neg', [pendNote, mo.loanRepaymentCents ? '+ loan repayment/deposit ' + fmtMoney(mo.loanRepaymentCents) + ' (cash out, not in profit)' : ''].filter(Boolean).join(' · ')) +
    cf6Tile('Profit — ' + monthName + (mtd ? ' (month to date)' : ''), mo.profitCents, mo.profitCents >= 0 ? 'pos' : 'neg', (mo.bookedCents ? Math.round((mo.profitCents / mo.bookedCents) * 100) + '% of booked revenue · ' : '') + 'cash net ' + fmtMoney(mo.cashProfitCents != null ? mo.cashProfitCents : mo.profitCents) + (mtd ? ' · expenses through ' + esc(mo.throughDate || 'today') + ', more coming' : '')) +
    (bb ? '<div class="cf6-tile gold"><div class="cf6-lab">Bank — ' + esc(bb.name || 'Bank') + ' ••' + esc(bb.mask || '') + '</div><div class="cf6-val">' + fmtMoney(Number.isFinite(bb.availableCents) ? bb.availableCents : bb.currentCents) + '</div><div class="cf6-sub">Posted ' + fmtMoney(bb.currentCents) + (bbWhen ? ' · ' + esc(bbWhen) : '') + '</div></div>' : cf6Tile('Bank', 0, 'gold', 'Not connected'));
  const outSorted = [...(mo.outGroups || [])].sort((a, b) => b.amountCents - a.amountCents);
  const cf6Donut = (() => {
    const total = mo.outTotalCents || 0;
    const R = 62, C = 2 * Math.PI * R;
    let off = 0, segs = '';
    outSorted.forEach((g, i) => {
      const frac = total > 0 ? g.amountCents / total : 0;
      const len = Math.max(frac * C - 2, 0);
      segs += '<circle cx="80" cy="80" r="' + R + '" fill="none" stroke="' + CF6_PALETTE[i % CF6_PALETTE.length] + '" stroke-width="21" stroke-dasharray="' + len + ' ' + (C - len) + '" stroke-dashoffset="' + (-off) + '" transform="rotate(-90 80 80)"/>';
      off += frac * C;
    });
    return '<svg width="160" height="160" viewBox="0 0 160 160">' + segs +
      '<text x="80" y="74" text-anchor="middle" fill="#8494ab" font-size="11" font-weight="700">MONEY OUT</text>' +
      '<text x="80" y="95" text-anchor="middle" fill="#fff" font-size="15" font-weight="900">' + fmtMoney(total) + '</text></svg>';
  })();
  const cf6Legend = outSorted.map((g, i) => '<div class="cf6-lrow"><span class="cf6-dot" style="background:' + CF6_PALETTE[i % CF6_PALETTE.length] + '"></span><span>' + esc(g.category) + (g.fixed ? ' · fixed' : '') + '</span><span class="cf6-amt">' + fmtMoney(g.amountCents) + '</span><span class="cf6-pct">' + (mo.outTotalCents ? Math.round((g.amountCents / mo.outTotalCents) * 100) + '%' : '') + '</span></div>').join('');
  const cf6WeekRows = weekly.map((w) => '<tr><td>' + esc(String(w.weekStart).slice(5)) + '</td><td class="n" style="color:#4ade80">' + fmtMoney(w.inCents) + '</td><td class="n" style="color:#f87171">' + fmtMoney(w.outCents) + '</td><td class="n" style="color:' + (w.inCents - w.outCents >= 0 ? '#4ade80' : '#f87171') + '">' + fmtMoney(w.inCents - w.outCents) + '</td></tr>').join('');
  const cf6ExpTiles = outSorted.map((g) => cf6Tile(g.category + (g.fixed ? ' · fixed' : ''), g.amountCents, 'neg', cf6Share(g.amountCents, mo.outTotalCents))).join('') +
    (mo.loanRepaymentCents ? cf6Tile('Loan repayment + truck deposit', mo.loanRepaymentCents, 'neg', (mo.depositCents ? 'incl. truck deposit ' + fmtMoney(mo.depositCents) + ' · ' : '') + 'cash out, not in profit') : '');
  const cf6IncTiles = [...(mo.inGroups || [])].sort((a, b) => b.amountCents - a.amountCents).map((g) => cf6Tile(g.category, g.amountCents, 'pos')).join('');
  const cf6TruckRows = truckMonthStats.map((t) => '<tr><td><strong>' + esc(t.unitNumber) + '</strong></td><td class="n">' + (t.loadsInMonth != null ? t.loadsInMonth : (t.trips ? t.trips.length : 0)) + '</td><td class="n">' + fmtMoney(t.revenueCents) + '</td><td class="n">' + fmtMoney(t.fuelCents) + '</td><td class="n">' + fmtMoney(t.driverPayCents) + '</td><td class="n">' + fmtMoney(t.maintCents) + '</td><td class="n">' + fmtMoney(t.otherCents) + '</td><td class="n" style="color:' + (t.profitCents >= 0 ? '#4ade80' : '#f87171') + ';font-weight:800">' + fmtMoney(t.profitCents) + '</td><td class="n">' + (t.revenueCents ? Math.round((t.profitCents / t.revenueCents) * 100) + '%' : '—') + '</td></tr>').join('');
  // Trucks rows are a CONTRIBUTION, not company profit: they subtract
  // only Relay fuel, mileage pay and receipt maint/other on the loads.
  // Untagged bank costs (maint/repairs/tolls/other — Dec 2026: every
  // bank entry was untagged), insurance, office and fixed
  // truck/trailer/dispatch sit in an explicit Unallocated bucket so
  // Trucks reconciles to company profit with NO invented allocation
  // to a truck (owner has not chosen an allocation rule).
  const cf6TruckRecon = (() => {
    const sum = (k) => truckMonthStats.reduce((a, t) => a + (t[k] || 0), 0);
    const cat = {};
    (mo.outGroups || []).forEach((g) => { cat[g.category] = (cat[g.category] || 0) + g.amountCents; });
    const combined = sum('profitCents');
    const unallocated = combined - (mo.profitCents || 0);
    const maintGross = (cat['Maintenance'] || 0) + (cat['Repairs'] || 0);
    const otherGross = (cat['Other'] || 0) + (cat['Tolls'] || 0) + (cat['Parking'] || 0) + (cat['Office expenses'] || 0) + (cat['Insurance'] || 0);
    const lines = [
      ['Fuel basis difference (Pilot weekly bank − Relay in truck rows)', (cat['Fuel (Pilot weekly)'] || 0) - sum('fuelCents')],
      ['Driver pay basis difference (bank pay − mileage pay in truck rows)', (cat['Driver pay'] || 0) - sum('driverPayCents')],
      ['Unallocated maintenance/repairs (bank ' + fmtMoney(maintGross) + ' − receipt maint. already in truck rows ' + fmtMoney(sum('maintCents')) + ')', maintGross - sum('maintCents')],
      ['Unallocated tolls/other/parking/office/insurance (bank ' + fmtMoney(otherGross) + ' − receipt other already in truck rows ' + fmtMoney(sum('otherCents')) + ')', otherGross - sum('otherCents')],
      ['Fixed truck/trailer payments + dispatch (not allocated to a truck)', (cat['Truck payment'] || 0) + (cat['Trailer rental'] || 0) + (cat['Dispatch pay'] || 0)],
    ];
    const residual = unallocated - lines.reduce((a, l) => a + l[1], 0);
    if (residual) lines.push(['Other company categories not in truck rows', residual]);
    const row = (label, cents, bold) => '<div class="cf-row"><div class="cf-row-main">' + (bold ? '<strong>' + label + '</strong>' : label) + '</div><span class="cf-amt ' + (cents >= 0 ? 'in' : 'out') + '">' + (cents >= 0 ? '+' : '−') + fmtMoney(Math.abs(cents)) + '</span></div>';
    return '<div class="cf-truck-recon">' +
      row('Combined truck contribution', combined, true) +
      lines.map((l) => row('Less: ' + esc(l[0]), -l[1], false)).join('') +
      row('Unallocated / company costs total', -unallocated, true) +
      row('Company profit — ' + esc(monthName), mo.profitCents || 0, true) +
      '<p class="small muted">* Contribution = revenue − Relay fuel − mileage pay − receipt maintenance/other on the loads. It is not company profit until the unallocated costs above are subtracted. Nothing is allocated to 1301/1302 until an allocation rule is chosen.</p></div>';
  })();
  const cf6TruckWeekRows = cfTruckWeekRowsHtml(truckWeekStats);
  const allTimeWall = cf6Tile('Booked (rate cons)', d.bookedCents || 0, '', d.unpricedLoadsAllTime ? d.unpricedLoadsAllTime + ' loads unpriced (no rate con)' : '') +
    cf6Tile('Received', d.receivedCents || 0, 'pos', d.otherIncomeCents ? 'incl. broker/other ' + fmtMoney(d.otherIncomeCents) : '') +
    cf6Tile('Paid out', d.outCents || 0, 'neg', d.loanRepaymentCents ? 'incl. loan repayment/deposit ' + fmtMoney(d.loanRepaymentCents) + ' (not in profit)' : '') +
    cf6Tile('Net cash', d.netCents || 0, (d.netCents || 0) >= 0 ? 'pos' : 'neg', 'Profit booked+other−out ' + fmtMoney(d.operatingProfitCents != null ? d.operatingProfitCents : (d.bookedCents || 0) + (d.otherIncomeCents || 0) - (d.outCents || 0)));
  const cf6ExpTilesAll = [...(totals.outGroups || [])].sort((a, b) => b.amountCents - a.amountCents).map((g) => cf6Tile(g.category + (g.fixed ? ' · fixed' : ''), g.amountCents, 'neg', cf6Share(g.amountCents, d.outCents || 0))).join('');
  const cf6IncTilesAll = [...(totals.inGroups || [])].sort((a, b) => b.amountCents - a.amountCents).map((g) => cf6Tile(g.category, g.amountCents, 'pos')).join('');
  main.innerHTML = '<div class="rc-head"><h1>Cash Flow</h1><span>' +
    '<button class="btn-blue btn" id="cfOutlookBtn">Import from Outlook</button> ' +
    '<button class="btn-ghost btn" id="cfDiagnosticBtn">⬇ Diagnostic (JSON)</button> ' +
    '<button class="btn-ghost btn" id="cfAddToggle">+ Add entry</button></span></div>' +
    '<div class="cf6-monthbar"><button class="btn-ghost btn-sm" id="cfMonthPrev">‹ Prev</button><strong>' + esc(monthName) + '</strong><span><input type="month" id="cfMonthInput" value="' + esc(mo.key || '') + '"> <button class="btn-ghost btn-sm" id="cfMonthGo">Show month</button></span><button class="btn-ghost btn-sm" id="cfMonthNext">Next ›</button></div>' +
    '<div class="cf6-wall">' + kpiWall + '</div>' +
    '<div class="cf6-grid2">' +
    '<section class="cf6-panel"><div class="cf6-sect">Where the money went — ' + esc(monthName) + '</div><div class="cf6-donutwrap">' + cf6Donut + '<div class="cf6-legend">' + cf6Legend + '</div></div></section>' +
    '<section class="cf6-panel"><div class="cf6-sect">Weekly — last 8 weeks</div><table class="cf6-table"><tr><th>Week</th><th class="n">In</th><th class="n">Out</th><th class="n">Net</th></tr>' + cf6WeekRows + '</table></section></div>' +
    '<div class="cf6-sect">Expenses by category — ' + esc(monthName) + '</div><div class="cf6-wall">' + cf6ExpTiles + '</div>' +
    '<div class="cf6-sect">Income by category — ' + esc(monthName) + '</div><div class="cf6-wall">' + cf6IncTiles + '</div>' +
    '<div class="cf6-sect">Trucks — ' + esc(monthName) + '</div>' +
    '<section class="cf6-panel"><table class="cf6-table"><tr><th>Truck</th><th class="n">Loads</th><th class="n">Revenue</th><th class="n">Fuel (Relay)</th><th class="n">Pay (mi × $0.65)</th><th class="n">Maint.</th><th class="n">Other</th><th class="n">Contribution*</th><th class="n">Margin</th></tr>' + cf6TruckRows + '</table>' + cf6TruckRecon +
    '<div class="form-actions"><button class="btn-ghost btn-sm" id="cfDlMonthly">⬇ Download ' + esc(monthName) + ' report (CSV)</button> <button class="btn-ghost btn-sm" id="cfDlTrucks">⬇ Download per-truck ' + esc(monthName) + ' report (CSV)</button></div></section>' +
    '<div class="cf6-sect">Trucks — Weekly</div>' +
    '<div class="cf6-monthbar"><button class="btn-ghost btn-sm" id="cfWeekPrev">‹ Prev week</button><strong id="cfWeekLabel">' + esc(cfWeekLabel) + '</strong><button class="btn-ghost btn-sm" id="cfWeekNext">Next week ›</button></div>' +
    '<section class="cf6-panel" id="cfWeekPanel"><table class="cf6-table"><tr><th>Truck</th><th class="n">Loads</th><th class="n">Revenue</th><th class="n">Fuel (receipts on loads)</th><th class="n">Pay (mi × $0.65)</th><th class="n">Maint.</th><th class="n">Other</th><th class="n">Contribution*</th><th class="n">Margin</th></tr><tbody id="cfWeekRows">' + cf6TruckWeekRows + '</tbody></table><div id="cfWeekRecon">' + cfWeekReconHtml(d.weekRecon) + '</div>' +
    '<div class="form-actions"><button class="btn-ghost btn-sm" id="cfDlTrucksWeekly">⬇ Download per-truck ' + esc(cfWeekLabel) + ' report (CSV)</button></div></section>' +
    '<section class="card hidden" id="cfOutlookCard"><h3>Import from Outlook</h3>' +
    (outlook.connected
      ? '<p class="small muted">Connected: ' + esc(outlook.email || '') + ' — pick the factoring payment, toll bill or Pilot weekly email; the amount is read from its attachment and you confirm it before saving.</p>' +
        '<div class="form-actions"><input id="cfMailSearch" placeholder="Search — pilot, toll, factoring…"> <button class="btn btn-sm" id="cfMailSearchBtn">Search</button></div>' +
        '<div id="cfMailList"><p class="small muted">Loading emails…</p></div>' +
        '<div id="cfOutlookPreview"></div>'
      : '<p class="small muted">Connect the Outlook mailbox to import factoring payments, toll bills and the Pilot weekly fuel report.</p>' +
        '<div class="form-actions"><button class="btn btn-sm" id="cfOutlookConnect">Connect Outlook</button></div>') +
    '</section>' +
    '<section class="card add-unit-card hidden" id="cfAddCard"><h3 id="cfFormTitle">Add entry</h3>' +
    '<p class="small muted hidden" id="cfFromOutlookNote"></p>' +
    '<form id="cfEntryForm"><div class="form-grid">' +
    '<label>In / Out <select name="direction"><option value="out">Money out</option><option value="in">Money in</option></select></label>' +
    '<label>Category <select name="category"><option>Fuel (Pilot weekly)</option><option>Tolls</option><option>Parking</option><option>Maintenance</option><option>Repairs</option><option>Driver pay</option><option>Loan repayment</option><option>Truck deposit</option><option>Dispatch pay</option><option>Truck payment</option><option>Trailer rental</option><option>Insurance</option><option>Office expenses</option><option>Factoring payment</option><option>Broker payment</option><option>Other</option></select></label>' +
    '<label>Amount $ <input name="amount" type="number" min="0" step="0.01" required placeholder="0.00"></label>' +
    '<label>Date <input name="date" type="date" required></label>' +
    '<label>Truck <select name="truckId">' + truckOpts + '</select></label>' +
    '<label>Trip (load) <select name="loadId">' + loadOpts + '</select></label>' +
    '<label>Note <input name="note" placeholder="Optional"></label>' +
    '<label id="cfFileLabel">Receipt <input name="file" type="file" accept="image/*,.pdf"></label>' +
    '</div><div class="form-actions"><button class="btn" type="submit">Save entry</button> ' +
    '<button class="btn-ghost" type="button" id="cfAddCancel">Cancel</button></div></form></section>' +
    '<div class="cf6-sect">All time — since May 2026</div><div class="cf6-wall">' + allTimeWall + '</div>' +
    '<div class="cf6-sect">Expenses by category — all time</div><div class="cf6-wall">' + cf6ExpTilesAll + '</div>' +
    '<div class="cf6-sect">Income by category — all time</div><div class="cf6-wall">' + cf6IncTilesAll + '</div>' +
    '<div class="form-actions"><button class="btn-ghost btn-sm" id="cfDlTotal">⬇ Download total report (CSV)</button></div>' +
    '<h2 class="cf-h2">Fixed monthly payments</h2>' +
    '<p class="small muted">Set once — they count automatically in every month\'s profit above. Don\'t add these by hand as entries too.</p>' +
    (fixedRows || '<p class="empty">No fixed payments yet.</p>') +
    '<form class="maint-add-form" id="cfFixedForm">' +
    '<select name="category"><option>Truck payment</option><option>Trailer rental</option><option>Insurance</option><option>Dispatch pay</option><option>Office expenses</option><option>Other</option></select> ' +
    '<input name="amount" type="number" min="0" step="0.01" placeholder="Amount $ / month" required> ' +
    '<input name="note" placeholder="Note — e.g. Truck 1301"> ' +
    '<button class="btn-ghost btn-sm" type="submit">+ Add fixed payment</button></form>' +
    '<h2 class="cf-h2">Bank transactions — categorize</h2>' +
    '<p class="small muted">Straight from your bank account — most of these categorize themselves (factoring money in, Pilot weekly to Fuel, tolls, driver Zelles to Driver pay). Only the ones the system cannot place wait here: categorize one once and it learns that pattern for next time. Your profit comes from the categorized books, never from the bank total.</p>' +
    (bankPending.length ? bankPending.map(bankRow).join('') : '<p class="empty">Nothing waiting — every bank transaction is handled.</p>') +
    '<h2 class="cf-h2">Entries</h2>' +
    (entries.length ? entries.map(entryRow).join('') : '<p class="empty">No entries yet — import from Outlook or add the first one.</p>') +
    '<p class="small muted">Monthly profit is booked rate-con revenue for loads picked up that month minus that month\'s money out; cash received (factoring) is shown separately because it lags the work. Company books run on the Pilot weekly bill for fuel. In the monthly trucks table, fuel is Relay for that driver (Relay is the Pilot fuel — same purchases as the Pilot bill/receipts, counted once; never add the two views); in the weekly trucks table, fuel is the fuel receipts uploaded on that week\'s loads. Driver pay is miles × $0.65. Non-fuel receipts (tolls/wash) sit in Other. Approved driver advances are counted automatically in the company books.</p>';
  const addCard = main.querySelector('#cfAddCard');
  const outlookCard = main.querySelector('#cfOutlookCard');
  const form = main.querySelector('#cfEntryForm');
  const toggleCard = (card) => {
    if (!card) return;
    const opening = card.classList.contains('hidden');
    card.classList.toggle('hidden');
    card.style.display = opening ? '' : 'none';
    if (opening) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const addToggleBtn = main.querySelector('#cfAddToggle');
  if (addToggleBtn) addToggleBtn.addEventListener('click', () => toggleCard(addCard));
  const outlookBtn = main.querySelector('#cfOutlookBtn');
  if (outlookBtn) outlookBtn.addEventListener('click', () => toggleCard(outlookCard));
  const dateInput = form ? form.querySelector('[name="date"]') : null;
  if (dateInput) dateInput.value = new Date().toISOString().slice(0, 10);
  main.querySelector('#cfAddCancel').addEventListener('click', () => { cfOutlookPick = null; form.reset(); addCard.classList.add('hidden'); addCard.style.display = 'none'; });
  main.querySelector('#cfMonthGo').addEventListener('click', () => {
    const v = main.querySelector('#cfMonthInput').value;
    if (v) { cfMonthKey = v; renderAdminView('cashflow'); }
  });
  const cfPrev = main.querySelector('#cfMonthPrev');
  if (cfPrev) cfPrev.addEventListener('click', () => cfShiftMonth(-1));
  const cfNext = main.querySelector('#cfMonthNext');
  if (cfNext) cfNext.addEventListener('click', () => cfShiftMonth(1));
  const cfDlT = main.querySelector('#cfDlTotal');
  if (cfDlT) cfDlT.addEventListener('click', () => cfDownload('total'));
  const cfDlM = main.querySelector('#cfDlMonthly');
  if (cfDlM) cfDlM.addEventListener('click', () => cfDownload('monthly'));
  const cfDlK = main.querySelector('#cfDlTrucks');
  if (cfDlK) cfDlK.addEventListener('click', () => cfDownload('trucks'));
  const cfDlW = main.querySelector('#cfDlTrucksWeekly');
  if (cfDlW) cfDlW.addEventListener('click', () => cfDownload('trucks-weekly'));
  const cfDiag = main.querySelector('#cfDiagnosticBtn');
  if (cfDiag) cfDiag.addEventListener('click', () => cfDownloadDiagnostic());
  const cfWPrev = main.querySelector('#cfWeekPrev');
  if (cfWPrev) cfWPrev.addEventListener('click', () => cfShiftWeek(-1));
  const cfWNext = main.querySelector('#cfWeekNext');
  if (cfWNext) cfWNext.addEventListener('click', () => cfShiftWeek(1));
  main.querySelector('#cfFixedForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/admin/cashflow/fixed', { method: 'POST', body: JSON.stringify({ category: fd.get('category'), amount: fd.get('amount'), note: fd.get('note') || undefined }) });
      toast('Fixed payment added.', 'ok');
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  });
  main.querySelectorAll('[data-delfixed]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Remove fixed payment', message: 'Remove this fixed payment?', confirmLabel: 'Remove', danger: true }))) return;
    try {
      await api('/api/admin/cashflow/fixed/' + b.dataset.delfixed, { method: 'DELETE' });
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-bankcat]').forEach((b) => b.addEventListener('click', async () => {
    const sel = main.querySelector('#bankcat-' + b.dataset.bankcat);
    try {
      await api('/api/admin/cashflow/bank/' + b.dataset.bankcat + '/categorize', { method: 'POST', body: JSON.stringify({ category: sel ? sel.value : 'Other' }) });
      toast('Categorized — it counts now.', 'ok');
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  }));
  main.querySelectorAll('[data-bankignore]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api('/api/admin/cashflow/bank/' + b.dataset.bankignore + '/ignore', { method: 'POST', body: JSON.stringify({}) });
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  }));
  const connectBtn = main.querySelector('#cfOutlookConnect');
  if (connectBtn) connectBtn.addEventListener('click', async () => {
    try {
      const res = await api('/api/admin/outlook/auth-url');
      window.open(res.url, '_blank');
      toast('Sign in to Microsoft in the new tab, then come back here.', 'ok');
    } catch (err) { showError(err); }
  });
  const loadMail = async (search) => {
    const box = main.querySelector('#cfMailList');
    if (!box) return;
    box.innerHTML = '<p class="small muted">Loading emails…</p>';
    try {
      const msgs = await api('/api/admin/outlook/messages' + (search ? '?search=' + encodeURIComponent(search) : ''));
      if (!Array.isArray(msgs) || !msgs.length) { box.innerHTML = '<p class="small muted">No emails found.</p>'; return; }
      box.innerHTML = msgs.map((m) => '<div class="cf-row"><div class="cf-row-main"><strong>' + esc(m.subject || '(no subject)') + '</strong> ' +
        '<span class="muted">· ' + esc(m.from || '') + '</span></div><span class="muted">' + esc(String(m.receivedAt || '').slice(0, 10)) + '</span>' +
        '<button class="btn-ghost btn-sm" data-cfmail="' + esc(m.id) + '" data-subject="' + esc(m.subject || '') + '">Use this email</button></div>').join('');
      box.querySelectorAll('[data-cfmail]').forEach((b) => b.addEventListener('click', async () => {
        try {
          const atts = await api('/api/admin/outlook/messages/' + encodeURIComponent(b.dataset.cfmail) + '/attachments');
          const files = (atts || []).filter((a) => a.id);
          if (!files.length) { toast('That email has no file attachment.', 'error'); return; }
          const att = files[0];
          const prevBox = main.querySelector('#cfOutlookPreview');
          if (prevBox) prevBox.innerHTML = '<p class="small muted">Reading the file…</p>';
          const prev = await api('/api/admin/cashflow/outlook-preview', { method: 'POST', body: JSON.stringify({ messageId: b.dataset.cfmail, attachmentId: att.id }) });
          if (prevBox) {
            prevBox.innerHTML = '<div class="cf-preview"><h4>Preview — check this is the right file</h4>' +
              '<p><strong>' + esc(prev.fileName || 'attachment') + '</strong> <span class="muted">· from ' + esc(prev.from || '') + ' · ' + esc(prev.date || '') + '</span></p>' +
              '<p class="small muted">' + esc(prev.subject || '') + '</p>' +
              (prev.imageDataUri
                ? '<img class="cf-preview-img" src="' + prev.imageDataUri + '" alt="Attachment preview">'
                : (prev.textPreview ? '<div class="cf-preview-text">' + esc(prev.textPreview) + '…</div>' : '<p class="small muted">No readable text in this file.</p>')) +
              '<p>Detected: <strong>' + (prev.amountCents ? fmtMoney(prev.amountCents) : 'no amount found') + '</strong> · looks like <strong>' + esc(prev.category || 'Other') + '</strong> (' + (prev.direction === 'in' ? 'money in' : 'money out') + ')</p>' +
              '<div class="form-actions"><button class="btn btn-sm" id="cfPreviewUse">Use this file</button> ' +
              '<button class="btn-ghost btn-sm" id="cfPreviewCancel">Choose a different file</button></div></div>';
            prevBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
            const useBtn = prevBox.querySelector('#cfPreviewUse');
            if (useBtn) useBtn.addEventListener('click', () => {
              cfOutlookPick = { messageId: b.dataset.cfmail, attachmentId: att.id };
              form.elements.direction.value = prev.direction || 'out';
              if (prev.category) form.elements.category.value = prev.category;
              if (prev.amountCents) form.elements.amount.value = (prev.amountCents / 100).toFixed(2);
              if (prev.date) form.elements.date.value = prev.date;
              const note = main.querySelector('#cfFromOutlookNote');
              note.textContent = 'From Outlook: “' + (prev.subject || b.dataset.subject || '') + '” — check the amount, then Save. The email attachment is saved with the entry.';
              note.classList.remove('hidden');
              main.querySelector('#cfFormTitle').textContent = 'Confirm import';
              const fl = main.querySelector('#cfFileLabel');
              if (fl) fl.classList.add('hidden');
              addCard.classList.remove('hidden');
              addCard.style.display = '';
              outlookCard.classList.add('hidden');
              outlookCard.style.display = 'none';
              addCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
            });
            const cancelBtn = prevBox.querySelector('#cfPreviewCancel');
            if (cancelBtn) cancelBtn.addEventListener('click', () => { prevBox.innerHTML = ''; });
          }
        } catch (err) { showError(err); }
      }));
    } catch (err) { box.innerHTML = '<p class="small muted">Could not load emails.</p>'; }
  };
  if (outlook.connected) loadMail('');
  const searchBtn = main.querySelector('#cfMailSearchBtn');
  if (searchBtn) searchBtn.addEventListener('click', () => loadMail(main.querySelector('#cfMailSearch').value.trim()));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    try {
      if (cfOutlookPick) {
        await api('/api/admin/cashflow/entries/from-outlook', {
          method: 'POST',
          body: JSON.stringify({
            messageId: cfOutlookPick.messageId, attachmentId: cfOutlookPick.attachmentId,
            direction: fd.get('direction'), category: fd.get('category'),
            amount: fd.get('amount'), date: fd.get('date'),
            truckId: fd.get('truckId') || undefined, loadId: fd.get('loadId') || undefined,
            note: fd.get('note') || undefined,
          }),
        });
        cfOutlookPick = null;
      } else {
        await api('/api/admin/cashflow/entries', { method: 'POST', body: fd });
      }
      toast('Entry saved.', 'ok');
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  });
  main.querySelectorAll('[data-delentry]').forEach((b) => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Delete entry', message: 'Delete this entry?', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/cashflow/entries/' + b.dataset.delentry, { method: 'DELETE' });
      renderAdminView('cashflow');
    } catch (err) { showError(err); }
  }));
}

/* ---------- Dispatch (admin) ---------- */
async function viewDispatch(main) {
  document.body.classList.add('chat-bg');
  ensureChatBgLayer();
  main.innerHTML = '<div class="chat-page"><h1>Chat</h1>' +
    '<div class="chat-layout">' +
      '<div class="chat-convos" id="chatConvos"><p class="muted">Loading…</p></div>' +
      '<div class="chat-panel">' +
        '<div class="chat-head" id="chatHead"></div>' +
        '<div class="chat-msgs" id="chatMsgs"><p class="muted">Loading…</p></div>' +
        '<div class="chat-attach-chip" id="chatAttachChip" hidden></div>' +
        '<div class="chat-delbar" id="chatDelBar" hidden><span id="chatDelCount"></span>' +
        '<button class="btn btn-danger btn-sm" id="chatDelBtn" type="button">Delete for everyone</button>' +
        '<button class="btn btn-ghost btn-sm" id="chatDelCancel" type="button">Cancel</button></div>' +
        '<form id="chatForm" class="chat-composer">' +
          '<button class="chat-attach-btn" id="chatAttachBtn" type="button" title="Attach a picture or file">📎</button>' +
          '<input type="file" id="chatFile" hidden>' +
          '<input type="file" id="chatWpFile" accept="image/*" hidden>' +
          '<input id="chatBody" placeholder="Type a message to the driver…" autocomplete="off">' +
          '<button class="btn" type="submit">Send</button>' +
        '</form>' +
        '<p class="muted small chat-note">Chat refreshes every 15 seconds.</p>' +
      '</div>' +
      '<aside class="chat-context" id="chatContext"></aside>' +
    '</div></div>';

  const LIVE_MS = 15 * 60 * 1000;
  let stagedFile = null;
  let threadList = [];
  let selectMode = false;
  const selectedMsgIds = new Set();
  const updateDelBar = () => {
    const bar = document.getElementById('chatDelBar');
    if (!bar) return;
    bar.hidden = !(selectMode && selectedMsgIds.size);
    const cnt = document.getElementById('chatDelCount');
    if (cnt) cnt.textContent = selectedMsgIds.size + ' selected';
  };
  const exitSelectMode = () => {
    selectMode = false;
    selectedMsgIds.clear();
    updateDelBar();
    renderHead();
    renderThread(threadList);
  };
  const initials = (name) => {
    const w = String(name || '?').trim().split(/\s+/);
    return ((w[0] || '')[0] + ((w[1] || '')[0] || '')).toUpperCase() || '?';
  };
  const selected = () => (state.chatConvos || []).find(c => c.driver.id === state.dispatchDriverId) || null;
  const attPreview = (m) => {
    if (!m) return 'No messages yet';
    if (m.body) return m.body;
    if (m.attachment) return m.attachment.mimeType && m.attachment.mimeType.startsWith('image/')
      ? '📎 Photo' : '📎 ' + (m.attachment.filename || 'File');
    return '';
  };

  const renderConvos = () => {
    const el = document.getElementById('chatConvos');
    if (!el) return;
    const convos = state.chatConvos || [];
    el.innerHTML = convos.length ? convos.map(c =>
      '<button class="convo-row' + (c.driver.id === state.dispatchDriverId ? ' active' : '') + '" type="button" data-convo="' + c.driver.id + '">' +
      '<span class="chat-avatar" style="background:' + driverColor(c.driver.id) + '">' + esc(initials(c.driver.name)) + '</span>' +
      '<span class="convo-mid"><span class="convo-name">' + esc(c.driver.name) + '</span>' +
      '<span class="convo-last">' + esc(attPreview(c.lastMessage)) + '</span></span>' +
      '<span class="convo-side">' + (c.lastMessage ? '<span class="convo-time">' + timeAgo(c.lastMessage.createdAt) + '</span>' : '') +
      (c.unread > 0 && c.driver.id !== state.dispatchDriverId ? '<span class="convo-unread">' + c.unread + '</span>' : '') + '</span></button>').join('')
      : '<p class="empty">No drivers yet.</p>';
    el.querySelectorAll('[data-convo]').forEach(b => b.addEventListener('click', () => {
      selectMode = false;
      selectedMsgIds.clear();
      updateDelBar();
      state.dispatchDriverId = parseInt(b.dataset.convo, 10);
      try { localStorage.setItem('lxl_dispatch_driver', String(state.dispatchDriverId)); } catch (e) {}
      renderConvos();
      renderHead();
      renderContext();
      loadThread();
    }));
  };

  const statusLine = (c) => {
    if (!c.location) return 'No location yet';
    const fresh = Date.now() - Date.parse(c.location.updatedAt) < LIVE_MS;
    if (!fresh) return 'Last update ' + timeAgo(c.location.updatedAt);
    const spd = typeof c.location.speedMph === 'number' ? Math.round(c.location.speedMph) : 0;
    return (spd > 2 ? 'Driving · ' + spd + ' mph' : 'Online') + (c.location.place ? ' · ' + c.location.place : '');
  };

  const renderHead = () => {
    const el = document.getElementById('chatHead');
    if (!el) return;
    const c = selected();
    if (!c) { el.innerHTML = ''; return; }
    el.innerHTML = '<span class="chat-avatar lg" style="background:' + driverColor(c.driver.id) + '">' + esc(initials(c.driver.name)) + '</span>' +
      '<span class="chat-head-texts"><span class="chat-head-name">' + esc(c.driver.name) + '</span>' +
      '<span class="chat-head-sub">' + esc(statusLine(c)) + '</span></span>' +
      '<span class="chat-head-unit">' + (c.truck ? 'Truck ' + esc(c.truck.unitNumber) : '') +
      (c.trailer ? ' · Trailer ' + esc(c.trailer.unitNumber) : '') + '</span>' +
      '<span class="chat-head-wp"><button class="chat-wp-btn" id="chatSelectBtn" type="button" title="Select messages to delete">🗑 Select</button>' +
      '<button class="chat-wp-btn" id="chatWpBtn" type="button" title="Change chat wallpaper">🖼 Wallpaper</button>' +
      '<button class="chat-wp-btn" id="chatWpReset" type="button" title="Remove wallpaper"' + (state.chatWpServerUrl ? '' : ' disabled') + '>✕ Remove</button></span>';
    const selBtn = document.getElementById('chatSelectBtn');
    if (selBtn) selBtn.addEventListener('click', () => {
      if (selectMode) exitSelectMode();
      else { selectMode = true; renderHead(); renderThread(threadList); }
    });
    const wpBtn = document.getElementById('chatWpBtn');
    if (wpBtn) wpBtn.addEventListener('click', () => document.getElementById('chatWpFile').click());
    const wpReset = document.getElementById('chatWpReset');
    if (wpReset) wpReset.addEventListener('click', async () => {
      try { await api('/api/admin/chat-wallpaper', { method: 'DELETE' }); } catch { /* ignore */ }
      state.chatWpServerUrl = null;
      applyWallpaper();
      renderHead();
    });
  };

  const renderContext = () => {
    const el = document.getElementById('chatContext');
    if (!el) return;
    const c = selected();
    if (!c) { el.innerHTML = ''; return; }
    const l = c.activeLoad;
    const loadCard = l
      ? '<div class="ctx-card"><div class="ctx-title">Active load</div>' +
        '<div class="ctx-ref">' + esc(l.reference) + '</div>' +
        '<div class="ctx-route">' + esc(shortPlace(l.pickupLocation)) + ' → ' + esc(shortPlace(l.deliveryLocation)) + '</div>' +
        '<div class="ctx-bar"><div class="ctx-fill" style="width:' + (l.progress || 0) + '%"></div></div>' +
        '<div class="ctx-pct">' + (l.progress || 0) + '% · delivery ' + fmtDate(l.deliveryAt) + '</div>' +
        '<div class="ctx-actions"><button class="btn btn-ghost btn-sm" type="button" data-ctx="documents">Documents</button>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-ctx="tracking">Tracking</button></div></div>'
      : '<div class="ctx-card"><div class="ctx-title">Active load</div><p class="muted small">No active load.</p></div>';
    const truckCard = '<div class="ctx-card"><div class="ctx-title">Truck</div>' +
      '<div class="ctx-sub">' + (c.truck ? esc(c.truck.unitNumber) + (c.trailer ? ' · Trailer ' + esc(c.trailer.unitNumber) : '') : 'No truck assigned') +
      (c.truck && c.truck.odometerMi != null ? '<br>' + Number(c.truck.odometerMi).toLocaleString('en-US') + ' mi' : '') + '</div></div>';
    el.innerHTML = loadCard + truckCard;
    el.querySelectorAll('[data-ctx]').forEach(b => b.addEventListener('click', () => {
      const v = b.dataset.ctx === 'documents' ? 'documents' : 'locations';
      state.adminView = v;
      renderAdminSidebar();
      renderAdminView(v);
    }));
  };

  const hydrateImages = (root) => {
    root.querySelectorAll('img[data-att-img]').forEach(async (img) => {
      const url = img.dataset.attImg;
      if (!url || img.dataset.loaded) return;
      img.dataset.loaded = '1';
      try {
        if (!state.attUrlCache) state.attUrlCache = new Map();
        if (!state.attUrlCache.has(url)) {
          const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + state.token } });
          if (!res.ok) return;
          state.attUrlCache.set(url, URL.createObjectURL(await res.blob()));
        }
        img.src = state.attUrlCache.get(url);
      } catch { /* leave the placeholder */ }
    });
  };

  const renderThread = (list) => {
    const thread = document.getElementById('chatMsgs');
    if (!thread) return;
    const c = selected();
    const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 140;
    thread.innerHTML = list.length ? list.map(m => {
      const mine = m.sender === 'dispatch';
      let inner = '';
      if (m.attachment) {
        if (m.attachment.mimeType && m.attachment.mimeType.startsWith('image/')) {
          inner += '<img class="chat-img" data-att-img="' + esc(m.attachment.url) + '" data-att-open="' + m.attachment.fileId + '" alt="' + esc(m.attachment.filename || 'Photo') + '">';
        } else {
          inner += '<button class="chat-file" type="button" data-att-open="' + m.attachment.fileId + '">📄 ' + esc(m.attachment.filename || 'File') + '</button>';
        }
      }
      if (m.body) inner += '<span>' + esc(m.body) + '</span>';
      const status = mine
        ? ' · <span class="tick' + (m.read ? ' seen' : '') + '">' + (m.read ? '✓✓ Seen' : m.delivered ? '✓ Delivered' : '✓ Sent') + '</span>'
        : '';
      const tooOld = Date.now() - Date.parse(m.createdAt) > 7 * 60 * 1000;
      const selBox = selectMode
        ? '<input type="checkbox" class="chat-sel" data-sel-msg="' + m.id + '"' + (selectedMsgIds.has(m.id) ? ' checked' : '') + (tooOld ? ' disabled title="Older than 7 minutes — can no longer be deleted for everyone"' : '') + '>'
        : '';
      return '<div class="chat-row' + (mine ? ' mine' : '') + (selectMode ? ' selecting' : '') + '">' + selBox + '<div class="chat-bubble' + (mine ? ' mine' : '') + '">' + inner + '</div>' +
        '<div class="chat-meta' + (mine ? ' mine' : '') + '">' + esc(mine ? (m.senderName || 'Dispatch') : (c ? c.driver.name : 'Driver')) + ' · ' + fmtDate(m.createdAt) + status + '</div></div>';
    }).join('') : '<p class="empty">No messages yet.</p>';
    thread.querySelectorAll('[data-sel-msg]').forEach(cb => cb.addEventListener('change', () => {
      const id = parseInt(cb.dataset.selMsg, 10);
      if (cb.checked) selectedMsgIds.add(id); else selectedMsgIds.delete(id);
      updateDelBar();
    }));
    thread.querySelectorAll('[data-att-open]').forEach(el => el.addEventListener('click', () => {
      const m = list.find(x => x.attachment && x.attachment.fileId === parseInt(el.dataset.attOpen, 10));
      if (m) downloadFile(m.attachment.url, m.attachment.filename, true, m.attachment.mimeType);
    }));
    hydrateImages(thread);
    if (nearBottom) thread.scrollTop = thread.scrollHeight;
  };

  const applyWallpaper = async () => {
    const msgs = document.getElementById('chatMsgs');
    if (!msgs) return;
    const url = state.chatWpServerUrl;
    if (!url) { msgs.style.backgroundImage = ''; return; }
    try {
      if (!state.attUrlCache) state.attUrlCache = new Map();
      if (!state.attUrlCache.has(url)) {
        const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + state.token } });
        if (!res.ok) return;
        state.attUrlCache.set(url, URL.createObjectURL(await res.blob()));
      }
      msgs.style.backgroundImage = 'linear-gradient(rgba(4, 9, 18, 0.62), rgba(4, 9, 18, 0.62)), url("' + state.attUrlCache.get(url) + '")';
      msgs.style.backgroundSize = 'cover';
      msgs.style.backgroundPosition = 'center';
    } catch { /* wallpaper is cosmetic */ }
  };

  const loadThread = async () => {
    if (!state.dispatchDriverId || state.adminView !== 'dispatch') return;
    try {
      const msgs = await api('/api/admin/messages/' + state.dispatchDriverId);
      threadList = Array.isArray(msgs) ? msgs : [];
      // Drop selections for messages that no longer exist.
      const alive = new Set(threadList.map(m => m.id));
      [...selectedMsgIds].forEach(id => { if (!alive.has(id)) selectedMsgIds.delete(id); });
      updateDelBar();
      renderThread(threadList);
    } catch { /* keep the old thread visible on a transient failure */ }
  };

  const refreshConvos = async () => {
    try {
      const convos = await api('/api/admin/dispatch/conversations');
      state.chatConvos = Array.isArray(convos) ? convos : [];
    } catch { return; }
    if (!state.chatConvos.some(c => c.driver.id === state.dispatchDriverId)) {
      state.dispatchDriverId = state.chatConvos.length ? state.chatConvos[0].driver.id : null;
    }
    state.driversCache = state.chatConvos.map(c => c.driver);
    renderConvos();
    renderHead();
    renderContext();
  };

  const delBtn = document.getElementById('chatDelBtn');
  if (delBtn) delBtn.addEventListener('click', async () => {
    const ids = [...selectedMsgIds];
    if (!ids.length || !state.dispatchDriverId) return;
    if (!(await confirmModal({ title: 'Delete messages', message: 'Delete ' + ids.length + ' message' + (ids.length === 1 ? '' : 's') + ' for everyone? The driver will no longer see them either.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      const r = await api('/api/admin/messages/' + state.dispatchDriverId, { method: 'DELETE', body: JSON.stringify({ ids }) });
      toast('Deleted ' + (r && r.deleted != null ? r.deleted : ids.length) + ' message' + (ids.length === 1 ? '' : 's') + ' for everyone.' + (r && r.skippedOld ? ' ' + r.skippedOld + ' skipped — older than 7 minutes.' : ''), 'ok');
      exitSelectMode();
      loadThread();
      refreshConvos();
    } catch (err) { showError(err); }
  });
  const delCancel = document.getElementById('chatDelCancel');
  if (delCancel) delCancel.addEventListener('click', exitSelectMode);

  const chip = document.getElementById('chatAttachChip');
  const fileInput = document.getElementById('chatFile');
  const renderChip = () => {
    if (!stagedFile) { chip.hidden = true; chip.innerHTML = ''; return; }
    chip.hidden = false;
    chip.innerHTML = '<span>📎 ' + esc(stagedFile.name) + '</span><button type="button" id="chatAttachClear" title="Remove attachment">✕</button>';
    document.getElementById('chatAttachClear').addEventListener('click', () => {
      stagedFile = null;
      fileInput.value = '';
      renderChip();
    });
  };
  document.getElementById('chatAttachBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    stagedFile = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
    renderChip();
  });
  const wpInput = document.getElementById('chatWpFile');
  wpInput.addEventListener('change', () => {
    const f = wpInput.files && wpInput.files[0];
    wpInput.value = '';
    if (!f) return;
    openWallpaperEditor(f, async (blob) => {
      try {
        const fd = new FormData();
        fd.append('file', blob, 'chat-wallpaper.jpg');
        const out = await api('/api/admin/chat-wallpaper', { method: 'POST', body: fd });
        state.chatWpServerUrl = out && out.url ? out.url : null;
        if (state.chatWpServerUrl) {
          if (!state.attUrlCache) state.attUrlCache = new Map();
          state.attUrlCache.set(state.chatWpServerUrl, URL.createObjectURL(blob));
        }
        await applyWallpaper();
        renderHead();
        toast('Chat wallpaper set.', 'ok');
        return true;
      } catch (err) { showError(err); return false; }
    });
  });

  document.getElementById('chatForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const bodyEl = document.getElementById('chatBody');
    const body = bodyEl.value.trim();
    if (!state.dispatchDriverId || (!body && !stagedFile)) return;
    try {
      if (stagedFile) {
        const fd = new FormData();
        fd.append('file', stagedFile);
        if (body) fd.append('body', body);
        await api('/api/admin/messages/' + state.dispatchDriverId + '/attachment', { method: 'POST', body: fd });
        stagedFile = null;
        fileInput.value = '';
        renderChip();
      } else {
        await api('/api/admin/messages/' + state.dispatchDriverId, { method: 'POST', body: JSON.stringify({ body }) });
      }
      bodyEl.value = '';
      await loadThread();
      refreshConvos();
    } catch (err) { showError(err); }
  });

  try {
    const wp = await api('/api/admin/chat-wallpaper');
    state.chatWpServerUrl = wp && wp.url ? wp.url : null;
  } catch { state.chatWpServerUrl = null; }
  await refreshConvos();
  await loadThread();
  applyWallpaper();
  const thread = document.getElementById('chatMsgs');
  if (thread) thread.scrollTop = thread.scrollHeight;
  pollAdminNotifications();
  addTimer(async () => { await refreshConvos(); await loadThread(); }, 10000);
}

/* ---------- Locations (live map) ---------- */
async function viewLocations(main) {
  document.body.classList.add('loc-bg'); // daytime highway photo + liquid glass (removed on view switch)
  ensureLocBgLayer();
  main.innerHTML = '<div class="loc-page">' +
    '<div class="loc-head"><div class="loc-head-text"><h1>Tracking</h1><p class="muted">Live locations of your drivers — last known position shows even after a driver signs out. Refreshes every 5 seconds. The road colours on the map are live traffic.</p></div>' +
    '<button class="btn loc-add-broker" id="addBrokerBtn" type="button">+ Add broker</button></div>' +
    '<div class="loc-layout" id="locLayout">' +
      '<div class="loc-map-panel"><div id="map"></div><p class="small loc-map-note" id="locMapNote" style="display:none"></p></div>' +
      '<div class="loc-search"><input id="locSearch" type="search" placeholder="Search driver — name, truck, trailer or city" autocomplete="off"></div>' +
      '<p class="loc-nomatch" id="locNoMatch" style="display:none">No driver matches that search.</p>' +
      '<p class="empty loc-empty" id="locEmpty" style="display:none">No driver locations yet — a location appears once a driver signs in and shares theirs.</p>' +
    '</div>' +
    '<div class="loc-brokers" id="locBrokers"></div></div>';
  state.locMap = null;
  state.locMapMarkers = [];
  state.locTraffic = null;
  state.locMapFitted = false;
  const LIVE_MS = 15 * 60 * 1000; // same freshness window as the dashboard's live dot
  const compass = (h) => {
    if (typeof h !== 'number') return '—';
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round(h / 45) % 8] + ' (' + Math.round(h) + '°)';
  };
  const speedText = (l) => {
    const base = typeof l.speedMph === 'number' ? Math.round(l.speedMph) + ' mph' : '—';
    // A stale fix must not read as live speed (owner, 2026-12-11: an
    // offline card showed a 12-hour-old 64 mph as if it were current).
    const stale = typeof l.speedMph === 'number' && l.updatedAt && (Date.now() - Date.parse(l.updatedAt) >= LIVE_MS);
    return stale ? base + ' (last known)' : base;
  };
  const isLive = (l) => !!(l && l.updatedAt && (Date.now() - Date.parse(l.updatedAt) < LIVE_MS));
  // Same phone-first / freshest-wins rule as the Dashboard
  // (effectiveDriverLoc): ELD only when the phone fix is >2 min old
  // AND the ELD fix is fresher than it. ELD rows stay labelled so
  // they are never mistaken for live phone GPS.
  const effectiveLoc = effectiveDriverLoc;
  const fmtMiles = (v) => Number(v).toLocaleString('en-US');
  // Clicking a driver card selects that driver: the card lights up gold,
  // his pin grows a gold ring, the map centers on him (traffic stays on)
  // and his popup opens. Clicking anywhere else pops the selection out.
  // The selection survives the 10s refresh (the popup is re-opened on
  // the rebuilt marker).
  let selectedDriverId = null;
  let searchQuery = '';
  let lastLocs = [];
  const byDriver = {}; // driverId -> { loc, marker }
  const layout = document.getElementById('locLayout');
  // The map panel spans grid rows sized by the search bar and the first
  // card, so its height changes as cards render / the search filters /
  // the window resizes — nudge Google Maps to resize (keeping the
  // center) or it can paint grey or clipped.
  const nudgeMap = () => {
    if (!state.locMap || !window.google || !google.maps) return;
    const c = state.locMap.getCenter();
    google.maps.event.trigger(state.locMap, 'resize');
    if (c) state.locMap.setCenter(c);
  };
  state.locNudgeMap = nudgeMap;
  if (!state.locResizeBound) {
    state.locResizeBound = true;
    window.addEventListener('resize', () => {
      if (state.adminView === 'locations' && state.locNudgeMap) state.locNudgeMap();
    });
  }
  const openDriverPopup = (l, marker) => {
    if (state.locInfo) state.locInfo.close();
    state.locInfo = new google.maps.InfoWindow({
      content: '<div style="color:#111827;font-size:14px;line-height:1.55;min-width:200px"><strong>' + esc(l.driverName || ('Driver ' + l.driverId)) + '</strong>' + (l.source === 'eld' ? ' <span style="background:#b45309;color:#fff;border-radius:4px;padding:1px 6px;font-size:11px">ELD location</span>' : '') + '<br>Near: <span id="loc-iw-city-' + l.driverId + '">Locating…</span><br>Speed: ' + speedText(l) + '<br>Heading: ' + compass(l.heading) + '<br>Last update: ' + esc(fmtDate(l.updatedAt)) + (l.source === 'eld' ? '<br>Phone GPS offline — showing TRC ELD' : '') + '</div>',
    });
    state.locInfo.open(state.locMap, marker);
    if (l.source === 'eld' && l.eldPlace) {
      const cel = document.getElementById('loc-iw-city-' + l.driverId);
      if (cel) cel.textContent = l.eldPlace;
    } else getCityState(l.lat, l.lng).then(place => {
      const cel = document.getElementById('loc-iw-city-' + l.driverId);
      if (cel) cel.textContent = place || '—';
    });
  };
  const paintSelection = () => {
    if (layout) layout.querySelectorAll('.loc-card').forEach(card => {
      card.classList.toggle('selected', Number(card.dataset.driverId) === selectedDriverId);
    });
    Object.keys(byDriver).forEach(id => {
      const rec = byDriver[id];
      if (rec && rec.marker) rec.marker.setIcon(driverPinIcon(rec.loc.driverName || '', rec.loc.driverId, Number(id) === selectedDriverId));
    });
  };
  const selectDriver = (driverId) => {
    selectedDriverId = driverId;
    paintSelection();
    const hit = byDriver[driverId];
    if (hit && state.locMap) {
      state.locMap.setCenter({ lat: Number(hit.loc.lat), lng: Number(hit.loc.lng) });
      state.locMap.setZoom(15);
      openDriverPopup(hit.loc, hit.marker);
    }
    nudgeMap();
  };
  const deselectDriver = () => {
    if (selectedDriverId === null) return;
    selectedDriverId = null;
    paintSelection();
    if (state.locInfo) state.locInfo.close();
    nudgeMap();
  };
  const cardHtml = (l) => {
    const live = isLive(l);
    const units = [l.truckUnit ? 'Truck ' + l.truckUnit : null, l.trailerUnit ? 'Trailer ' + l.trailerUnit : null].filter(Boolean).join(' · ') || 'No truck / trailer assigned';
    const search = (String(l.driverName || '') + ' truck ' + (l.truckUnit || '') + ' trailer ' + (l.trailerUnit || '')).toLowerCase();
    const odo = (l.odometerMi === null || l.odometerMi === undefined)
      ? '<div class="loc-mileage-v">—</div>'
      : '<div class="loc-mileage-v">' + fmtMiles(l.odometerMi) + ' <span>mi</span></div>';
    const caption = 'Live from TRC eLOGS — the truck\'s ELD odometer' + (l.odometerUpdatedAt ? ' · ' + esc(fmtDate(l.odometerUpdatedAt)) : '');
    return '<article class="loc-card' + (selectedDriverId !== null && l.driverId === selectedDriverId ? ' selected' : '') + '" data-driver-id="' + l.driverId + '" data-search="' + esc(search) + '">' +
      '<div class="loc-card-head"><div class="loc-card-id"><h3>' + esc(l.driverName || ('Driver ' + l.driverId)) + '</h3><div class="loc-units">' + esc(units) + '</div></div>' +
      '<span class="status-pill' + (live ? '' : ' off') + '"><span class="dot"></span>' + (l.source === 'eld' ? 'ELD location' : (live ? 'Driving' : 'Offline')) + '</span></div>' +
      '<div class="loc-speed"><span class="loc-speed-num"' + (live ? '' : ' style="opacity:.35"') + '>' + (typeof l.speedMph === 'number' ? Math.round(l.speedMph) : '—') + '</span><span class="loc-speed-unit"' + (live ? '' : ' style="opacity:.35"') + '>mph</span><span class="loc-speed-label">' + (live ? 'SPEED' : 'LAST SPEED') + '</span></div>' +
      '<div class="loc-meta">' +
        '<div><span class="k">Near</span>' + (l.source === 'eld' && l.eldPlace ? esc(l.eldPlace) + ' <span class="zip-slot" data-city-lat="' + esc(l.lat) + '" data-city-lng="' + esc(l.lng) + '"></span>' : '<span class="city-slot" data-city-lat="' + esc(l.lat) + '" data-city-lng="' + esc(l.lng) + '">Locating…</span>') + '</div>' +
        '<div><span class="k">Coordinates</span>' + esc(Number(l.lat).toFixed(5)) + ', ' + esc(Number(l.lng).toFixed(5)) + '</div>' +
        '<div><span class="k">Heading</span>' + compass(l.heading) + '</div>' +
        '<div><span class="k">Last update</span>' + esc(fmtDate(l.updatedAt)) + '</div>' +
        '<div><span class="k">Source</span>' + (l.source === 'eld' ? 'TRC ELD — phone GPS offline' : 'Phone GPS') + '</div>' +
      '</div>' +
      '<div class="loc-mileage"><div class="loc-mileage-k">TRUCK MILEAGE · LIVE</div>' + odo +
      '<div class="loc-mileage-cap">' + caption + '</div></div>' +
    '</article>';
  };
  // Cards are direct children of the grid layout (after the placed map
  // panel and search bar), so they auto-flow in API order: first card
  // beside the map, the rest underneath it two per row. Filtered-out
  // cards are display:none, so the visible ones reflow with no gaps.
  const renderCards = (locs) => {
    if (!layout) return;
    layout.querySelectorAll('.loc-card').forEach(el => el.remove());
    const anchor = document.getElementById('locNoMatch');
    if (locs.length && anchor) anchor.insertAdjacentHTML('beforebegin', locs.map(cardHtml).join(''));
    const empty = document.getElementById('locEmpty');
    if (empty) empty.style.display = locs.length ? 'none' : '';
    fillCitySlots();
    applyFilter();
  };
  const applyFilter = () => {
    if (!layout) return;
    const q = searchQuery.trim().toLowerCase();
    let visible = 0;
    layout.querySelectorAll('.loc-card').forEach(card => {
      const hit = !q || (card.dataset.search || '').includes(q) || card.textContent.toLowerCase().includes(q);
      card.style.display = hit ? '' : 'none';
      const rec = byDriver[Number(card.dataset.driverId)];
      if (rec && rec.marker) rec.marker.setVisible(hit);
      if (hit) visible += 1;
    });
    const noMatch = document.getElementById('locNoMatch');
    if (noMatch) noMatch.style.display = (q && lastLocs.length && visible === 0) ? '' : 'none';
    if (selectedDriverId !== null) {
      const sel = layout.querySelector('.loc-card[data-driver-id="' + selectedDriverId + '"]');
      if (!sel || sel.style.display === 'none') deselectDriver();
    }
    nudgeMap();
  };
  const loadLocs = async () => {
    if (state.adminView !== 'locations') return;
    try {
      const locs = await api('/api/admin/locations');
      const list = (Array.isArray(locs) ? locs : []).map(effectiveLoc);
      lastLocs = list;
      const mapEl = document.getElementById('map');
      if (mapEl && !state.locMap) {
        const g = await ensureGoogleMaps();
        if (!g) {
          mapEl.style.display = 'none';
          const note = document.getElementById('locMapNote');
          if (note) { note.style.display = 'block'; note.textContent = 'Map unavailable — Google Maps is not set up yet (the map key is missing). Driver locations are shown in the cards.'; }
        } else {
          state.locMap = new g.Map(mapEl, { center: { lat: 39.7684, lng: -86.1581 }, zoom: 5, mapTypeId: 'hybrid', streetViewControl: false });
          // Live traffic ON by default: green / amber / red road colours
          // show at a glance whether a driver is stuck in traffic. The
          // built-in Map | Satellite control stays available.
          state.locTraffic = new google.maps.TrafficLayer();
          state.locTraffic.setMap(state.locMap);
          // The panel reaches its final size only after the grid lays
          // out — resize the map into it or it can paint grey.
          requestAnimationFrame(nudgeMap);
          setTimeout(nudgeMap, 350);
        }
      }
      renderCards(list);
      if (state.locMap && window.google && google.maps) {
        (state.locMapMarkers || []).forEach(m => m.setMap(null));
        state.locMapMarkers = [];
        for (const k of Object.keys(byDriver)) delete byDriver[k];
        const bounds = new google.maps.LatLngBounds();
        list.forEach(l => {
          if (l.lat === undefined || l.lng === undefined) return;
          const pos = { lat: Number(l.lat), lng: Number(l.lng) };
          const marker = new google.maps.Marker({
            position: pos, map: state.locMap, title: l.driverName || ('Driver ' + l.driverId),
            icon: driverPinIcon(l.driverName || '', l.driverId, selectedDriverId !== null && l.driverId === selectedDriverId),
          });
          marker.addListener('click', () => selectDriver(l.driverId));
          state.locMapMarkers.push(marker);
          byDriver[l.driverId] = { loc: l, marker };
          bounds.extend(pos);
        });
        applyFilter(); // sync marker visibility with the search box
        if (selectedDriverId !== null && byDriver[selectedDriverId]) {
          // Keep the selected driver's popup open across refreshes, but
          // don't re-center — the user may have panned the map.
          openDriverPopup(byDriver[selectedDriverId].loc, byDriver[selectedDriverId].marker);
        } else if (!state.locMapFitted && state.locMapMarkers.length === 1) {
          state.locMap.setCenter(state.locMapMarkers[0].getPosition()); state.locMap.setZoom(12); state.locMapFitted = true;
        } else if (!state.locMapFitted && state.locMapMarkers.length > 1) {
          state.locMap.fitBounds(bounds); state.locMapFitted = true;
        }
        nudgeMap();
      }
    } catch (e) { showError(e); }
  };
  // Card clicks select the driver; clicks anywhere else in the layout
  // (but not on the map itself or in the search box) pop the selection
  // out — the same behaviour as the approved preview.
  layout.addEventListener('click', (e) => {
    const card = e.target.closest('.loc-card');
    if (card) { selectDriver(Number(card.dataset.driverId)); return; }
    if (e.target.closest('.loc-map-panel') || e.target.closest('.loc-search')) return;
    deselectDriver();
  });
  const searchInput = document.getElementById('locSearch');
  if (searchInput) searchInput.addEventListener('input', () => { searchQuery = searchInput.value || ''; applyFilter(); });
  const addBrokerBtn = document.getElementById('addBrokerBtn');
  if (addBrokerBtn) addBrokerBtn.addEventListener('click', () => openBrokerModal());
  renderBrokerAccesses();
  await loadLocs();
  addTimer(loadLocs, 5000);
}

/* ---------- Broker tracking access (Tracking page) ---------- */
// The list under the map: every live broker link, with copy + delete.
// Access ends on its own when the load completes; Delete ends it now.
async function renderBrokerAccesses() {
  const host = document.getElementById('locBrokers');
  if (!host) return;
  let rows = [];
  try { rows = await api('/api/admin/broker-access'); } catch { host.innerHTML = ''; return; }
  if (!rows.length) {
    host.innerHTML = '<h2 class="loc-brokers-title">Broker access</h2>' +
      '<p class="muted">No broker has tracking access right now. Use <strong>+ Add broker</strong> to give a broker a link that shows only their driver&rsquo;s live location for their load.</p>';
    return;
  }
  host.innerHTML = '<h2 class="loc-brokers-title">Broker access</h2>' + rows.map((a) => {
    const full = location.origin + a.url;
    const ended = a.loadStatus === 'completed';
    return '<div class="broker-card">' +
      '<div class="broker-main"><strong>' + esc(a.brokerName) + '</strong>' +
      (a.brokerCompany ? ' <span class="muted">&middot; ' + esc(a.brokerCompany) + '</span>' : '') +
      '<div class="muted small">Driver: ' + esc(a.driverName || '') + (a.loadReference ? ' &middot; Load ' + esc(a.loadReference) : ' &middot; driver&rsquo;s active load') +
      (ended ? ' &middot; <span class="broker-ended">Load completed &mdash; tracking ended</span>' : ' &middot; <span class="broker-live">Live</span>') + '</div>' +
      '<div class="muted small">Created ' + esc(fmtDate(a.createdAt)) + (a.lastViewedAt ? ' &middot; Last opened ' + esc(fmtDate(a.lastViewedAt)) : ' &middot; Not opened yet') + '</div></div>' +
      '<div class="broker-actions"><input class="broker-link" readonly value="' + esc(full) + '">' +
      '<button class="btn small" data-copy-broker="' + a.id + '" type="button">Copy link</button>' +
      '<button class="btn danger small" data-delete-broker="' + a.id + '" type="button">Delete</button></div>' +
      '</div>';
  }).join('') +
    '<p class="muted small">Access ends on its own when the load is completed. Deleting ends it right away &mdash; the broker&rsquo;s link stops working immediately.</p>';
  host.querySelectorAll('[data-copy-broker]').forEach((btn) => btn.addEventListener('click', async () => {
    const input = btn.parentElement.querySelector('.broker-link');
    try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand('copy'); }
    toast('Tracking link copied.', 'ok');
  }));
  host.querySelectorAll('[data-delete-broker]').forEach((btn) => btn.addEventListener('click', async () => {
    const a = rows.find((r) => r.id === Number(btn.dataset.deleteBroker));
    if (!(await confirmModal({ title: 'Delete tracking access', message: 'Delete tracking access for ' + (a ? a.brokerName : 'this broker') + '? Their link stops working right away.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/admin/broker-access/' + btn.dataset.deleteBroker, { method: 'DELETE' });
      toast('Broker access deleted.', 'ok');
      renderBrokerAccesses();
    } catch (e) { showError(e); }
  }));
}

function closeBrokerModal() { const m = document.getElementById('brokerModal'); if (m) m.remove(); }

async function openBrokerModal() {
  closeBrokerModal();
  let drivers = [], loads = [];
  try {
    [drivers, loads] = await Promise.all([api('/api/admin/drivers'), api('/api/admin/loads')]);
  } catch (e) { showError(e); return; }
  const modal = document.createElement('div');
  modal.id = 'brokerModal';
  modal.className = 'docs-modal-backdrop';
  modal.innerHTML = '<div class="docs-modal broker-modal"><div class="docs-modal-head"><strong>Give a broker tracking access</strong>' +
    '<button class="icon-btn" id="brokerClose" type="button" aria-label="Close">&#10005;</button></div>' +
    '<p class="muted small" style="margin:0 0 10px">The broker gets a private link showing only this driver&rsquo;s live location for this load &mdash; no login, nothing else in the portal. Access ends on its own when the load completes; you can delete it anytime.</p>' +
    '<form id="brokerForm" class="broker-form">' +
    '<label>Broker name<input id="brokerName" required placeholder="e.g. Sonja Ross"></label>' +
    '<label>Company <span class="muted">(optional)</span><input id="brokerCompany" placeholder="e.g. D &amp; L Transport"></label>' +
    '<label>Driver<select id="brokerDriver" required>' + drivers.map((d) => '<option value="' + d.id + '">' + esc(d.name) + '</option>').join('') + '</select></label>' +
    '<label>Load<select id="brokerLoad"></select></label>' +
    '<p class="error" id="brokerError" style="display:none"></p>' +
    '<div class="broker-form-actions"><button class="btn btn-ghost" id="brokerCancel" type="button">Cancel</button>' +
    '<button class="btn" type="submit">Create access</button></div></form></div>';
  document.body.appendChild(modal);
  const loadSel = modal.querySelector('#brokerLoad');
  const fillLoads = () => {
    const did = Number(modal.querySelector('#brokerDriver').value);
    const mine = loads.filter((l) => l.driverId === did);
    const active = mine.filter((l) => l.status === 'active');
    const rest = mine.filter((l) => l.status !== 'active');
    loadSel.innerHTML = '<option value="">Driver&rsquo;s active load (automatic)</option>' +
      active.map((l) => '<option value="' + l.id + '">' + esc(l.reference) + ' &mdash; active</option>').join('') +
      rest.map((l) => '<option value="' + l.id + '">' + esc(l.reference) + ' &mdash; ' + esc(l.status) + '</option>').join('');
  };
  fillLoads();
  modal.querySelector('#brokerDriver').addEventListener('change', fillLoads);
  modal.querySelector('#brokerClose').addEventListener('click', closeBrokerModal);
  modal.querySelector('#brokerCancel').addEventListener('click', closeBrokerModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeBrokerModal(); });
  modal.querySelector('#brokerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = modal.querySelector('#brokerError');
    try {
      await api('/api/admin/broker-access', {
        method: 'POST',
        body: JSON.stringify({
          brokerName: modal.querySelector('#brokerName').value,
          brokerCompany: modal.querySelector('#brokerCompany').value,
          driverId: Number(modal.querySelector('#brokerDriver').value),
          loadId: loadSel.value ? Number(loadSel.value) : null,
        }),
      });
      closeBrokerModal();
      toast('Broker access created &mdash; copy the link from the list below.', 'ok');
      renderBrokerAccesses();
    } catch (err2) {
      errEl.textContent = err2.message || 'Could not create access';
      errEl.style.display = 'block';
    }
  });
}

/* ---------- Rate Cons ---------- */
/* The RC full-page background is a real fixed layer (not a body
   background): body backgrounds are unreliable for glass — backdrop
   filters don't always see them, and iOS Safari ignores
   background-attachment: fixed. A fixed div paints behind everything
   and the glass blurs it properly. */
function ensureRcBgLayer() {
  if (!document.getElementById('rcBgLayer')) {
    const layer = document.createElement('div');
    layer.id = 'rcBgLayer';
    document.body.prepend(layer);
  }
}
function removeRcBgLayer() {
  const layer = document.getElementById('rcBgLayer');
  if (layer) layer.remove();
}
async function viewRateCons(main) {
  state.rcOutlook = null;
  document.body.classList.add('rc-bg'); // full-page money background + glass (removed on view switch)
  ensureRcBgLayer();
  const [rcs, loads, outlook] = await Promise.all([
    api('/api/admin/rate-confirmations'),
    api('/api/admin/loads').catch(() => []),
    api('/api/admin/outlook/status').catch(() => ({ configured: false, connected: false, email: null })),
  ]);
  const list = (Array.isArray(rcs) ? rcs : []).slice().sort((a, b) => String(b.pickupDate || '').localeCompare(String(a.pickupDate || '')));
  const loadList = (Array.isArray(loads) ? loads : []).filter(l => l && l.reference);
  const shortPlace = (a) => (a || '').split(',').pop().replace(/\s*\d{5}(-\d{4})?\s*$/, '').trim();
  const stateOf = (a) => { const m = (a || '').match(/\b([A-Z]{2})\s+\d{5}/); return m ? m[1] : ''; };
  const dateOf = (iso, tz) => {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Indiana/Indianapolis', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)); }
    catch { return (iso || '').slice(0, 10); }
  };
  const previewName = (l, ext) => l ? l.reference + '_' + stateOf(l.pickupLocation) + '-' + stateOf(l.deliveryLocation) + '_' + dateOf(l.pickupAt, l.pickupTimezone) + '_to_' + dateOf(l.deliveryAt, l.deliveryTimezone) + '.' + (ext || 'pdf') : '';
  const loadOptions = loadList.map(l => '<option value="' + l.id + '">' + esc(l.reference) + ' · ' + esc(shortPlace(l.pickupLocation)) + ' → ' + esc(shortPlace(l.deliveryLocation)) + '</option>').join('');
  // Option B + D stats (owner's pick 2026-11-15): totals over ALL rate
  // cons — booked total, how many, and the average load.
  const totalCents = list.reduce((s, r) => s + (Number(r.rateCents) || 0), 0);
  const avgCents = list.length ? Math.round(totalCents / list.length) : 0;
  const chipOf = (name) => {
    const n = String(name || '').trim();
    if (!n) return '—';
    const m = n.match(/([A-Za-z])\s*&\s*([A-Za-z])/);
    if (m) return (m[1] + '&' + m[2]).toUpperCase();
    const words = n.replace(/[^A-Za-z ]/g, ' ').split(/\s+/).filter(Boolean);
    return (((words[0] || '')[0] || '') + ((words[1] || '')[0] || '')).toUpperCase() || '—';
  };
  const rcStats = '<div class="rc-stats">' +
    '<div class="rc-stat"><div class="num">' + fmtMoney(totalCents) + '</div><div class="lab">Booked total</div></div>' +
    '<div class="rc-stat"><div class="num">' + list.length + '</div><div class="lab">Rate cons</div></div>' +
    '<div class="rc-stat"><div class="num">' + fmtMoney(avgCents) + '</div><div class="lab">Average load</div></div></div>';
  main.innerHTML = '<div class="rc-page"><div class="rc-head"><h1>Rate Confirmations</h1><button class="btn" id="rcAddBtn" aria-expanded="false">+ Add RC</button></div>' + rcStats + '<div id="rcAddWrap" style="display:none">' +
    '<div class="card"><h2>Upload rate confirmation</h2>' +
    '<form id="rcForm">' +
    '<div class="form-row">' +
    '<div class="field"><label>File *</label><input type="file" name="file" id="rcFile" required></div>' +
    '<div class="field"><label>Load</label><select name="loadId" id="rcLoad"><option value="">✨ Create the load automatically from this RC</option>' + loadOptions + '</select></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Broker</label><input type="text" id="rcBroker" autocomplete="off" placeholder="Read from the RC — correct it if it\'s wrong"></div>' +
    '<div class="field"><label>Amount</label><input type="number" id="rcAmount" min="0" step="0.01" placeholder="e.g. 2400.00 — or leave blank and the system reads it"></div>' +
    '</div><p class="small muted" id="rcAmountHint" style="display:none">Detected from the RC — correct it if it\'s wrong.</p>' +
    '<p class="small" id="rcReadSummary" style="display:none"></p>' +
    '<div id="rcRouteFields" style="display:none">' +
    '<div class="form-row">' +
    '<div class="field"><label>Load number</label><input type="text" id="rcReference" autocomplete="off" placeholder="Read from the RC — fill it in if the read missed it"></div>' +
    '<div class="field"><label>Pickup date</label><input type="date" id="rcPickupDate"></div>' +
    '<div class="field"><label>Delivery date</label><input type="date" id="rcDeliveryDate"></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Pickup city</label><input type="text" id="rcPickupCity" autocomplete="off"></div>' +
    '<div class="field"><label>Pickup state</label><input type="text" id="rcPickupState" maxlength="2" autocomplete="off"></div>' +
    '<div class="field"><label>Pickup ZIP</label><input type="text" id="rcPickupZip" autocomplete="off"></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Delivery city</label><input type="text" id="rcDeliveryCity" autocomplete="off"></div>' +
    '<div class="field"><label>Delivery state</label><input type="text" id="rcDeliveryState" maxlength="2" autocomplete="off"></div>' +
    '<div class="field"><label>Delivery ZIP</label><input type="text" id="rcDeliveryZip" autocomplete="off"></div>' +
    '</div>' +
    '<p class="small muted">Load number, route and dates read from the RC — correct anything that\'s wrong, or fill the boxes in by hand when the read misses something. What\'s in these boxes is what the load gets created with.</p>' +
    '</div>' +
    '<p class="small muted">Auto: the system reads the RC and creates the load — LXL reference, pickup and delivery city/state, driver from the RC — and the file is renamed to <code id="rcPreview"></code>. Or pick an existing load to attach it to.</p>' +
    '<div class="form-actions"><button class="btn" type="submit">Upload</button></div>' +
    '<p id="rcResult" class="small mt"></p></form>' +
    '</div>' +
    '<div class="card"><h2>From Outlook email</h2>' +
    (outlook && outlook.configured
      ? (outlook.connected
        ? '<p class="small">Connected as <strong>' + esc(outlook.email || '') + '</strong> — pick the RC email, then the file.</p>' +
          '<div class="form-actions"><button class="btn btn-sm" id="outlookPick">Pick from Outlook</button> <button class="btn btn-sm" id="rcImportAll">Import ALL rate confirmations</button> <button class="btn btn-ghost btn-sm" id="outlookDisconnect">Disconnect</button></div>' +
          '<p id="rcImportStatus" class="small mt"></p>'
        : '<p class="small muted">Connect your Outlook mailbox — then the RC comes straight from the email you pick, no downloading.</p>' +
          '<div class="form-actions"><button class="btn btn-sm" id="outlookConnect">Connect Outlook</button></div>')
      : '<p class="small muted">Outlook email is not set up on the server yet.</p>') +
    '<div id="outlookPicker" style="display:none" class="mt"></div>' +
    '<p id="outlookChosen" class="small mt"></p></div></div>' +
    '<div id="rcEditWrap" style="display:none\">' +
    '<div class="card"><h2>Edit rate confirmation</h2>' +
    '<form id="rcEditForm">' +
    '<div class="form-row">' +
    '<div class="field"><label>Broker</label><input type="text" id="rcEBroker" autocomplete="off"></div>' +
    '<div class="field"><label>Load number</label><input type="text" id="rcEReference" autocomplete="off"></div>' +
    '<div class="field"><label>Amount</label><input type="number" id="rcEAmount" min="0" step="0.01"></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Pickup city</label><input type="text" id="rcEPickupCity" autocomplete="off"></div>' +
    '<div class="field"><label>Pickup state</label><input type="text" id="rcEPickupState" maxlength="2" autocomplete="off"></div>' +
    '<div class="field"><label>Pickup ZIP</label><input type="text" id="rcEPickupZip" autocomplete="off"></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Delivery city</label><input type="text" id="rcEDeliveryCity" autocomplete="off"></div>' +
    '<div class="field"><label>Delivery state</label><input type="text" id="rcEDeliveryState" maxlength="2" autocomplete="off"></div>' +
    '<div class="field"><label>Delivery ZIP</label><input type="text" id="rcEDeliveryZip" autocomplete="off"></div>' +
    '</div>' +
    '<div class="form-row">' +
    '<div class="field"><label>Pickup date</label><input type="date" id="rcEPickupDate"></div>' +
    '<div class="field"><label>Delivery date</label><input type="date" id="rcEDeliveryDate"></div>' +
    '</div>' +
    '<p class="small muted">Edits this rate confirmation only — the load itself does not change. City/ZIP are pre-filled from the linked load when the RC row has none saved.</p>' +
    '<div class="form-actions"><button class="btn" type="submit">Save changes</button> <button class="btn btn-ghost" type="button" id="rcECancel">Cancel</button></div>' +
    '<p id="rcEResult" class="small mt"></p></form>' +
    '</div></div>' +
    '<div class="card"><div class="rc-search"><input id="rcSearch" type="search" placeholder="Search rate confirmations — reference, broker, route…"></div><div class="rc-rows">' +
    list.map(r => '<div class="rc-row" data-rc-row>' +
      '<span class="rc-chip">' + esc(chipOf(r.broker)) + '</span>' +
      '<span class="rc-ref">' + esc(r.reference) + '</span>' +
      '<span class="rc-broker">' + esc(r.broker || '—') + '</span>' +
      '<span class="rc-route">' + esc(r.pickupState) + ' → ' + esc(r.deliveryState) + '</span>' +
      '<span class="rc-dates">' + fmtDateOnly(r.pickupDate) + ' → ' + fmtDateOnly(r.deliveryDate) + '</span>' +
      '<span class="rc-file">' + esc(r.filename || '') + '</span>' +
      '<span class="rc-rate"><button type="button" class="rc-rate-btn" data-rc-rate="' + r.id + '" title="Click to correct the amount">' + (r.rateCents != null ? fmtMoney(r.rateCents) : 'Add amount') + '</button></span>' +
      '<span class="rc-btns"><button class="btn btn-ghost btn-sm" data-rc-view="' + r.id + '">View</button> ' +
      '<button class="btn btn-ghost btn-sm" data-rc-dl="' + r.id + '">Download</button> ' +
      '<button class="btn btn-ghost btn-sm" data-rc-edit="' + r.id + '">Edit</button> ' +
      '<button class="btn btn-danger btn-sm" data-rc-del="' + r.id + '">Delete</button></span></div>').join('') +
    '</div><p class="empty" id="rcNoMatch" style="display:none">No rate confirmations match your search.</p>' + (list.length ? '' : '<p class="empty">No rate confirmations yet.</p>') + '</div></div>';

  const rcForm = document.getElementById('rcForm');
  if (rcForm) {
    const updatePreview = () => {
      const sel = document.getElementById('rcLoad');
      const f = document.getElementById('rcFile');
      const l = loadList.find(x => String(x.id) === (sel && sel.value));
      const pickedName = (state.rcOutlook && state.rcOutlook.name) || (f && f.files && f.files[0] ? f.files[0].name : '');
      const ext = pickedName ? (pickedName.split('.').pop() || 'pdf') : 'pdf';
      const pv = document.getElementById('rcPreview');
      if (pv) pv.textContent = l ? previewName(l, ext) : '(named from the RC)';
    };
    document.getElementById('rcLoad').addEventListener('change', updatePreview);
    document.getElementById('rcFile').addEventListener('change', updatePreview);
    updatePreview();
    // Amount box (owner, 2026-11-19): when a file is picked, read its
    // rate on the server and pre-fill the box BEFORE uploading — the
    // admin can correct it, and the box value is what gets saved.
    const rcAmountEl = document.getElementById('rcAmount');
    const rcBrokerEl = document.getElementById('rcBroker');
    const rcAmountHint = document.getElementById('rcAmountHint');
    const rcReadSummary = document.getElementById('rcReadSummary');
    // Manual load-number / route / date boxes (owner, 2026-11-25,
    // extended 2026-12-04): pre-filled with what the system read.
    // EVERY non-empty box value is sent with the upload — not just
    // values changed vs the read — so the admin can also fill the
    // boxes in by hand when the read missed the route or the load
    // number entirely. (The changed-only rule used to drop typed
    // values whenever detection had found nothing to compare
    // against, and the boxes stayed hidden unless a city was read.)
    const rcRouteFields = document.getElementById('rcRouteFields');
    const rcRouteEls = {
      reference: document.getElementById('rcReference'),
      pickupCity: document.getElementById('rcPickupCity'),
      pickupState: document.getElementById('rcPickupState'),
      pickupZip: document.getElementById('rcPickupZip'),
      deliveryCity: document.getElementById('rcDeliveryCity'),
      deliveryState: document.getElementById('rcDeliveryState'),
      deliveryZip: document.getElementById('rcDeliveryZip'),
      pickupDate: document.getElementById('rcPickupDate'),
      deliveryDate: document.getElementById('rcDeliveryDate'),
    };
    let rcDetected = null;
    const manualFields = () => {
      const out = {};
      for (const k of Object.keys(rcRouteEls)) {
        const el = rcRouteEls[k];
        if (!el) continue;
        const v = el.value.trim();
        if (v) out[k] = v;
      }
      return out;
    };
    document.getElementById('rcFile').addEventListener('change', async () => {
      if (rcAmountEl) rcAmountEl.value = '';
      if (rcBrokerEl) rcBrokerEl.value = '';
      if (rcAmountHint) rcAmountHint.style.display = 'none';
      if (rcReadSummary) { rcReadSummary.style.display = 'none'; rcReadSummary.textContent = ''; }
      rcDetected = null;
      if (rcRouteFields) rcRouteFields.style.display = 'none';
      for (const k of Object.keys(rcRouteEls)) if (rcRouteEls[k]) rcRouteEls[k].value = '';
      const fEl = document.getElementById('rcFile');
      const file = fEl && fEl.files && fEl.files[0];
      if (!file) return;
      // A file is chosen: the manual load-number/route/date boxes
      // are ALWAYS available from here on (owner, 2026-12-04) —
      // not only when the read happens to find a city.
      if (rcRouteFields) rcRouteFields.style.display = '';
      if (rcReadSummary) { rcReadSummary.textContent = 'Opening the document and reading it…'; rcReadSummary.style.display = ''; }
      try {
        const fd = new FormData();
        fd.append('file', file);
        const det = await api('/api/admin/rate-confirmations/detect', { method: 'POST', body: fd });
        if (det && det.rateCents != null && rcAmountEl) {
          rcAmountEl.value = (Number(det.rateCents) / 100).toFixed(2);
          if (rcAmountHint) rcAmountHint.style.display = '';
        }
        if (det) {
          rcDetected = det;
          if (rcBrokerEl && det.broker) rcBrokerEl.value = det.broker;
          for (const k of Object.keys(rcRouteEls)) if (rcRouteEls[k]) rcRouteEls[k].value = det[k] || '';
          // The manual boxes were already shown when the file was
          // picked — they stay visible whatever the read found, so
          // a missed city/state/load number can be typed in by hand.
        }
        // Show EVERYTHING the system read out of the document (owner,
        // 2026-11-23) — load number, broker, amount, full route and
        // dates — so the admin sees the read before uploading.
        if (rcReadSummary && det) {
          const place = (city, st, zip) => city ? city + ', ' + (st || '') + (zip ? ' ' + zip : '') : '';
          const parts = [];
          if (det.reference) parts.push('Load ' + det.reference);
          if (det.broker) parts.push(det.broker);
          if (det.rateCents != null) parts.push(fmtMoney(det.rateCents));
          const route = [place(det.pickupCity, det.pickupState, det.pickupZip), place(det.deliveryCity, det.deliveryState, det.deliveryZip)].filter(Boolean).join(' → ');
          if (route) parts.push(route);
          if (det.pickupDate || det.deliveryDate) parts.push(fmtDateOnly(det.pickupDate) + ' → ' + fmtDateOnly(det.deliveryDate));
          rcReadSummary.textContent = parts.length
            ? '✓ Read from the RC: ' + parts.join(' · ')
            : 'The system opened this file but couldn\'t read its details — type the amount in, or pick the load above.';
          rcReadSummary.style.display = '';
        }
      } catch { /* detection is best-effort — the box stays empty for manual entry */ if (rcReadSummary) { rcReadSummary.textContent = 'The system couldn\'t read this file — type the amount in, or pick the load above.'; rcReadSummary.style.display = ''; } }
    });
    rcForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const loadId = document.getElementById('rcLoad').value;
      try {
        let res;
        // Broker correction (owner, 2026-11-25): same changed-only
        // rule as the route boxes — an untouched broker box sends
        // nothing and the read stands.
        const brokerVal = rcBrokerEl ? rcBrokerEl.value.trim() : '';
        const brokerFix = brokerVal && (!rcDetected || brokerVal.toUpperCase() !== String(rcDetected.broker || '').trim().toUpperCase()) ? brokerVal : null;
        if (state.rcOutlook) {
          res = await api('/api/admin/rate-confirmations/from-outlook', { method: 'POST', body: JSON.stringify({ loadId, messageId: state.rcOutlook.messageId, attachmentId: state.rcOutlook.attachmentId, subject: state.rcOutlook.subject, ...(brokerFix ? { broker: brokerFix } : {}), ...manualFields() }) });
        } else {
          const fd = new FormData(rcForm);
          const amtVal = rcAmountEl ? rcAmountEl.value.trim() : '';
          if (amtVal !== '') {
            const dollars = parseFloat(amtVal);
            if (Number.isFinite(dollars) && dollars >= 0) fd.set('rateCents', String(Math.round(dollars * 100)));
          }
          if (brokerFix) fd.set('broker', brokerFix);
          const manual = manualFields();
          for (const k of Object.keys(manual)) fd.set(k, manual[k]);
          res = await api('/api/admin/rate-confirmations', { method: 'POST', body: fd });
        }
        const saved = (res && (res.filename || (res.rateConfirmation && res.rateConfirmation.filename))) || '';
        const loadMsg = res && res.loadReference ? (res.loadCreated ? ' Load ' + res.loadReference + ' created: ' + (res.loadRoute || '') + '.' : ' Attached to load ' + res.loadReference + '.') : '';
        document.getElementById('rcResult').textContent = (saved ? 'Saved as: ' + saved : 'Uploaded.') + loadMsg;
        toast('Rate confirmation uploaded' + (saved ? ' as ' + saved : '') + '.' + loadMsg, 'ok');
        renderAdminView('ratecons');
      } catch (err) {
        // Keep the failure on screen under the form (owner, 2026-12-04:
        // a failed read looked like "nothing happened" once the toast
        // faded) — the toast still fires as well.
        const rr = document.getElementById('rcResult');
        if (rr) rr.textContent = 'Upload failed: ' + (err && err.message ? err.message : 'Something went wrong.');
        showError(err);
      }
    });
  }
  // Outlook: connect this admin's mailbox, pick the RC email + file.
  const outlookConnect = document.getElementById('outlookConnect');
  if (outlookConnect) outlookConnect.addEventListener('click', async () => {
    try {
      const res = await api('/api/admin/outlook/auth-url');
      window.open(res.url, '_blank');
      toast('Sign in to Microsoft in the new tab, then come back here.', 'ok');
    } catch (err) { showError(err); }
  });
  const outlookDisconnect = document.getElementById('outlookDisconnect');
  if (outlookDisconnect) outlookDisconnect.addEventListener('click', async () => {
    try {
      await api('/api/admin/outlook/disconnect', { method: 'POST', body: JSON.stringify({}) });
      toast('Outlook disconnected.', 'ok');
      renderAdminView('ratecons');
    }
    catch (err) { showError(err); }
  });
  const outlookPick = document.getElementById('outlookPick');
  if (outlookPick) outlookPick.addEventListener('click', () => loadOutlookMessages(''));
  const rcStatusEl = document.getElementById('rcImportStatus');
  if (rcStatusEl && rcImportDoneMsg) rcStatusEl.textContent = rcImportDoneMsg;
  const rcImportAll = document.getElementById('rcImportAll');
  if (rcImportAll) rcImportAll.addEventListener('click', async () => {
    const status = document.getElementById('rcImportStatus');
    rcImportAll.disabled = true;
    const tot = { imported: 0, loadsCreated: 0, alreadyHave: 0, notRc: 0, skipped: 0, heldOut: 0, unverified: 0, bolsAdded: 0, bolsDuplicate: 0, bolsUnmatched: 0 };
    const skippedSubjects = [];
    const heldOutSubjects = [];
    const bolsUnmatchedSubjects = [];
    let cursor = null;
    let mailboxes = [];
    let schedules = 0;
    let paidLoads = 0;
    let lastPhase = 'sched';
    let lastSkip = '';
    let finished = false;
    try {
      for (let round = 0; round < 5000; round++) {
        if (status) status.textContent = 'Working… ' + ({ sched: 'reading OTR schedules to build the paid-load list', rc: 'importing rate confirmations', bol: 'filing BOLs into the loads' }[lastPhase] || lastPhase) + '. So far: ' + tot.imported + ' imported, ' + tot.loadsCreated + ' loads created, ' + tot.heldOut + ' held out, ' + tot.bolsAdded + ' BOLs filed. Paid loads found: ' + paidLoads + '.' + (lastSkip ? ' Last skipped: ' + lastSkip : '');
        const r = await api('/api/admin/rate-confirmations/import-all', { method: 'POST', body: JSON.stringify({ cursor }) });
        tot.imported += r.imported || 0;
        tot.loadsCreated += r.loadsCreated || 0;
        tot.alreadyHave += r.alreadyHave || 0;
        tot.notRc += r.notRc || 0;
        tot.skipped += r.skipped || 0;
        tot.heldOut += r.heldOut || 0;
        tot.unverified += r.unverified || 0;
        tot.bolsAdded += r.bolsAdded || 0;
        tot.bolsDuplicate += r.bolsDuplicate || 0;
        tot.bolsUnmatched += r.bolsUnmatched || 0;
        (r.bolsUnmatchedSubjects || []).forEach((x) => { if (bolsUnmatchedSubjects.length < 10) bolsUnmatchedSubjects.push(x); });
        (r.skippedSubjects || []).forEach((x) => { if (skippedSubjects.length < 10) skippedSubjects.push(x); });
        (r.heldOutSubjects || []).forEach((x) => { if (heldOutSubjects.length < 10) heldOutSubjects.push(x); });
        if (Array.isArray(r.mailboxes) && r.mailboxes.length) mailboxes = r.mailboxes;
        if (typeof r.schedules === 'number') schedules = r.schedules;
        if (typeof r.paidLoads === 'number') paidLoads = r.paidLoads;
        cursor = r.nextCursor;
        if (r.phase) lastPhase = r.phase;
        if (r.lastSkip) lastSkip = r.lastSkip;
        if (r.done || !cursor) { finished = true; break; }
      }
      if (!finished) {
        if (status) status.textContent = 'Still working — the import is not finished yet. Click "Import ALL rate confirmations" again and it continues where it left off (nothing is ever imported twice). Progress so far: ' + tot.imported + ' imported, ' + tot.loadsCreated + ' loads created, ' + tot.heldOut + ' held out, ' + tot.bolsAdded + ' BOLs filed.';
        rcImportAll.disabled = false;
        return;
      }
      if (status) status.textContent = 'Done — scanned mailbox(es): ' + (mailboxes.join(', ') || 'none connected') + '. ' +
        'Found ' + schedules + ' OTR schedules covering ' + paidLoads + ' paid loads. ' +
        'Imported ' + tot.imported + ' rate confirmations and created ' + tot.loadsCreated + ' past loads (completed, assigned to their drivers). ' +
        (tot.unverified ? tot.unverified + ' of them were not on any OTR schedule (imported on your say-so — a cancelled one can be deleted from its load). ' : '') +
        tot.alreadyHave + ' were already there (a duplicate is never imported twice). ' +
        (tot.heldOut ? tot.heldOut + ' rate confirmations were LEFT OUT — no load number could be read from them' + (heldOutSubjects.length ? ': ' + heldOutSubjects.join(' · ') : '') + '. ' : '') +
        tot.notRc + ' emails were not rate confirmations.' +
        (tot.bolsAdded || tot.bolsUnmatched ? ' Added ' + tot.bolsAdded + ' BOLs into the loads\' Documents' + (tot.bolsDuplicate ? ' (' + tot.bolsDuplicate + ' duplicate BOLs skipped)' : '') + (tot.bolsUnmatched ? '; ' + tot.bolsUnmatched + ' BOL emails could not be matched to an imported load' + (bolsUnmatchedSubjects.length ? ': ' + bolsUnmatchedSubjects.join(' · ') : '') : '') + '. ' : '') +
        (tot.skipped ? ' ' + tot.skipped + ' could not be read fully' + (skippedSubjects.length ? ': ' + skippedSubjects.join(' · ') : '') + '.' : '');
      rcImportDoneMsg = status ? status.textContent : '';
      toast('Import finished: ' + tot.imported + ' rate confirmations, ' + tot.loadsCreated + ' loads created, ' + tot.heldOut + ' held out.', 'ok');
      setTimeout(() => renderAdminView('ratecons'), 2500);
    } catch (err) { showError(err); if (status) status.textContent = 'Import stopped — you can run it again, already-imported ones are skipped.'; }
    rcImportAll.disabled = false;
  });

  // Outlook attachment preview cards (owner, 2026-12-04): broker
  // emails bury the real rate confirmation under ~15 inline signature
  // images, so attachments render as preview cards — real files first,
  // signature images behind a toggle. Clicking a card previews it;
  // a card's Upload button (or the preview's "Upload this file")
  // selects the attachment exactly like the old button did AND
  // submits the RC form in the same click, so the file uploads at
  // once — no second hunt for the form's Upload button.
  let rcBlobUrls = [];
  const rcTrackUrl = (u) => { rcBlobUrls.push(u); return u; };
  const rcRevokeUrls = () => { rcBlobUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch { /* already gone */ } }); rcBlobUrls = []; };
  const rcFmtSize = (n) => (n == null ? '' : (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'));
  const rcAttIsInline = (a) => {
    if (a.isInline === true) return true;
    if (a.isInline === false) return false;
    // Fallback for Graph responses without isInline: PDFs and larger
    // files are real attachments; small signature-style images are not.
    const ct = String(a.contentType || '').toLowerCase();
    const nm = String(a.name || '').toLowerCase();
    if (ct === 'application/pdf' || /\.pdf$/i.test(nm)) return false;
    if ((a.size || 0) > 30720) return false;
    return ct.indexOf('image/') === 0 && /^(image|logo|pin|telephone|globe|mobile-phone)/.test(nm);
  };
  const rcFetchBlobUrl = async (messageId, att) => {
    // An <img> cannot send the portal's Bearer token, so preview bytes
    // are fetched authenticated (same pattern as downloadFile) and
    // shown through a blob URL.
    const res = await fetch('/api/admin/outlook/messages/' + encodeURIComponent(messageId) + '/attachments/' + encodeURIComponent(att.id) + '/content', { headers: { 'Authorization': 'Bearer ' + state.token } });
    if (res.status === 401) { signOutLocal(); throw new Error('Session expired — please sign in again.'); }
    if (!res.ok) throw new Error('Preview failed (' + res.status + ')');
    const blob = await res.blob();
    const typed = (blob.type && blob.type !== 'application/octet-stream') ? blob : new Blob([await blob.arrayBuffer()], { type: att.contentType || blob.type || 'application/octet-stream' });
    return rcTrackUrl(URL.createObjectURL(typed));
  };
  const rcSelectOutlook = (messageId, att, subject) => {
    // Exactly what the old attachment button did: mark the pick, free
    // the file input, show the chosen line with its Clear button, and
    // refresh the auto filename preview.
    state.rcOutlook = { messageId, attachmentId: att.id, name: att.name, subject };
    const fileInput = document.getElementById('rcFile');
    if (fileInput) fileInput.required = false;
    // An attachment is selected: the manual load-number/route/date
    // boxes apply to Outlook uploads too — always show them
    // (owner, 2026-12-04).
    const rf = document.getElementById('rcRouteFields');
    if (rf) rf.style.display = '';
    const chosen = document.getElementById('outlookChosen');
    if (chosen) {
      chosen.innerHTML = 'Selected from Outlook: <strong>' + esc(att.name) + '</strong> — ' + esc(subject) + ' <button class="btn btn-ghost btn-sm" id="outlookClear" type="button">Clear</button>';
      const clearBtn = document.getElementById('outlookClear');
      if (clearBtn) clearBtn.addEventListener('click', () => {
        state.rcOutlook = null;
        if (fileInput) fileInput.required = true;
        chosen.textContent = '';
        // Hide the manual boxes again only when nothing is chosen
        // at all — a picked local file keeps them visible.
        const rf2 = document.getElementById('rcRouteFields');
        if (rf2 && !(fileInput && fileInput.files && fileInput.files[0])) rf2.style.display = 'none';
      });
    }
    const pv = document.getElementById('rcPreview');
    if (pv) {
      const sel = document.getElementById('rcLoad');
      const l = loadList.find(x => String(x.id) === (sel && sel.value));
      pv.textContent = previewName(l, (String(att.name || '').split('.').pop() || 'pdf'));
    }
  };
  function closeRcPreview() { const ov = document.getElementById('rcAttPreview'); if (ov) ov.remove(); }
  const rcUploadOutlook = (messageId, att, subject) => {
    rcSelectOutlook(messageId, att, subject);
    closeRcPreview();
    // One click = the upload: submit the RC form exactly as its own
    // Upload button does, so the existing submit handler (Outlook
    // branch included) does the work — no second upload path.
    const form = document.getElementById('rcForm');
    if (form) {
      if (form.requestSubmit) form.requestSubmit();
      else form.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  };
  const rcOpenPreview = async (messageId, att, subject) => {
    closeRcPreview();
    const ct = String(att.contentType || '').toLowerCase();
    const isImg = ct.indexOf('image/') === 0;
    const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(att.name || '');
    const ov = document.createElement('div');
    ov.id = 'rcAttPreview';
    ov.className = 'docs-modal-backdrop';
    ov.innerHTML = '<div class="docs-modal" style="max-width:860px;width:94vw"><div class="docs-modal-head"><strong>' + esc(att.name) + '</strong>' +
      '<button class="btn btn-ghost btn-sm" id="rcAttClose" type="button">✕</button></div>' +
      '<div id="rcAttBody" style="min-height:200px"><p class="muted small">Loading preview…</p></div>' +
      '<div class="form-actions"><button class="btn btn-blue" id="rcAttUpload" type="button">Upload this file</button>' +
      '<button class="btn btn-ghost" id="rcAttClose2" type="button">Close</button></div></div>';
    document.body.appendChild(ov);
    document.getElementById('rcAttClose').addEventListener('click', closeRcPreview);
    document.getElementById('rcAttClose2').addEventListener('click', closeRcPreview);
    ov.addEventListener('click', (e) => { if (e.target === ov) closeRcPreview(); });
    document.getElementById('rcAttUpload').addEventListener('click', () => rcUploadOutlook(messageId, att, subject));
    const body = document.getElementById('rcAttBody');
    if (!isImg && !isPdf) {
      body.innerHTML = '<p class="small">' + esc(att.name) + (att.size ? ' · ' + rcFmtSize(att.size) : '') + '</p><p class="small muted">Preview isn\'t available for this file type — use Upload this file to send it as the rate confirmation.</p>';
      return;
    }
    try {
      const url = await rcFetchBlobUrl(messageId, att);
      if (!document.getElementById('rcAttBody')) return; // closed while loading
      body.innerHTML = isPdf
        ? '<iframe title="Attachment preview" style="width:100%;height:65vh;border:0;background:#fff" src="' + url + '"></iframe>'
        : '<img alt="" style="max-width:100%;max-height:65vh;display:block;margin:0 auto" src="' + url + '">';
    } catch (err) {
      if (body) body.innerHTML = '<p class="empty">Could not load the preview.</p>';
      showError(err);
    }
  };
  const rcAttCard = (messageId, att, subject) => {
    const ct = String(att.contentType || '').toLowerCase();
    const isImg = ct.indexOf('image/') === 0;
    const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(att.name || '');
    const card = document.createElement('div');
    card.style.cssText = 'width:150px;border:1px solid rgba(255,255,255,.18);border-radius:10px;padding:8px;cursor:pointer;background:rgba(255,255,255,.03)';
    const visual = document.createElement('div');
    visual.style.cssText = 'height:96px;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:6px;background:rgba(255,255,255,.05);margin-bottom:6px';
    if (isImg) {
      visual.innerHTML = '<span class="muted small">…</span>';
      rcFetchBlobUrl(messageId, att).then((url) => { visual.innerHTML = '<img alt="" style="max-width:100%;max-height:96px" src="' + url + '">'; }).catch(() => { visual.innerHTML = '<span class="muted small">No preview</span>'; });
    } else if (isPdf) {
      visual.innerHTML = '<span style="font-weight:700;font-size:20px;color:#e2574c;border:2px solid #e2574c;border-radius:6px;padding:6px 12px">PDF</span>';
    } else {
      visual.innerHTML = '<span style="font-weight:700;font-size:15px;opacity:.75">FILE</span>';
    }
    const label = document.createElement('div');
    label.className = 'small';
    label.style.cssText = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    label.title = att.name || '';
    label.textContent = att.name || 'attachment';
    const sub = document.createElement('div');
    sub.className = 'small muted';
    sub.textContent = rcFmtSize(att.size) || ' ';
    const up = document.createElement('button');
    up.type = 'button';
    up.className = 'btn btn-blue btn-sm';
    up.style.cssText = 'width:100%;margin-top:6px';
    up.textContent = 'Upload';
    up.addEventListener('click', (ev) => { ev.stopPropagation(); rcUploadOutlook(messageId, att, subject); });
    card.appendChild(visual);
    card.appendChild(label);
    card.appendChild(sub);
    card.appendChild(up);
    card.addEventListener('click', () => rcOpenPreview(messageId, att, subject));
    return card;
  };

  async function loadOutlookMessages(search) {
    const picker = document.getElementById('outlookPicker');
    if (!picker) return;
    picker.style.display = 'block';
    picker.innerHTML = '<p class="muted small">Loading emails…</p>';
    try {
      const msgs = await api('/api/admin/outlook/messages' + (search ? '?search=' + encodeURIComponent(search) : ''));
      const list = Array.isArray(msgs) ? msgs : [];
      picker.innerHTML = '<div class="field"><label>Search emails</label><input id="outlookSearch" placeholder="Broker name, load number…" value="' + esc(search || '') + '"></div>' +
        (list.length ? list.map(m =>
          '<div class="card outlook-msg" data-outlook-msg="' + esc(m.id) + '" style="cursor:pointer">' +
          '<strong>' + esc(m.subject) + '</strong><p class="small muted">' + esc(m.from) + ' · ' + fmtDate(m.receivedAt) + (m.hasAttachments ? ' · has attachments' : '') + '</p>' +
          '<div class="outlook-atts"></div></div>').join('')
        : '<p class="empty">No emails with attachments found.</p>');
      document.getElementById('outlookSearch').addEventListener('change', (e) => loadOutlookMessages(e.target.value.trim()));
      picker.querySelectorAll('.outlook-msg').forEach(el => el.addEventListener('click', async () => {
        const box = el.querySelector('.outlook-atts');
        if (!box || box.dataset.loaded) return;
        box.dataset.loaded = '1';
        box.innerHTML = '<p class="muted small">Loading attachments…</p>';
        try {
          const atts = await api('/api/admin/outlook/messages/' + encodeURIComponent(el.dataset.outlookMsg) + '/attachments');
          const arr = Array.isArray(atts) ? atts : [];
          rcRevokeUrls();
          box.innerHTML = '';
          if (!arr.length) { box.innerHTML = '<p class="small muted">No attachments on this email.</p>'; return; }
          const subject = el.querySelector('strong').textContent;
          const msgId = el.dataset.outlookMsg;
          const real = arr.filter((a) => !rcAttIsInline(a));
          const inline = arr.filter((a) => rcAttIsInline(a));
          const grid = document.createElement('div');
          grid.style.cssText = 'display:flex;flex-wrap:wrap;gap:10px;margin-top:8px';
          real.forEach((a) => grid.appendChild(rcAttCard(msgId, a, subject)));
          box.appendChild(grid);
          if (!real.length) {
            const p = document.createElement('p');
            p.className = 'small muted';
            p.textContent = 'No files on this email — only signature images.';
            box.appendChild(p);
          }
          if (inline.length) {
            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'btn btn-ghost btn-sm';
            toggle.style.cssText = 'margin-top:8px';
            toggle.textContent = 'Signature images (' + inline.length + ')';
            const igrid = document.createElement('div');
            igrid.style.cssText = 'display:none;flex-wrap:wrap;gap:10px;margin-top:8px';
            let built = false;
            toggle.addEventListener('click', (ev) => {
              ev.stopPropagation();
              if (!built) { built = true; inline.forEach((a) => igrid.appendChild(rcAttCard(msgId, a, subject))); }
              igrid.style.display = igrid.style.display === 'none' ? 'flex' : 'none';
            });
            box.appendChild(toggle);
            box.appendChild(igrid);
          }
        } catch (err) { box.innerHTML = '<p class="empty">Could not load attachments.</p>'; showError(err); }
      }));
    } catch (err) { picker.innerHTML = '<p class="empty">Could not load emails.</p>'; showError(err); }
  }
  main.querySelectorAll('[data-rc-view]').forEach(b => b.addEventListener('click', () => {
    const r = list.find(x => String(x.id) === b.dataset.rcView);
    if (r && r.url) downloadFile(r.url, r.filename, true, r.mimeType);
  }));
  main.querySelectorAll('[data-rc-dl]').forEach(b => b.addEventListener('click', () => {
    const r = list.find(x => String(x.id) === b.dataset.rcDl);
    if (r && r.url) downloadFile(r.url, r.filename, false, r.mimeType);
  }));
  // Edit (owner, 2026-12-12): edits the rate_confirmations ROW
  // itself — broker, load number, route city/state/ZIP, dates and
  // rate — through the extended PATCH route. The linked load is a
  // separate surface and is NOT changed here.
  let rcEditId = null;
  const rcEditWrap = document.getElementById('rcEditWrap');
  const rcCityOf = (a) => {
    const p = (a || '').split(',').map(s => s.trim()).filter(Boolean);
    if (p.length >= 2) return p[p.length - 2];
    return (p[0] || '').replace(/\s+[A-Za-z]{2}\s+\d{5}.*$/, '').trim();
  };
  const rcZipOf = (a) => { const m = (a || '').match(/\b(\d{5})(?:-\d{4})?\s*$/); return m ? m[1] : ''; };
  main.querySelectorAll('[data-rc-edit]').forEach(b => b.addEventListener('click', () => {
    const r = list.find(x => String(x.id) === b.dataset.rcEdit);
    if (!r || !rcEditWrap) return;
    rcEditId = r.id;
    const linked = loadList.find(l => String(l.id) === String(r.loadId)) || loadList.find(l => l.reference === r.reference);
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v == null ? '' : v; };
    set('rcEBroker', r.broker || '');
    set('rcEReference', r.reference || '');
    set('rcEAmount', r.rateCents != null ? (r.rateCents / 100) : '');
    set('rcEPickupCity', r.pickupCity || (linked ? rcCityOf(linked.pickupLocation) : ''));
    set('rcEPickupState', r.pickupState || '');
    set('rcEPickupZip', r.pickupZip || (linked ? rcZipOf(linked.pickupLocation) : ''));
    set('rcEDeliveryCity', r.deliveryCity || (linked ? rcCityOf(linked.deliveryLocation) : ''));
    set('rcEDeliveryState', r.deliveryState || '');
    set('rcEDeliveryZip', r.deliveryZip || (linked ? rcZipOf(linked.deliveryLocation) : ''));
    set('rcEPickupDate', (r.pickupDate || '').slice(0, 10));
    set('rcEDeliveryDate', (r.deliveryDate || '').slice(0, 10));
    const res = document.getElementById('rcEResult');
    if (res) res.textContent = '';
    rcEditWrap.style.display = '';
    rcEditWrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }));
  const rcECancel = document.getElementById('rcECancel');
  if (rcECancel) rcECancel.addEventListener('click', () => { rcEditId = null; if (rcEditWrap) rcEditWrap.style.display = 'none'; });
  const rcEditForm = document.getElementById('rcEditForm');
  if (rcEditForm) rcEditForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (rcEditId == null) return;
    const val = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
    const reference = val('rcEReference');
    if (!reference) { toast('Load number is required.', 'err'); return; }
    const body = {
      broker: val('rcEBroker'),
      reference,
      pickupCity: val('rcEPickupCity'),
      pickupState: val('rcEPickupState'),
      pickupZip: val('rcEPickupZip'),
      deliveryCity: val('rcEDeliveryCity'),
      deliveryState: val('rcEDeliveryState'),
      deliveryZip: val('rcEDeliveryZip'),
      pickupDate: val('rcEPickupDate') || null,
      deliveryDate: val('rcEDeliveryDate') || null,
    };
    const amt = val('rcEAmount');
    if (amt !== '') {
      const dollars = Number(amt);
      if (!Number.isFinite(dollars) || dollars < 0) { toast('Amount must be a number of dollars.', 'err'); return; }
      body.rateCents = Math.round(dollars * 100);
    }
    try {
      await api('/api/admin/rate-confirmations/' + rcEditId, { method: 'PATCH', body: JSON.stringify(body) });
      toast('Rate confirmation updated.', 'ok');
      renderAdminView('ratecons');
    } catch (err) { showError(err); }
  });
  main.querySelectorAll('[data-rc-del]').forEach(b => b.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Delete rate confirmation', message: 'Delete this rate confirmation? Its load will be cancelled and deleted too, and neither one will come back. This can\'t be undone.', confirmLabel: 'Delete', danger: true }))) return;
    try { await api('/api/admin/rate-confirmations/' + b.dataset.rcDel, { method: 'DELETE' }); toast('Rate confirmation deleted.', 'ok'); renderAdminView('ratecons'); }
    catch (err) { showError(err); }
  }));
  // Click an amount to correct it inline (owner, 2026-11-19). Saving
  // PATCHes just the rate; the header totals and the per-driver folder
  // booked sums read rateCents live, so the re-render shows them.
  const openRateEditor = (b) => {
    const r = list.find(x => String(x.id) === b.dataset.rcRate);
    if (!r) return;
    const cell = b.closest('.rc-rate');
    if (!cell || cell.dataset.editing) return;
    cell.dataset.editing = '1';
    const original = cell.innerHTML;
    const restore = () => {
      cell.innerHTML = original;
      delete cell.dataset.editing;
      const nb = cell.querySelector('[data-rc-rate]');
      if (nb) nb.addEventListener('click', () => openRateEditor(nb));
    };
    cell.innerHTML = '<input type="number" class="rc-rate-input" min="0" step="0.01" placeholder="0.00" value="' + (r.rateCents != null ? (Number(r.rateCents) / 100).toFixed(2) : '') + '">' +
      ' <button type="button" class="btn btn-sm" data-rc-rate-save>Save</button>' +
      ' <button type="button" class="btn btn-ghost btn-sm" data-rc-rate-cancel>Cancel</button>';
    const input = cell.querySelector('.rc-rate-input');
    if (input) { input.focus(); input.select(); }
    cell.querySelector('[data-rc-rate-cancel]').addEventListener('click', restore);
    if (input) input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') restore();
      if (ev.key === 'Enter') { ev.preventDefault(); cell.querySelector('[data-rc-rate-save]').click(); }
    });
    cell.querySelector('[data-rc-rate-save]').addEventListener('click', async () => {
      const dollars = input ? parseFloat(input.value) : NaN;
      if (!Number.isFinite(dollars) || dollars < 0) { toast('Enter a valid amount first.', 'error'); return; }
      try {
        await api('/api/admin/rate-confirmations/' + r.id, { method: 'PATCH', body: JSON.stringify({ rateCents: Math.round(dollars * 100) }) });
        toast('Amount saved.', 'ok');
        renderAdminView('ratecons');
      } catch (err) { showError(err); restore(); }
    });
  };
  main.querySelectorAll('[data-rc-rate]').forEach(b => b.addEventListener('click', () => openRateEditor(b)));
  // + Add RC: the upload + Outlook boxes live behind this button.
  const rcAddBtn = document.getElementById('rcAddBtn');
  const rcAddWrap = document.getElementById('rcAddWrap');
  if (rcAddBtn && rcAddWrap) rcAddBtn.addEventListener('click', () => {
    const open = rcAddWrap.style.display === 'none';
    rcAddWrap.style.display = open ? '' : 'none';
    rcAddBtn.textContent = open ? '× Close' : '+ Add RC';
    rcAddBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  // Search the list: reference, broker, route, dates, rate, filename.
  // Normalizes both sides so "dandl" finds "D & L" (the & reads as "and").
  const norm = s => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]/g, '');
  const rcSearch = document.getElementById('rcSearch');
  if (rcSearch) rcSearch.addEventListener('input', () => {
    const q = norm(rcSearch.value.trim());
    let visible = 0;
    main.querySelectorAll('[data-rc-row]').forEach(row => {
      const hit = !q || norm(row.textContent).includes(q);
      row.style.display = hit ? '' : 'none';
      if (hit) visible++;
    });
    const nm = document.getElementById('rcNoMatch');
    if (nm) nm.style.display = visible ? 'none' : 'block';
  });
}

/* ================= DRIVER ================= */
const DRIVER_VIEWS = [
  ['home', 'Home'],
  ['truck', 'My Truck'],
  ['trailer', 'My Trailer'],
  ['loads', 'My Loads'],
  ['dispatch', 'Chat'],
  ['settings', 'Settings'],
];

function renderDriverShell() {
  const app = document.getElementById('app');
  app.innerHTML = topbar() +
    '<nav class="driver-tabs" id="driverTabs"></nav>' +
    '<div class="page" id="driverMain"></div>';
  renderDriverTabs();
  renderDriverView(state.driverView);
}

function renderDriverTabs() {
  const nav = document.getElementById('driverTabs');
  if (!nav) return;
  nav.innerHTML = DRIVER_VIEWS.map(([key, label]) =>
    '<button data-view="' + key + '" class="' + (state.driverView === key ? 'active' : '') + '">' + esc(label) + '</button>').join('');
  nav.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
    state.driverView = b.dataset.view;
    renderDriverTabs();
    renderDriverView(state.driverView);
  }));
}

function goDriver(view) {
  state.driverView = view;
  renderDriverTabs();
  renderDriverView(view);
  window.scrollTo(0, 0);
}
window.goDriver = goDriver;

async function renderDriverView(view) {
  state.driverView = view;
  try { localStorage.setItem('lxl_driver_view', view); } catch (e) {}
  clearTimers();
  const main = document.getElementById('driverMain');
  if (!main) return;
  main.innerHTML = '<p class="muted">Loading…</p>';
  try {
    if (view === 'home') await viewDriverHome(main);
    else if (view === 'truck') await viewDriverTruck(main);
    else if (view === 'trailer') await viewDriverTrailer(main);
    else if (view === 'loads') await viewDriverLoads(main);
    else if (view === 'dispatch') await viewDriverDispatch(main);
    else if (view === 'settings') await viewDriverSettings(main);
  } catch (e) { main.innerHTML = '<p class="empty">Could not load this view.</p>'; showError(e); }
}

/* OTR Factoring (owner, 2026-11-23): its OWN sidebar section, directly
   under Rate Cons.
   CURRENT STATE (owner, 2026-12-01 — this supersedes the window
   history below): the gold Create Invoice WINDOW button and its
   overlay are REMOVED at the owner's direction. Create Invoice is
   the direct API form on this page ("Create Invoice — direct to
   OTR"): pick a load, fields prefill, payment method is chosen,
   the rate confirmation + delivery BOL attach AUTOMATICALLY after
   the invoice is created — each file listed with a View button and
   a tick box, plus an Add-a-file option. Broker Check and the
   synced invoice list remain. The history that follows explains
   how the page got here:
   1) One gold "Create Invoice" button opens OTR's app
      (app.otrsolutions.com) embedded in an overlay right on this
      page — the admin signs in once with the OTR login and creates
      invoices there (Invoices → Add Invoice) without leaving the
      portal. The OLD OTR portal refuses to
      render inside any frame (X-Frame-Options: SAMEORIGIN, verified
      live 2026-11-23), but OTR's new app carries no frame lock and
      was live-verified to render, sign in and work inside a
      cross-origin iframe. A pop-up fallback button sits in the
      overlay's title bar. While the overlay is open, liveViewBusy
      holds the 10-second refresh so a re-render can never reload
      the frame and wipe an in-progress invoice. The frame is
      LAZY-LOADED (src assigned on first open, while the overlay is
      visible at full size): the app measures the frame when it
      boots and locks into a ~24px-wide column if it boots inside
      the still-hidden overlay.
      SUPERSEDED in part (owner, 2026-11-30): the embedded OTR app
      in 1) is gone. Create Invoice keeps the SAME small on-page
      window, but the window now shows OTR's web portal
      (portal.otrsolutions.com) — the owner wants the portal web,
      not the app, and not a new browser tab. The portal sends
      X-Frame-Options: SAMEORIGIN (re-verified live 2026-11-30),
      so the frame loads the portal through this server's
      /otr-proxy (see server: "OTR portal window proxy"), which
      strips the framing lock; OTR's own login still applies.
   2) Under it, the list of factored invoices synced from OTR —
      every load whose factoring status has moved past not_submitted,
      with OTR's status pill, OTR's reference and the date it went
      in. The statuses live on the server, mirrored from OTR by the
      standing sync through POST /api/factoring-sync.
   The page keeps the money background + liquid glass it had as a
   Rate Cons card. */
async function viewFactoring(main) {
  document.body.classList.add('rc-bg'); // full-page money background + glass (removed on view switch)
  ensureRcBgLayer();
  const factoring = await api('/api/admin/factoring').catch(() => []);
  const otrApiStatus = await api('/api/admin/otr-api/status').catch(() => null);
  const FX_META = {
    queued: { label: 'Queued', pill: 'gold' },
    submitted: { label: 'Pending at OTR', pill: 'gold' },
    purchased: { label: 'Approved', pill: 'blue' },
    paid: { label: 'Paid', pill: 'green' },
  };
  const fxList = (Array.isArray(factoring) ? factoring : []).filter((f) => FX_META[f.factoringStatus]);
  const fxPlace = (city, st) => city ? city + (st ? ', ' + st : '') : (st || '—');
  const fxRows = fxList.map(f => {
    const meta = FX_META[f.factoringStatus];
    return '<div class="fx-row">' +
      '<span class="rc-ref">' + esc(f.reference) + '</span>' +
      '<span class="rc-broker">' + esc(f.broker || '—') + '</span>' +
      '<span class="rc-route">' + esc(fxPlace(f.pickupCity, f.pickupState)) + ' → ' + esc(fxPlace(f.deliveryCity, f.deliveryState)) + '</span>' +
      '<span class="fx-driver">' + esc(f.driverName || 'Unassigned') + '</span>' +
      '<span class="rc-rate">' + (f.rateCents != null ? fmtMoney(f.rateCents) : '—') + '</span>' +
      '<span class="pill' + (meta.pill ? ' ' + meta.pill : '') + '">' + meta.label + '</span>' +
      (f.otrReference ? '<span class="fx-when">OTR ref: ' + esc(f.otrReference) + '</span>' : '') +
      (f.submittedAt ? '<span class="fx-when">' + fmtDateOnly(f.submittedAt) + '</span>' : '') +
      (f.factoringStatus !== 'paid' ? '<button type="button" class="btn btn-danger btn-sm" data-fx-del="' + f.loadId + '" data-fx-del-ref="' + esc(f.reference) + '">Delete invoice</button>' : '') +
      '</div>';
  }).join('');
  // Paperwork packets were REMOVED at the owner's direction on
  // 2026-12-01: no download-then-upload anymore — the Create Invoice
  // form attaches the rate con + delivery BOL directly from the
  // portal. (The server's /packet endpoint stays, unused.)
  // OTR API card + Broker Check (owner, 2026-11-30): the API status
  // sits on top; Broker Check is its own option under Create Invoice.
  // Create Invoice itself stays the embedded OTR web app, unchanged.
  const fxApiCard = '<div class="card fx-card"><h2>OTR API</h2>' +
    (!otrApiStatus || !otrApiStatus.configured
      ? '<p class="small muted">The OTR API is not configured on the server yet.</p>'
      : otrApiStatus.connected
        ? '<p><span class="pill green">Connected</span> ' + (otrApiStatus.stage ? '<span class="pill gold">Stage — test system</span>' : '<span class="pill blue">Production</span>') + '</p>' +
          '<p class="small muted">Signed in to OTR’s API directly — the sign-in refreshes itself.' + (otrApiStatus.stage ? ' The stage sandbox is a test system with no live loads in it, so broker checks can come back with no decision until OTR issues production access.' : '') + '</p>'
        : '<p><span class="pill red">Not connecting</span></p>' +
          '<p class="small muted">' + esc(otrApiStatus.error || 'OTR API unreachable') + '</p>') +
    '</div>';
  const fxBrokerCard = '<div class="card fx-card"><h2>Broker Check</h2>' +
    '<p class="small muted">Check a broker BEFORE you book — will OTR factor them? Start typing a broker name (your brokers pop up as you type) or type an MC number (or DOT, with “DOT” in front of the number).</p>' +
    (otrApiStatus && otrApiStatus.stage ? '<p class="small" style="color:#F2B705">⚠ Right now this runs on OTR’s test system — its broker answers are test data, not real decisions. Real answers start with production access.</p>' : '') +
    '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start">' +
    '<div style="position:relative;flex:1;min-width:220px">' +
    '<input type="text" id="fxBrokerInput" autocomplete="off" placeholder="Broker name, MC or DOT number" style="width:100%">' +
    '<div id="fxBrokerSuggest" hidden style="position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:40;background:#0d1526;border:1px solid rgba(120,150,255,.35);border-radius:10px;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,.5)"></div>' +
    '</div>' +
    '<button type="button" class="btn" id="fxBrokerBtn">Check broker</button>' +
    '</div>' +
    '<div id="fxBrokerResult" class="mt"></div>' +
    '</div>';
  // Create Invoice — direct to OTR via the API (owner, 2026-12-01):
  // the portal window can never sign in (OTR refuses logins that
  // arrive from this server), so the invoice is created through
  // OTR's Carrier API right here: pick a load, the form prefills
  // from the load + its rate con, the admin adds the broker's MC,
  // and the paperwork attaches from the load's own files after.
  const fxInvLoads = (Array.isArray(factoring) ? factoring : []).filter((f) => f.factoringStatus === 'not_submitted' || f.factoringStatus === 'queued');
  const fxInvField = (id, label, type, val) =>
    '<div style="flex:1;min-width:140px"><label class="small muted" for="' + id + '">' + label + '</label>' +
    '<input type="' + type + '" id="' + id + '" value="' + esc(val || '') + '" style="width:100%"></div>';
  const fxInvCard = '<div class="card fx-card"><h2>Create Invoice — direct to OTR</h2>' +
    '<p class="small muted">This is the working way to create an invoice — it talks to OTR’s own system directly, no sign-in window (OTR refuses window sign-ins that come from a server). Pick a load, add the broker’s MC number, and the invoice is created and submitted at OTR on the spot. The rate con and delivery BOL attach from the load’s own files right after.</p>' +
    (fxInvLoads.length
      ? '<div style="max-width:560px"><label class="small muted" for="fxInvLoad">Load</label>' +
        '<select id="fxInvLoad" style="width:100%"><option value="">Pick a load…</option>' +
        fxInvLoads.map(f => '<option value="' + f.loadId + '">' + esc(f.reference) + ' — ' + esc(f.broker || 'Unknown broker') + (f.rateCents != null ? ' · ' + fmtMoney(f.rateCents) : '') + ' · ' + esc(fxPlace(f.pickupCity, f.pickupState)) + ' → ' + esc(fxPlace(f.deliveryCity, f.deliveryState)) + '</option>').join('') +
        '</select></div>' +
        '<div id="fxInvForm" hidden>' +
        '<p class="mt" style="display:flex;justify-content:space-between;align-items:center;gap:12px"><strong id="fxInvBrokerName"></strong><button type="button" class="btn btn-ghost btn-sm" id="fxInvClose">Close</button></p>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">' +
        fxInvField('fxInvMc', 'Broker MC number *', 'text', '') +
        '<button type="button" class="btn" id="fxInvMcCheck">Check broker</button>' +
        '</div>' +
        '<div id="fxInvMcResult"></div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
        fxInvField('fxInvNo', 'Invoice number *', 'text', '') +
        fxInvField('fxInvPo', 'PO number *', 'text', '') +
        fxInvField('fxInvAmount', 'Amount (USD) *', 'text', '') +
        '<div style="flex:1;min-width:140px"><label class="small muted" for="fxInvPay">Payment method</label>' +
        '<select id="fxInvPay" style="width:100%"><option value="ACH">ACH</option><option value="Wire">Wire</option><option value="BOLT">BOLT — instant</option><option value="Check">Check</option></select></div>' +
        '</div>' +
        '<p class="small muted">Payment method is saved on the load as your choice — OTR itself pays per your OTR account funding setup (its invoice system takes no payment method per invoice).</p>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
        fxInvField('fxInvDate', 'Invoice date *', 'date', '') +
        fxInvField('fxInvShip', 'Ship / pickup date', 'date', '') +
        fxInvField('fxInvDeliv', 'Delivery date', 'date', '') +
        '</div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
        fxInvField('fxInvFromCity', 'Pickup city *', 'text', '') +
        fxInvField('fxInvFromState', 'Pickup state *', 'text', '') +
        fxInvField('fxInvFromZip', 'Pickup ZIP *', 'text', '') +
        '</div>' +
        '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
        fxInvField('fxInvToCity', 'Delivery city *', 'text', '') +
        fxInvField('fxInvToState', 'Delivery state *', 'text', '') +
        fxInvField('fxInvToZip', 'Delivery ZIP *', 'text', '') +
        '</div>' +
        '<div class="mt"><strong>Paperwork — attached automatically</strong></div>' +
        '<div id="fxInvDocs"><p class="small muted">Pick a load first.</p></div>' +
        '<div style="display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap">' +
        '<button type="button" class="btn btn-sm" id="fxInvAddBtn">Add a file</button>' +
        '<span class="small muted">View each file to check it. Wrong one? Uncheck it. Missing? Add it — it is filed as a delivery BOL on this load and attached automatically.</span></div>' +
        '<input type="file" id="fxInvAddFile" accept="application/pdf,image/jpeg,image/png" hidden>' +
        '<div id="fxInvAddResult"></div>' +
        '<p class="mt"><button type="button" class="btn btn-gold" id="fxInvSubmit">Create &amp; submit invoice at OTR</button></p>' +
        '</div>' +
        '<div id="fxInvResult" class="mt"></div>'
      : '<p class="empty">Nothing waiting — every load is already in at OTR.</p>') +
    '</div>';
  main.innerHTML = '<div class="rc-page"><div class="rc-head"><h1>OTR Factoring</h1></div>' +
    '<p class="small muted">Synced with OTR Solutions — whatever OTR shows, shows here.</p>' +
    fxApiCard +
    fxInvCard +
    fxBrokerCard +
    '<div class="card fx-card"><h2>Factored invoices — synced from OTR</h2>' +
    (fxList.length ? '<div class="fx-rows">' + fxRows + '</div>' : '<p class="empty">No invoices yet — every invoice you submit at OTR lands here automatically with OTR’s live status.</p>') +
    '</div></div>';
  // The OTR portal window (gold button + overlay) was REMOVED at the
  // owner's direction on 2026-12-01: OTR never lets it sign in from
  // this server, and the direct API form above is the Create Invoice
  // path now. The server's /otr-proxy stays in place, unused.
  // Delete invoice (owner, 2026-12-02): resets the load to
  // not_submitted so it can be invoiced again. Portal-side only —
  // OTR's API has no invoice delete; the confirm says so plainly.
  main.querySelectorAll('[data-fx-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ref = btn.dataset.fxDelRef;
      if (!window.confirm('Delete the invoice for ' + ref + ' from the portal?\n\nThe load goes back to "not submitted" so you can create the invoice again.\n\nThis does NOT delete anything inside OTR — OTR has no delete for invoices. If OTR is actually holding this invoice, they have to void it.')) return;
      btn.disabled = true;
      try {
        await api('/api/admin/factoring/' + btn.dataset.fxDel + '/delete-invoice', { method: 'POST' });
        toast('Invoice deleted for ' + ref + ' — the load can be invoiced again.', 'ok');
        await viewFactoring(main);
      } catch (e) {
        btn.disabled = false;
        showError(e);
      }
    });
  });
  // Create Invoice (API) wiring: prefill on load pick, MC check,
  // create + submit, then the ticked paperwork attaches automatically.
  const fxInvLoadSel = main.querySelector('#fxInvLoad');
  if (fxInvLoadSel) {
    let fxInvPrefill = null;
    const fxInvSet = (id, v) => { const el = main.querySelector('#' + id); if (el) el.value = v == null ? '' : v; };
    // Paperwork rows (owner, 2026-12-01): every file that will be
    // attached is listed with a View button and a tick box — view it
    // to check the system picked the right file, untick a wrong one,
    // and "Add a file" files his own file as a delivery BOL on the
    // load so it joins the list. Ticked files attach automatically
    // right after the invoice is created.
    const fxInvDocRow = (checkVal, label, name, url) =>
      '<div style="display:flex;gap:10px;align-items:center;margin-top:6px;flex-wrap:wrap">' +
      '<label class="small" style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-fx-doc="' + checkVal + '" checked> ' + label + '</label>' +
      '<span class="small muted">' + esc(name) + '</span>' +
      (url ? '<button type="button" class="btn btn-ghost btn-sm" data-fx-view="' + esc(url) + '" data-fx-view-name="' + esc(name) + '">View</button>' : '') +
      '</div>';
    const fxInvDocsBox = main.querySelector('#fxInvDocs');
    if (fxInvDocsBox) fxInvDocsBox.addEventListener('click', (e) => {
      const b = e.target.closest('[data-fx-view]');
      if (b) window.viewFile(b.dataset.fxView, b.dataset.fxViewName || 'file');
    });
    const fxInvAddBtn = main.querySelector('#fxInvAddBtn');
    const fxInvAddFile = main.querySelector('#fxInvAddFile');
    if (fxInvAddBtn && fxInvAddFile) {
      fxInvAddBtn.addEventListener('click', () => fxInvAddFile.click());
      fxInvAddFile.addEventListener('change', async () => {
        const file = fxInvAddFile.files && fxInvAddFile.files[0];
        fxInvAddFile.value = '';
        if (!file || !fxInvLoadSel.value) return;
        const slot = main.querySelector('#fxInvAddResult');
        slot.innerHTML = '<p class="small muted">Adding ' + esc(file.name) + '…</p>';
        try {
          const fd = new FormData();
          fd.append('file', file);
          fd.append('kind', 'delivery_bol');
          fd.append('loadId', fxInvLoadSel.value);
          const d = await api('/api/admin/documents', { method: 'POST', body: fd });
          if (fxInvDocsBox.querySelector('p')) fxInvDocsBox.innerHTML = '';
          fxInvDocsBox.insertAdjacentHTML('beforeend', fxInvDocRow('bol-' + d.id, 'Delivery BOL', d.filename || file.name, d.url));
          slot.innerHTML = '<p class="small" style="color:#22c55e">Added — it will be attached automatically.</p>';
        } catch (e) {
          slot.innerHTML = '<p class="small" style="color:#f87171">' + esc(e.message || 'Could not add that file') + '</p>';
        }
      });
    }
    // Close button (owner, 2026-12-01): collapses the form back to
    // just the load picker — the pick resets, so picking the load
    // again reopens a fresh form.
    const fxInvCloseBtn = main.querySelector('#fxInvClose');
    if (fxInvCloseBtn) fxInvCloseBtn.addEventListener('click', () => {
      const f = main.querySelector('#fxInvForm');
      if (f) f.hidden = true;
      fxInvLoadSel.value = '';
      fxInvPrefill = null;
      main.querySelector('#fxInvResult').innerHTML = '';
      if (fxInvDocsBox) fxInvDocsBox.innerHTML = '<p class="small muted">Pick a load first.</p>';
    });
    fxInvLoadSel.addEventListener('change', async () => {
      const form = main.querySelector('#fxInvForm');
      const result = main.querySelector('#fxInvResult');
      result.innerHTML = '';
      main.querySelector('#fxInvMcResult').innerHTML = '';
      if (!fxInvLoadSel.value) { form.hidden = true; fxInvPrefill = null; return; }
      try {
        const p = await api('/api/admin/otr-api/load-prefill/' + fxInvLoadSel.value);
        fxInvPrefill = p;
        main.querySelector('#fxInvBrokerName').textContent = (p.broker || 'Broker') + ' · ' + p.reference;
        fxInvSet('fxInvNo', p.invoiceNo);
        fxInvSet('fxInvPo', p.poNumber);
        fxInvSet('fxInvAmount', p.amountDollars);
        fxInvSet('fxInvDate', p.invoiceDate);
        fxInvSet('fxInvShip', p.shipDate);
        fxInvSet('fxInvDeliv', p.deliveryDate);
        fxInvSet('fxInvFromCity', p.fromCity);
        fxInvSet('fxInvFromState', p.fromState);
        fxInvSet('fxInvFromZip', p.fromZip);
        fxInvSet('fxInvToCity', p.toCity);
        fxInvSet('fxInvToState', p.toState);
        fxInvSet('fxInvToZip', p.toZip);
        fxInvSet('fxInvPay', p.paymentMethod || 'ACH');
        fxInvSet('fxInvMc', '');
        let docsHtml = '';
        if (p.rateCon) docsHtml += fxInvDocRow('rc', 'Rate confirmation', p.rateCon.name, p.rateCon.url);
        (p.deliveryBols || []).forEach(b => { docsHtml += fxInvDocRow('bol-' + b.documentId, 'Delivery BOL', b.name, b.url); });
        fxInvDocsBox.innerHTML = docsHtml || '<p class="small" style="color:#F2B705">No paperwork on file for this load — add the delivery BOL with the button below.</p>';
        main.querySelector('#fxInvAddResult').innerHTML = '';
        form.hidden = false;
      } catch (e) {
        result.innerHTML = '<p class="small" style="color:#f87171">' + esc(e.message || 'Could not load that load') + '</p>';
      }
    });
    main.querySelector('#fxInvMcCheck').addEventListener('click', async () => {
      const box = main.querySelector('#fxInvMcResult');
      const mc = (main.querySelector('#fxInvMc').value || '').replace(/\D/g, '');
      if (mc.length < 4) { box.innerHTML = '<p class="small" style="color:#f87171">Enter the broker’s MC number first.</p>'; return; }
      box.innerHTML = '<p class="small muted">Checking with OTR…</p>';
      try {
        const r = await api('/api/admin/otr-api/broker-check?mc=' + encodeURIComponent(mc));
        const label = { approved: '✓ Approved — OTR will factor this broker.', not_approved: '✕ Not Approved — do not send this invoice.', call_office: '☎ Call Office — OTR wants a call first.', no_decision: 'OTR returned no decision for this broker.', test_only: '⚠ No real answer yet — do not judge this broker by the test system.', unknown: 'OTR answered without a clear decision.' }[r.decision] || 'OTR answered.';
        const color = r.decision === 'approved' ? '#22c55e' : r.decision === 'not_approved' ? '#f87171' : r.decision === 'call_office' ? '#F2B705' : r.decision === 'test_only' ? '#F2B705' : '';
        box.innerHTML = '<p class="small" style="font-weight:700' + (color ? ';color:' + color : '') + '">' + esc(label) + (r.stage && r.decision !== 'test_only' ? ' <span class="muted" style="font-weight:400">(stage test system)</span>' : '') + '</p>' + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      } catch (e) {
        box.innerHTML = '<p class="small" style="color:#f87171">' + esc(e.message || 'Broker check failed') + '</p>';
      }
    });
    main.querySelector('#fxInvSubmit').addEventListener('click', async () => {
      const btn = main.querySelector('#fxInvSubmit');
      const result = main.querySelector('#fxInvResult');
      const get = (id) => (main.querySelector('#' + id).value || '').trim();
      const body = {
        loadId: Number(fxInvLoadSel.value),
        brokerMc: get('fxInvMc'),
        invoiceNo: get('fxInvNo'),
        poNumber: get('fxInvPo'),
        amountDollars: get('fxInvAmount'),
        invoiceDate: get('fxInvDate'),
        shipDate: get('fxInvShip'),
        deliveryDate: get('fxInvDeliv'),
        fromCity: get('fxInvFromCity'),
        fromState: get('fxInvFromState'),
        fromZip: get('fxInvFromZip'),
        toCity: get('fxInvToCity'),
        toState: get('fxInvToState'),
        toZip: get('fxInvToZip'),
        paymentMethod: get('fxInvPay'),
      };
      btn.disabled = true;
      result.innerHTML = '<p class="small muted">Sending to OTR…</p>';
      try {
        const r = await api('/api/admin/otr-api/invoices', { method: 'POST', body: JSON.stringify(body) });
        let html = '<div style="border-radius:14px;padding:16px 18px;background:rgba(34,197,94,.13)">' +
          '<div style="font-size:20px;font-weight:800;color:#22c55e">✓ Invoice created at OTR</div>' +
          '<div class="small" style="margin-top:3px">' + esc(r.brokerName || '') + ' · Invoice ' + esc(r.invoiceNo) + ' · OTR invoice #' + esc(String(r.invoiceId)) + ' — now Pending at OTR' + (r.paymentMethod ? ' · pay by ' + esc(r.paymentMethod) + ' (saved on the load)' : '') + (r.stage ? ' (stage test system — no real money moves there)' : '') + '.</div></div>';
        // Automatic attach (owner, 2026-12-01): the ticked files —
        // the rate confirmation and the delivery BOLs, nothing else —
        // go to OTR on their own right after the invoice is created.
        // The BOLs travel as ONE combined PDF (owner's lost-files
        // bug, 2026-12-14): OTR keeps only one delivery-BOL file per
        // invoice, so sending them one by one lost every BOL after
        // the first — the server merges the ticked set into a single
        // PDF that carries every page.
        const attach = [];
        const bolIds = [];
        main.querySelectorAll('#fxInvDocs [data-fx-doc]').forEach(cb => {
          if (!cb.checked) return;
          if (cb.dataset.fxDoc === 'rc') attach.push({ kind: 'rc', label: 'Rate confirmation' });
          else if (cb.dataset.fxDoc.indexOf('bol-') === 0) bolIds.push(Number(cb.dataset.fxDoc.slice(4)));
        });
        if (bolIds.length) attach.push({ kind: 'documents', documentIds: bolIds, label: bolIds.length > 1 ? 'Delivery BOLs — ' + bolIds.length + ' files, combined into one PDF' : 'Delivery BOL' });
        if (attach.length) {
          html += '<div class="mt"><strong>Paperwork</strong>' +
            attach.map((a, i) => '<div class="small" style="margin-top:4px">' + a.label + ': <span data-fx-attach-result="' + i + '">attaching…</span></div>').join('') + '</div>';
        } else {
          html += '<p class="small mt" style="color:#F2B705">No paperwork was ticked — nothing attached. OTR will still ask for the rate con and the delivery BOL on this invoice.</p>';
        }
        html += '<p class="mt"><button type="button" class="btn btn-sm" id="fxInvAgain">Refresh this page</button></p>';
        result.innerHTML = html;
        for (let i = 0; i < attach.length; i++) {
          const a = attach[i];
          const slot = result.querySelector('[data-fx-attach-result="' + i + '"]');
          try {
            const ar = await api('/api/admin/otr-api/invoices/' + r.invoiceId + '/attach', { method: 'POST', body: JSON.stringify({ kind: a.kind, loadId: body.loadId, documentId: a.documentId, documentIds: a.documentIds }) });
            if (ar.ok) {
              slot.innerHTML = '<span style="color:#22c55e;font-weight:700">✓ Attached</span>' + (ar.files > 1 ? ' <span class="muted">— all ' + ar.files + ' files, OTR confirmed</span>' : '');
            } else {
              slot.innerHTML = '<span style="color:#f87171;font-weight:700">✕ OTR refused it</span> <span class="muted">' + esc(ar.message || '') + (ar.stage ? ' (stage test system)' : '') + '</span>';
            }
          } catch (e) {
            slot.innerHTML = '<span style="color:#f87171">' + esc(e.message || 'Attach failed') + '</span>';
          }
        }
        const again = result.querySelector('#fxInvAgain');
        if (again) again.addEventListener('click', () => viewFactoring(main));
      } catch (e) {
        result.innerHTML = '<p class="small" style="color:#f87171">' + esc(e.message || 'OTR refused the invoice') + '</p>';
        btn.disabled = false;
      }
    });
  }
  const fxBrokerBtn = main.querySelector('#fxBrokerBtn');
  if (fxBrokerBtn) fxBrokerBtn.addEventListener('click', async () => {
    const box = main.querySelector('#fxBrokerResult');
    const raw = (main.querySelector('#fxBrokerInput').value || '').trim();
    const isDot = /^dot\b/i.test(raw);
    const num = raw.replace(/\D/g, '');
    if (!raw) { box.innerHTML = '<p class="small" style="color:#f87171">Enter a broker name, MC or DOT number first.</p>'; return; }
    if (!num || num.length < 4) {
      box.innerHTML = '<p><span class="pill gold">OTR checks by number</span></p>' +
        '<p class="small muted">“' + esc(raw) + '” — OTR’s check needs the broker’s MC or DOT number. Type the number for this broker and tap Check broker again.</p>';
      return;
    }
    box.innerHTML = '<p class="small muted">Checking with OTR…</p>';
    fxBrokerBtn.disabled = true;
    try {
      const r = await api('/api/admin/otr-api/broker-check?' + (isDot ? 'dot=' : 'mc=') + encodeURIComponent(num));
      const stageNote = r.stage ? ' <span class="small muted">(stage test system)</span>' : '';
      const verdictBanner = (color, bg, big, sub) =>
        '<div style="border-radius:14px;padding:16px 18px;margin:6px 0 4px;background:' + bg + '">' +
        '<div style="font-size:25px;font-weight:800;letter-spacing:.02em;color:' + color + '">' + big + '</div>' +
        (sub ? '<div class="small" style="margin-top:3px">' + sub + '</div>' : '') + '</div>';
      if (r.decision === 'test_only') {
        box.innerHTML = verdictBanner('#F2B705', 'rgba(242,183,5,.13)', '⚠ No real answer yet', 'Broker Check is running on OTR’s test system. Its answers are test data — do NOT judge a load by them.') + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      } else if (r.decision === 'approved') {
        box.innerHTML = verdictBanner('#22c55e', 'rgba(34,197,94,.13)', '✓ Approved', 'OTR will factor this broker.' + (r.stage ? ' Shown from OTR\'s stage test system — the live answer lands with production access.' : '')) + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      } else if (r.decision === 'not_approved') {
        box.innerHTML = verdictBanner('#f87171', 'rgba(248,113,113,.13)', '✕ Not Approved', 'Do NOT book this broker expecting OTR to factor it.' + (r.stage ? ' Shown from OTR\'s stage test system.' : '')) + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      } else if (r.decision === 'call_office') {
        box.innerHTML = verdictBanner('#F2B705', 'rgba(242,183,5,.13)', '☎ Call Office', 'OTR wants a call before they factor this broker.' + (r.stage ? ' Shown from OTR\'s stage test system — the live answer lands with production access.' : '')) + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      } else if (r.decision === 'no_decision') {
        box.innerHTML = '<p><span class="pill">No decision from OTR</span>' + stageNote + '</p>' +
          '<p class="small muted">' + esc(r.message || '') + (r.stage ? ' The stage sandbox holds no broker decisions — this check goes fully live with production access.' : '') + '</p>';
      } else {
        box.innerHTML = '<p><span class="pill">OTR answered</span>' + stageNote + '</p>' + (r.message ? '<p class="small muted">' + esc(r.message) + '</p>' : '');
      }
    } catch (e) {
      box.innerHTML = '<p class="small" style="color:#f87171">' + esc(e.message || 'Broker check failed') + '</p>';
    }
    fxBrokerBtn.disabled = false;
  });
  // Broker type-ahead (owner, 2026-11-30): as the admin types a
  // name, offer LXL's own brokers (from the rate confirmations) in
  // a drop-down, like OTR's portal does. Numbers skip suggestions —
  // they go straight to the check.
  const fxBrokerInput = main.querySelector('#fxBrokerInput');
  const fxSuggest = main.querySelector('#fxBrokerSuggest');
  if (fxBrokerInput && fxSuggest) {
    let fxSuggestTimer = null;
    const hideSuggest = () => { fxSuggest.hidden = true; fxSuggest.innerHTML = ''; };
    fxBrokerInput.addEventListener('input', () => {
      const v = fxBrokerInput.value.trim();
      clearTimeout(fxSuggestTimer);
      if (v.length < 2 || /^\d+$/.test(v) || /^dot\b/i.test(v)) { hideSuggest(); return; }
      fxSuggestTimer = setTimeout(async () => {
        try {
          const r = await api('/api/admin/otr-api/brokers?q=' + encodeURIComponent(v));
          const list = (r && r.brokers) || [];
          if (!list.length || fxBrokerInput.value.trim() !== v) { hideSuggest(); return; }
          fxSuggest.innerHTML = list.map(b =>
            '<div class="fx-suggest-item" style="padding:10px 12px;cursor:pointer;font-size:14px" data-broker="' + esc(b) + '">' + esc(b) + '</div>'
          ).join('');
          fxSuggest.hidden = false;
          fxSuggest.querySelectorAll('.fx-suggest-item').forEach(el => {
            el.addEventListener('mouseenter', () => { el.style.background = 'rgba(84,132,255,.18)'; });
            el.addEventListener('mouseleave', () => { el.style.background = ''; });
            el.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              fxBrokerInput.value = el.dataset.broker;
              hideSuggest();
              fxBrokerInput.focus();
            });
          });
        } catch (e) { hideSuggest(); }
      }, 180);
    });
    fxBrokerInput.addEventListener('blur', () => setTimeout(hideSuggest, 150));
    fxBrokerInput.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); hideSuggest(); fxBrokerBtn.click(); } });
  }
}

function detailBox(label, value, goldBorder) {
  return '<div class="detail-box' + (goldBorder ? ' gold-border' : '') + '"><div class="k">' + esc(label) + '</div><div class="v">' + esc(value || '—') + '</div></div>';
}

/* ---------- Driver Home ---------- */
async function viewDriverHome(main) {
  const home = await api('/api/driver/home');
  const truck = home.truck || null;
  const trailer = home.trailer || null;
  const load = home.activeLoad || null;
  main.innerHTML = '<h1>Hello, ' + esc(state.user.name) + '</h1>' +
    '<div class="home-grid">' +
    '<button class="home-box" onclick="goDriver(\'truck\')">My Truck<span class="sub">' + esc(truck ? truck.unitNumber : 'Not assigned') + '</span></button>' +
    '<button class="home-box" onclick="goDriver(\'trailer\')">My Trailer<span class="sub">' + esc(trailer ? trailer.unitNumber : 'Not assigned') + '</span></button>' +
    '<button class="home-box gold" onclick="goDriver(\'loads\')">Upload Receipts<span class="sub">BOLs &amp; fuel receipts</span></button>' +
    '<button class="home-box" onclick="goDriver(\'dispatch\')">Contact Dispatch' + (home.unreadMessages ? '<span class="sub">' + home.unreadMessages + ' unread message' + (home.unreadMessages > 1 ? 's' : '') + '</span>' : '<span class="sub">Message dispatch</span>') + '</button>' +
    '</div>' +
    '<div class="card"><h2>Active load</h2>' +
    (load
      ? '<p><strong>' + esc(load.reference) + '</strong> · <span class="pill ' + (load.bolStatus === 'wrong' ? 'red' : 'blue') + '">BOL: ' + esc(load.bolStatus || 'pending') + '</span></p>' +
        '<p>' + routeLine(load) + '</p>' +
        '<p class="muted small">Pickup: ' + fmtDate(load.pickupAt) + '<br>Delivery: ' + fmtDate(load.deliveryAt) + '</p>' +
        '<button class="btn" onclick="goDriver(\'loads\')">Open load</button>'
      : '<p class="empty">No active load right now.</p>') +
    (home.pendingRequests ? '<p class="small mt">You have <strong>' + home.pendingRequests + '</strong> pending request' + (home.pendingRequests > 1 ? 's' : '') + '. See Settings → My Requests.</p>' : '') +
    '</div>';
}

/* ---------- My Truck ---------- */
async function viewDriverTruck(main) {
  const home = await api('/api/driver/home');
  const truck = home.truck || null;
  const options = await api('/api/driver/trucks/for-request').catch(() => []);
  const trucks = Array.isArray(options) ? options : [];
  main.innerHTML = '<h1>My Truck</h1>' +
    (truck
      ? '<div class="grid2">' +
        detailBox('Unit number', truck.unitNumber, true) +
        detailBox('Make / Model', [truck.make, truck.model].filter(Boolean).join(' ') || '—') +
        detailBox('Year', truck.year) +
        detailBox('Plate', truck.plate) +
        detailBox('VIN', truck.vin) +
        detailBox('Yard status', truck.yardStatus === 'road' ? 'On the Road' : 'In the Yard') +
        '</div>'
      : '<div class="card"><p class="empty">No truck assigned to you yet. Ask dispatch.</p></div>') +
    '<div class="card"><h2>Request approval to change unit number</h2>' +
    '<p class="muted small">A truck change needs admin approval. Pick a truck and tell dispatch why.</p>' +
    '<form id="truckReqForm"><div class="form-row">' +
    '<div class="field"><label>Truck *</label><select id="tr-truck" required>' +
    trucks.map(t => '<option value="' + t.id + '">' + esc(t.unitNumber) + ' — ' + esc([t.year, t.make, t.model].filter(Boolean).join(' ')) + (t.driverName ? ' (assigned to ' + esc(t.driverName) + ')' : ' (available)') + '</option>').join('') +
    '</select></div>' +
    '<div class="field"><label>Reason *</label><input id="tr-reason" required placeholder="e.g. Truck in the shop"></div>' +
    '</div><div class="form-actions"><button class="btn" type="submit">Send request</button></div></form></div>';

  const form = document.getElementById('truckReqForm');
  if (form) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/driver/trucks/request-change', { method: 'POST', body: JSON.stringify({
        truckId: parseInt(document.getElementById('tr-truck').value, 10),
        reason: document.getElementById('tr-reason').value.trim(),
      }) });
      toast('Truck change request sent to dispatch.', 'ok');
      renderDriverView('truck');
    } catch (err) { showError(err); }
  });
}

/* ---------- My Trailer ---------- */
async function viewDriverTrailer(main) {
  const trailers = await api('/api/driver/trailers/available');
  const list = Array.isArray(trailers) ? trailers : [];
  const mine = list.find(t => t.isMine || t.own || (t.driverId && state.user && t.driverId === state.user.id));
  main.innerHTML = '<h1>My Trailer</h1>' +
    (mine ? '<p>Your trailer: <strong>' + esc(mine.unitNumber) + '</strong> <button class="btn btn-danger btn-sm" id="releaseTrailer">Release trailer</button></p>'
          : '<p class="muted">You have no trailer assigned. Pick one below — it takes effect immediately.</p>') +
    '<div class="grid2">' + list.map(t => {
      const isMine = mine && t.id === mine.id;
      const takenBy = t.driverName || (t.driverId ? 'another driver' : null);
      return '<div class="card"><div class="flex-between"><h3 style="margin:0">' + esc(t.unitNumber) + '</h3>' +
        (isMine ? '<span class="pill gold">Your trailer</span>' : takenBy ? '<span class="pill red">Taken</span>' : '<span class="pill green">Available</span>') + '</div>' +
        '<p class="muted small">' + esc([t.year, t.kind].filter(Boolean).join(' ') || '—') + (t.plate ? ' · Plate ' + esc(t.plate) : '') + '</p>' +
        (takenBy && !isMine ? '<p class="small">Assigned to: <strong>' + esc(takenBy) + '</strong></p>' : '') +
        (!isMine && !takenBy ? '<button class="btn" data-take-trailer="' + t.id + '">Take this trailer</button>' : '') +
        '</div>';
    }).join('') + '</div>' +
    (list.length ? '' : '<p class="empty">No trailers in the fleet yet.</p>');

  main.querySelectorAll('[data-take-trailer]').forEach(b => b.addEventListener('click', async () => {
    try {
      await api('/api/driver/trailers/change', { method: 'POST', body: JSON.stringify({ trailerId: parseInt(b.dataset.takeTrailer, 10) }) });
      toast('Trailer changed — effective immediately.', 'ok');
      renderDriverView('trailer');
    } catch (err) { showError(err); }
  }));
  const rel = document.getElementById('releaseTrailer');
  if (rel) rel.addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Release trailer', message: 'Release your current trailer?', confirmLabel: 'Release' }))) return;
    try {
      await api('/api/driver/trailers/release', { method: 'POST', body: JSON.stringify({}) });
      toast('Trailer released.', 'ok');
      renderDriverView('trailer');
    } catch (err) { showError(err); }
  });
}

/* ---------- My Loads ---------- */
async function viewDriverLoads(main) {
  const [active, history] = await Promise.all([
    api('/api/driver/loads/active'),
    api('/api/driver/loads/history'),
  ]);
  const past = Array.isArray(history) ? history : [];
  main.innerHTML = '<h1>My Loads</h1>' +
    '<div class="card"><h2>Active load</h2>' +
    (active ? activeLoadHtml(active) : '<p class="empty">No active load right now.</p>') + '</div>' +
    '<h2>Past Loads</h2>' +
    (past.length ? past.map(pastLoadHtml).join('') : '<p class="empty">No past loads yet.</p>');

  if (active) bindActiveLoad(main, active);
  main.querySelectorAll('[data-past-load]').forEach(row => row.addEventListener('click', async (e) => {
    if (e.target.closest('button')) return;
    const id = row.dataset.pastLoad;
    const body = document.getElementById('past-' + id);
    if (!body) return;
    const open = body.style.display !== 'none';
    body.style.display = open ? 'none' : 'block';
    if (!open && !state.expandedLoads[id]) {
      state.expandedLoads[id] = true;
      body.innerHTML = '<p class="muted small">Loading documents…</p>';
      try {
        const docs = await api('/api/driver/documents?loadId=' + id);
        const list = Array.isArray(docs) ? docs : [];
        body.innerHTML = list.length
          ? '<div class="table-wrap"><table><thead><tr><th>Label</th><th>Kind</th><th>Amount</th><th>Date</th><th></th></tr></thead><tbody>' +
            list.map(d => '<tr><td>' + esc(d.label || d.filename || '—') + '</td><td>' + esc(d.kind) + '</td><td>' + fmtMoney(d.amountCents) + '</td><td>' + fmtDate(d.createdAt) + '</td>' +
            '<td><button class="btn btn-ghost btn-sm" data-past-doc="' + d.id + '">View</button></td></tr>').join('') + '</tbody></table></div>'
          : '<p class="empty">No documents for this load.</p>';
        body.querySelectorAll('[data-past-doc]').forEach(b => b.addEventListener('click', (ev) => {
          ev.stopPropagation();
          const d = list.find(x => String(x.id) === b.dataset.pastDoc);
          if (d) downloadFile(d.url, d.filename, true, d.mimeType);
        }));
      } catch (err) { body.innerHTML = '<p class="empty">Could not load documents.</p>'; showError(err); }
    }
  }));
}

function stopDetailLine(label, s) {
  return '<div class="small" style="margin-top:4px"><strong>' + label + ':</strong> ' + esc(s.warehouse || s.location) +
    (s.warehouse ? ' <span class="muted">(' + esc(s.location) + ')</span>' : '') +
    (s.at ? ' &middot; ' + fmtDate(s.at) : '') + (s.number ? ' &middot; Ref: ' + esc(s.number) : '') + '</div>';
}

function activeLoadHtml(l) {
  return '<p><strong>' + esc(l.reference) + '</strong> · <span class="pill ' + (l.bolStatus === 'wrong' ? 'red' : l.bolStatus === 'clean' ? 'green' : 'blue') + '">BOL: ' + esc(l.bolStatus || 'pending') + '</span></p>' +
    '<div class="grid2">' +
    '<div class="detail-box"><div class="k">Pickup</div><div class="v" style="font-size:16px">' + esc(l.pickupWarehouse || l.pickupLocation) + '</div><div class="muted small">' + (l.pickupWarehouse ? esc(l.pickupLocation) + '<br>' : '') + fmtDate(l.pickupAt) + (l.pickupNumber ? '<br>Ref: ' + esc(l.pickupNumber) : '') + '</div></div>' +
    '<div class="detail-box"><div class="k">Delivery</div><div class="v" style="font-size:16px">' + esc(l.deliveryWarehouse || l.deliveryLocation) + '</div><div class="muted small">' + (l.deliveryWarehouse ? esc(l.deliveryLocation) + '<br>' : '') + fmtDate(l.deliveryAt) + (l.deliveryNumber ? '<br>Ref: ' + esc(l.deliveryNumber) : '') + '</div></div>' +
    '</div>' +
    (l.stops && (l.stops.pickups.length > 1 || l.stops.deliveries.length > 1)
      ? '<div class="detail-box mt"><div class="k">All stops</div>' + [...l.stops.pickups.map((s, i) => stopDetailLine('Pickup ' + (i + 1), s)), ...l.stops.deliveries.map((s, i) => stopDetailLine('Delivery ' + (i + 1), s))].join('') + '</div>'
      : '') +
    (l.notes ? '<p class="small mt">Notes: ' + esc(l.notes) + '</p>' : '') +
    '<div class="grid2 mt">' +
    '<div><h3>Upload BOL scan</h3><form id="bolForm" class="inline-form">' +
    '<div class="field"><label>Kind</label><select name="kind"><option value="pickup_bol">Pickup BOL</option><option value="delivery_bol">Delivery BOL</option></select></div>' +
    '<div class="field"><label>File *</label><input type="file" name="file" required></div>' +
    '<button class="btn btn-sm" type="submit">Upload BOL</button></form></div>' +
    '<div><h3>Upload receipt</h3><form id="receiptForm" class="inline-form">' +
    '<div class="field"><label>Kind</label><select name="kind"><option value="fuel_receipt">Fuel receipt</option><option value="receipt">Other receipt</option></select></div>' +
    '<div class="field"><label>Amount ($)</label><input name="amount" type="number" step="0.01" min="0"></div>' +
    '<div class="field"><label>File *</label><input type="file" name="file" required></div>' +
    '<button class="btn btn-sm" type="submit">Upload receipt</button></form></div>' +
    '</div>' +
    '<div class="form-actions">' +
    '<button class="btn btn-green btn-sm" id="bolClean">Clean BOL</button>' +
    '<button class="btn btn-danger btn-sm" id="bolWrong">Wrong BOL</button>' +
    '<button class="btn btn-gold" id="completeLoad">Complete load</button>' +
    '</div>';
}

function bindActiveLoad(main, load) {
  const upload = async (form, kind) => {
    const fd = new FormData(form);
    fd.append('loadId', String(load.id));
    const amount = fd.get('amount');
    if (amount !== null && amount !== '') {
      const cents = dollarsToCents(amount);
      if (cents !== null) fd.append('amountCents', String(cents));
    }
    fd.delete('amount');
    try {
      await api('/api/driver/documents', { method: 'POST', body: fd });
      toast((kind === 'bol' ? 'BOL' : 'Receipt') + ' uploaded.', 'ok');
      renderDriverView('loads');
    } catch (err) { showError(err); }
  };
  const bolForm = document.getElementById('bolForm');
  if (bolForm) bolForm.addEventListener('submit', (e) => { e.preventDefault(); upload(bolForm, 'bol'); });
  const receiptForm = document.getElementById('receiptForm');
  if (receiptForm) receiptForm.addEventListener('submit', (e) => { e.preventDefault(); upload(receiptForm, 'receipt'); });
  const bolStatus = async (status) => {
    try {
      await api('/api/driver/loads/' + load.id + '/bol-status', { method: 'POST', body: JSON.stringify({ status }) });
      toast('BOL marked ' + status + '.', 'ok');
      renderDriverView('loads');
    } catch (err) { showError(err); }
  };
  document.getElementById('bolClean').addEventListener('click', () => bolStatus('clean'));
  document.getElementById('bolWrong').addEventListener('click', () => bolStatus('wrong'));
  document.getElementById('completeLoad').addEventListener('click', async () => {
    if (!load.bolStatus) { showError(new Error('Mark the BOL result first — tap Clean BOL or Wrong BOL.')); return; }
    if (!(await confirmModal({ title: 'Complete load', message: 'Mark this load complete?', confirmLabel: 'Mark complete' }))) return;
    const body = {};
    try {
      const pos = await new Promise((resolve) => {
        if (!navigator.geolocation) return resolve(null);
        navigator.geolocation.getCurrentPosition((p) => resolve(p), () => resolve(null), { timeout: 8000, maximumAge: 60000 });
      });
      if (pos) { body.latitude = pos.coords.latitude; body.longitude = pos.coords.longitude; }
    } catch { /* complete without coords — the server falls back to the last reported location */ }
    try {
      await api('/api/driver/loads/' + load.id + '/complete', { method: 'POST', body: JSON.stringify(body) });
      toast('Load completed.', 'ok');
      renderDriverView('loads');
    } catch (err) { showError(err); }
  });
}

function pastLoadHtml(l) {
  return '<div class="card" style="cursor:pointer" data-past-load="' + l.id + '">' +
    '<div class="flex-between"><strong>' + esc(l.reference) + '</strong>' +
    '<span class="pill ' + (l.status === 'completed' ? 'green' : 'red') + '">' + esc(l.status) + '</span></div>' +
    '<p class="small">' + routeLine(l) + '</p>' +
    '<p class="muted small">' + fmtDate(l.pickupAt) + ' → ' + fmtDate(l.deliveryAt) + ' · BOL: ' + esc(l.bolStatus || '—') + ' · tap for details &amp; documents</p>' +
    '<div id="past-' + l.id + '" style="display:none"></div></div>';
}

/* ---------- Driver Dispatch ---------- */
async function viewDriverDispatch(main) {
  main.innerHTML = '<h1>Chat</h1><div class="card">' +
    '<div class="flex-between"><span class="muted small">Your chat with dispatch</span>' +
    '<span><button class="chat-wp-btn" id="drvWpBtn" type="button">🖼 Wallpaper</button>' +
    '<button class="chat-wp-btn" id="drvWpReset" type="button" disabled>✕ Remove</button></span></div>' +
    '<input type="file" id="drvWpFile" accept="image/*" hidden>' +
    '<div class="msg-list" id="driverThread"><p class="muted">Loading…</p></div>' +
    '<div class="chat-attach-chip" id="drvAttachChip" hidden></div>' +
    '<form id="driverSendForm" class="chat-composer">' +
    '<button class="chat-attach-btn" id="drvAttachBtn" type="button" title="Attach a picture or file">📎</button>' +
    '<input type="file" id="drvFile" hidden>' +
    '<input id="driverBody" placeholder="Type a message to dispatch…" autocomplete="off">' +
    '<button class="btn" type="submit">Send</button></form>' +
    '<p class="muted small">Thread refreshes every 15 seconds.</p></div>';

  let stagedFile = null;
  const threadEl = () => document.getElementById('driverThread');

  const hydrate = (root) => {
    root.querySelectorAll('img[data-att-img]').forEach(async (img) => {
      const url = img.dataset.attImg;
      if (!url || img.dataset.loaded) return;
      img.dataset.loaded = '1';
      try {
        if (!state.attUrlCache) state.attUrlCache = new Map();
        if (!state.attUrlCache.has(url)) {
          const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + state.token } });
          if (!res.ok) return;
          state.attUrlCache.set(url, URL.createObjectURL(await res.blob()));
        }
        img.src = state.attUrlCache.get(url);
      } catch { /* leave the placeholder */ }
    });
  };

  const applyWallpaper = async () => {
    const el = threadEl();
    if (!el) return;
    const url = state.drvWpServerUrl;
    if (!url) { el.style.backgroundImage = ''; return; }
    try {
      if (!state.attUrlCache) state.attUrlCache = new Map();
      if (!state.attUrlCache.has(url)) {
        const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + state.token } });
        if (!res.ok) return;
        state.attUrlCache.set(url, URL.createObjectURL(await res.blob()));
      }
      el.style.backgroundImage = 'linear-gradient(rgba(4, 9, 18, 0.62), rgba(4, 9, 18, 0.62)), url("' + state.attUrlCache.get(url) + '")';
      el.style.backgroundSize = 'cover';
      el.style.backgroundPosition = 'center';
    } catch { /* wallpaper is cosmetic */ }
  };

  const loadThread = async () => {
    if (state.driverView !== 'dispatch') return;
    try {
      const msgs = await api('/api/driver/messages');
      const list = Array.isArray(msgs) ? msgs : [];
      const thread = threadEl();
      if (!thread) return;
      thread.innerHTML = list.length ? list.map(m => {
        const mine = m.sender === 'driver';
        let inner = '';
        if (m.attachment) {
          if (m.attachment.mimeType && m.attachment.mimeType.startsWith('image/')) {
            inner += '<img class="chat-img" data-att-img="' + esc(m.attachment.url) + '" data-att-open="' + m.attachment.fileId + '" alt="' + esc(m.attachment.filename || 'Photo') + '">';
          } else {
            inner += '<button class="chat-file" type="button" data-att-open="' + m.attachment.fileId + '">📄 ' + esc(m.attachment.filename || 'File') + '</button>';
          }
        }
        inner += esc(m.body || '');
        const status = mine ? ' · ' + (m.read ? '✓✓ Seen' : '✓ Sent') : '';
        return '<div class="msg' + (mine ? ' mine' : '') + '">' + inner +
          '<div class="meta">' + esc(mine ? 'You' : (m.senderName || 'Dispatch')) + ' · ' + fmtDate(m.createdAt) + status + '</div></div>';
      }).join('') : '<p class="empty">No messages yet. Say hello to dispatch.</p>';
      thread.querySelectorAll('[data-att-open]').forEach(el => el.addEventListener('click', () => {
        const m = list.find(x => x.attachment && x.attachment.fileId === parseInt(el.dataset.attOpen, 10));
        if (m) downloadFile(m.attachment.url, m.attachment.filename, true, m.attachment.mimeType);
      }));
      hydrate(thread);
    } catch (e) { /* keep old thread on transient failure */ }
  };

  const chip = document.getElementById('drvAttachChip');
  const fileInput = document.getElementById('drvFile');
  const renderChip = () => {
    if (!stagedFile) { chip.hidden = true; chip.innerHTML = ''; return; }
    chip.hidden = false;
    chip.innerHTML = '<span>📎 ' + esc(stagedFile.name) + '</span><button type="button" id="drvAttachClear" title="Remove attachment">✕</button>';
    document.getElementById('drvAttachClear').addEventListener('click', () => {
      stagedFile = null;
      fileInput.value = '';
      renderChip();
    });
  };
  document.getElementById('drvAttachBtn').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    stagedFile = fileInput.files && fileInput.files[0] ? fileInput.files[0] : null;
    renderChip();
  });

  document.getElementById('driverSendForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const bodyEl = document.getElementById('driverBody');
    const body = bodyEl.value.trim();
    if (!body && !stagedFile) return;
    try {
      if (stagedFile) {
        const fd = new FormData();
        fd.append('file', stagedFile);
        if (body) fd.append('body', body);
        await api('/api/driver/messages/attachment', { method: 'POST', body: fd });
        stagedFile = null;
        fileInput.value = '';
        renderChip();
      } else {
        await api('/api/driver/messages', { method: 'POST', body: JSON.stringify({ body }) });
      }
      bodyEl.value = '';
      loadThread();
    } catch (err) { showError(err); }
  });

  document.getElementById('drvWpBtn').addEventListener('click', () => document.getElementById('drvWpFile').click());
  document.getElementById('drvWpFile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    openWallpaperEditor(f, async (blob) => {
      try {
        const fd = new FormData();
        fd.append('file', blob, 'chat-wallpaper.jpg');
        const out = await api('/api/driver/chat-wallpaper', { method: 'POST', body: fd });
        state.drvWpServerUrl = out && out.url ? out.url : null;
        document.getElementById('drvWpReset').disabled = !state.drvWpServerUrl;
        if (state.drvWpServerUrl) {
          if (!state.attUrlCache) state.attUrlCache = new Map();
          state.attUrlCache.set(state.drvWpServerUrl, URL.createObjectURL(blob));
        }
        await applyWallpaper();
        toast('Chat wallpaper set.', 'ok');
        return true;
      } catch (err) { showError(err); return false; }
    });
  });
  document.getElementById('drvWpReset').addEventListener('click', async () => {
    try { await api('/api/driver/chat-wallpaper', { method: 'DELETE' }); } catch { /* ignore */ }
    state.drvWpServerUrl = null;
    document.getElementById('drvWpReset').disabled = true;
    applyWallpaper();
  });

  try {
    const wp = await api('/api/driver/chat-wallpaper');
    state.drvWpServerUrl = wp && wp.url ? wp.url : null;
  } catch { state.drvWpServerUrl = null; }
  const resetBtn = document.getElementById('drvWpReset');
  if (resetBtn) resetBtn.disabled = !state.drvWpServerUrl;
  await loadThread();
  applyWallpaper();
  addTimer(loadThread, 15000);
}

/* ---------- Driver Settings ---------- */
async function viewDriverSettings(main) {
  const [reqs, notes] = await Promise.all([
    api('/api/driver/requests'),
    api('/api/driver/notifications'),
  ]);
  const reqList = Array.isArray(reqs) ? reqs : [];
  const noteList = Array.isArray(notes) ? notes : [];
  main.innerHTML = '<h1>Settings</h1>' +
    '<div class="card"><div class="flex-between"><div><h2 style="margin:0">' + esc(state.user.name) + '</h2>' +
    '<p class="muted small">' + esc(state.user.phone || '') + (state.user.phone && state.user.email ? ' · ' : '') + esc(state.user.email || '') + '</p></div>' +
    (state.user.photoUrl ? '<img src="' + esc(state.user.photoUrl) + '" alt="Driver photo" style="height:72px;width:72px;object-fit:cover;border-radius:50%;border:2px solid var(--gold)">' : '') +
    '</div>' +
    '<form id="photoForm" class="inline-form mt"><div class="field"><label>Profile photo</label><input type="file" name="photo" accept="image/*" required></div>' +
    '<button class="btn btn-sm" type="submit">Upload photo</button></form></div>' +
    '<div class="card"><h2>Contact info</h2><form id="profileForm"><div class="form-row">' +
    '<div class="field"><label>Phone</label><input id="pf-phone" type="tel" value="' + esc(state.user.phone || '') + '"></div>' +
    '<div class="field"><label>Emergency contact</label><input id="pf-emergency" value="' + esc(state.user.emergencyContact || '') + '"></div>' +
    '</div><div class="form-actions"><button class="btn" type="submit">Save</button></div></form></div>' +
    '<div class="card"><h2>My Requests</h2>' +
    '<form id="newReqForm"><div class="form-row">' +
    '<div class="field"><label>Type *</label><select id="nr-type">' +
    ['advance', 'unit_change', 'time_off', 'reimbursement', 'other', 'truck_problem'].map(t => '<option value="' + t + '">' + t.replace('_', ' ') + '</option>').join('') + '</select></div>' +
    '<div class="field"><label>Amount ($)</label><input id="nr-amount" type="number" step="0.01" min="0"></div>' +
    '<div class="field"><label>Reason *</label><input id="nr-reason" required></div>' +
    '<div class="field"><label>Details</label><input id="nr-details"></div>' +
    '</div><div class="form-actions"><button class="btn" type="submit">Send request</button></div></form>' +
    (reqList.length ? '<div class="table-wrap mt"><table><thead><tr><th>Type</th><th>Reason</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead><tbody>' +
      reqList.map(r => '<tr><td>' + esc(r.type) + '</td><td><strong>' + esc(r.reason || '') + '</strong>' + (r.details ? '<br><span class="muted">' + esc(r.details) + '</span>' : '') + (r.adminNote ? '<br><span class="muted">Admin: ' + esc(r.adminNote) + '</span>' : '') + '</td><td>' + fmtMoney(r.amountCents) + '</td>' +
      '<td><span class="pill ' + (r.status === 'pending' ? 'gold' : r.status === 'approved' ? 'green' : 'red') + '">' + esc(r.status) + '</span></td><td>' + fmtDate(r.createdAt) + '</td></tr>').join('') +
      '</tbody></table></div>' : '<p class="empty">No requests yet.</p>') + '</div>' +
    '<div class="card"><h2>Notifications</h2>' +
    (noteList.length ? noteList.map(n => '<p class="small" style="border-bottom:1px solid var(--border);padding-bottom:8px">' + esc(n.title || n.message || n.body || JSON.stringify(n)) + '<br><span class="muted">' + fmtDate(n.createdAt) + '</span></p>').join('')
      : '<p class="empty">No notifications.</p>') + '</div>';

  document.getElementById('photoForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/driver/photo', { method: 'POST', body: new FormData(e.target) });
      if (res && res.photoUrl) state.user.photoUrl = res.photoUrl;
      toast('Photo uploaded.', 'ok');
      renderDriverView('settings');
    } catch (err) { showError(err); }
  });
  document.getElementById('profileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/driver/profile', { method: 'POST', body: JSON.stringify({
        phone: document.getElementById('pf-phone').value.trim() || undefined,
        emergencyContact: document.getElementById('pf-emergency').value.trim() || undefined,
      }) });
      state.user.phone = document.getElementById('pf-phone').value.trim();
      state.user.emergencyContact = document.getElementById('pf-emergency').value.trim();
      toast('Contact info saved.', 'ok');
    } catch (err) { showError(err); }
  });
  document.getElementById('newReqForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cents = dollarsToCents(document.getElementById('nr-amount').value);
    const body = {
      type: document.getElementById('nr-type').value,
      reason: document.getElementById('nr-reason').value.trim(),
    };
    if (cents !== null) body.amountCents = cents;
    const details = document.getElementById('nr-details').value.trim();
    if (details) body.details = details;
    try {
      await api('/api/driver/requests', { method: 'POST', body: JSON.stringify(body) });
      toast('Request sent.', 'ok');
      renderDriverView('settings');
    } catch (err) { showError(err); }
  });
}

/* ---------- boot ---------- */
document.addEventListener('DOMContentLoaded', boot);
