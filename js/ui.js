/**
 * PagaYApp — Utilidades de Interfaz (v3.1)
 *
 * Responsabilidades:
 * - Iconos SVG en línea
 * - Toasts semánticos (info, success, warning, danger)
 * - Modales bottom-sheet scrollables (92dvh) y confirmación propia (reemplaza confirm())
 * - Drawer lateral y navegación por `data-tab`
 * - Tema oscuro/claro + meta theme-color
 * - Banners de sistema (WebView embebido, actualización SW, cuota localStorage)
 * - Empty states accionables y compartir texto con fallbacks
 */

import { escapeHtml, isInAppWebView } from './utils.js';

const ICON_PATHS = {
  store: '<path d="M3 9l2-5h14l2 5"/><path d="M5 12v8h14v-8"/><path d="M10 20v-5h4v5"/>',
  cart: '<circle cx="9" cy="21" r="1.5"/><circle cx="20" cy="21" r="1.5"/><path d="M2.5 3h2l2.6 12.4a2 2 0 0 0 2 1.6h9.7a2 2 0 0 0 2-1.5L23 6H6"/>',
  chart: '<path d="M4 20V10"/><path d="M12 20V4"/><path d="M20 20v-7"/>',
  box: '<path d="M21 8l-9-5-9 5 9 5 9-5z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  scale: '<path d="M12 3v18"/><path d="M6 7h12"/><path d="m6 7-3 7h6l-3-7z"/><path d="m18 7-3 7h6l-3-7z"/><path d="M8 21h8"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79z"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  print: '<path d="M6 9V2h12v7"/><rect x="6" y="14" width="12" height="8"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/>',
  send: '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7z"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1-2-1z"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/>',
  alert: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  calc: '<rect x="4" y="2" width="16" height="20" rx="2"/><line x1="8" y1="6" x2="16" y2="6"/><line x1="8" y1="10" x2="8" y2="10.01"/><line x1="12" y1="10" x2="12" y2="10.01"/><line x1="16" y1="10" x2="16" y2="10.01"/><line x1="8" y1="14" x2="8" y2="14.01"/><line x1="12" y1="14" x2="12" y2="14.01"/><line x1="16" y1="14" x2="16" y2="14.01"/><line x1="8" y1="18" x2="16" y2="18"/>',
  trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
  menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  arrowLeft: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
  ban: '<circle cx="12" cy="12" r="9"/><line x1="4.9" y1="4.9" x2="19.1" y2="19.1"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>',
  tag: '<path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'
};

let toastTimer = null;
let confirmResolver = null;
let uiEventsBound = false;

export function uiIcon(name, sizeClass = '') {
  const path = ICON_PATHS[name] || ICON_PATHS.box;
  return `<svg class="ui-icon ${sizeClass}" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
}

export function hydrateStaticIcons(root = document) {
  root.querySelectorAll('[data-icon]').forEach((el) => {
    const iconName = el.getAttribute('data-icon');
    const sizeClass = el.getAttribute('data-icon-size') || '';
    el.innerHTML = uiIcon(iconName, sizeClass);
  });
}

/* -------------------------------------------------------------------------- */
/* Toasts semánticos                                                          */
/* -------------------------------------------------------------------------- */

export function showToast(msg, type = 'info', durationMs = 2800) {
  const el = document.getElementById('toastBanner');
  if (!el) return;
  el.textContent = String(msg ?? '');
  el.classList.remove('is-info', 'is-success', 'is-warning', 'is-danger');
  const validType = ['info', 'success', 'warning', 'danger'].includes(type) ? type : 'info';
  el.classList.add(`is-${validType}`, 'active');

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('active');
  }, durationMs);
}

/* -------------------------------------------------------------------------- */
/* Tema oscuro / claro                                                        */
/* -------------------------------------------------------------------------- */

export function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  const isLight = t === 'light';
  document.documentElement.setAttribute('data-theme', t);
  document.body.classList.toggle('light-mode', isLight);
  document.body.classList.toggle('theme-light', isLight);

  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', isLight ? '#facc15' : '#141417');
  }

  const label = document.getElementById('drawerThemeLabel');
  const icon = document.getElementById('drawerThemeIcon');
  if (label) label.textContent = isLight ? 'Modo oscuro' : 'Modo claro';
  if (icon) icon.innerHTML = uiIcon(isLight ? 'moon' : 'sun');
}

/* -------------------------------------------------------------------------- */
/* Modales bottom-sheet y confirmación propia                                 */
/* -------------------------------------------------------------------------- */

function syncBodyModalLock() {
  const anyOpen = Boolean(document.querySelector('.modal.active'));
  document.body.classList.toggle('modal-open', anyOpen);
}

export function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.add('active');
  modal.setAttribute('aria-hidden', 'false');
  syncBodyModalLock();
}

export function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  modal.classList.remove('active');
  modal.setAttribute('aria-hidden', 'true');
  syncBodyModalLock();

  if (id === 'confirmModal' && confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(false);
  }
}

export function closeAllModals() {
  document.querySelectorAll('.modal.active').forEach((m) => {
    m.classList.remove('active');
    m.setAttribute('aria-hidden', 'true');
  });
  syncBodyModalLock();
  if (confirmResolver) {
    const resolve = confirmResolver;
    confirmResolver = null;
    resolve(false);
  }
}

/**
 * Reemplaza `window.confirm()` con un bottom-sheet accesible y consistente en WebViews móviles.
 */
export function confirmDialog({
  title = 'Confirmar acción',
  message = '¿Deseas continuar?',
  confirmText = 'Confirmar',
  cancelText = 'Cancelar',
  variant = 'danger'
} = {}) {
  const modal = document.getElementById('confirmModal');
  if (!modal) return Promise.resolve(false);

  if (confirmResolver) {
    const prev = confirmResolver;
    confirmResolver = null;
    prev(false);
  }

  document.getElementById('confirmModalTitle').textContent = title;
  document.getElementById('confirmModalMsg').textContent = message;

  const okBtn = document.getElementById('confirmModalOk');
  const cancelBtn = document.getElementById('confirmModalCancel');
  okBtn.textContent = confirmText;
  cancelBtn.textContent = cancelText;

  okBtn.classList.remove('btn-primary', 'btn-danger', 'btn-warning', 'btn-success');
  const btnClass = variant === 'primary'
    ? 'btn-primary'
    : variant === 'warning'
      ? 'btn-warning'
      : variant === 'success'
        ? 'btn-success'
        : 'btn-danger';
  okBtn.classList.add(btnClass);

  openModal('confirmModal');

  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}

function resolveConfirm(accepted) {
  const resolve = confirmResolver;
  confirmResolver = null;
  const modal = document.getElementById('confirmModal');
  if (modal) {
    modal.classList.remove('active');
    modal.setAttribute('aria-hidden', 'true');
  }
  syncBodyModalLock();
  if (resolve) resolve(accepted);
}

/* -------------------------------------------------------------------------- */
/* Drawer lateral y navegación por data-tab                                   */
/* -------------------------------------------------------------------------- */

export function toggleDrawer(open) {
  const backdrop = document.getElementById('drawerBackdrop');
  const panel = document.getElementById('drawerPanel');
  if (!backdrop || !panel) return;
  const isOpen = typeof open === 'boolean' ? open : !panel.classList.contains('active');
  backdrop.classList.toggle('active', isOpen);
  panel.classList.toggle('active', isOpen);
  panel.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
}

export function switchTab(tab) {
  const target = document.getElementById(`sec-${tab}`);
  if (!target) return;

  document.querySelectorAll('.section').forEach((sec) => sec.classList.remove('active'));
  target.classList.add('active');

  document.querySelectorAll('.bottom-nav .nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });

  document.querySelectorAll('#drawerPanel [data-drawer-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.drawerTab === tab);
  });

  window.scrollTo({ top: 0, behavior: 'auto' });
}

/* -------------------------------------------------------------------------- */
/* Empty states y banners                                                     */
/* -------------------------------------------------------------------------- */

export function renderEmptyState({
  icon = 'box',
  title = 'Sin datos todavía',
  message = '',
  actionText = '',
  actionName = '',
  secondaryText = '',
  secondaryName = ''
} = {}) {
  const primaryBtn = actionText && actionName
    ? `<button type="button" class="btn btn-primary btn-sm" style="width:100%;" data-empty-action="${escapeHtml(actionName)}">${escapeHtml(actionText)}</button>`
    : '';
  const secondaryBtn = secondaryText && secondaryName
    ? `<button type="button" class="btn btn-outline btn-sm" style="width:100%;" data-empty-action="${escapeHtml(secondaryName)}">${escapeHtml(secondaryText)}</button>`
    : '';

  return `
    <div class="empty-state">
      <div class="empty-state-icon">${uiIcon(icon, 'ui-icon-lg')}</div>
      <div class="empty-state-title">${escapeHtml(title)}</div>
      ${message ? `<div class="empty-state-msg">${escapeHtml(message)}</div>` : ''}
      ${(primaryBtn || secondaryBtn) ? `<div class="empty-state-actions">${primaryBtn}${secondaryBtn}</div>` : ''}
    </div>
  `;
}

export function setAlertBanner(el, { type = 'info', icon = 'info', text = '', actionText = '', actionId = '' } = {}) {
  if (!el) return;
  if (!text) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }
  el.className = `alert-banner is-${type}`;
  const actionHtml = actionText && actionId
    ? `<button type="button" class="pwa-banner-btn" data-banner-action="${escapeHtml(actionId)}">${escapeHtml(actionText)}</button>`
    : '';
  el.innerHTML = `
    <div class="alert-banner-left">
      ${uiIcon(icon)}
      <span>${escapeHtml(text)}</span>
    </div>
    ${actionHtml}
  `;
}

export function showWebViewBannerIfNeeded() {
  const banner = document.getElementById('webviewBanner');
  if (!banner) return;
  if (!isInAppWebView()) {
    banner.classList.add('hidden');
    return;
  }
  banner.className = 'pwa-banner pwa-banner-warning';
  banner.innerHTML = `
    <div class="pwa-banner-body">
      ${uiIcon('alert')}
      <span>Abriste la app dentro de un chat. Para no perder tus datos, ábrela en <strong>Chrome o Safari</strong> e instálala en tu inicio.</span>
    </div>
    <button type="button" class="pwa-banner-close" id="btnCloseWebviewBanner" aria-label="Cerrar aviso">&times;</button>
  `;
  const closeBtn = banner.querySelector('#btnCloseWebviewBanner');
  if (closeBtn) {
    closeBtn.addEventListener('click', () => banner.classList.add('hidden'));
  }
}

export function showSwUpdateBanner(onReload) {
  const banner = document.getElementById('swUpdateBanner');
  if (!banner) return;
  banner.className = 'pwa-banner pwa-banner-info';
  banner.innerHTML = `
    <div class="pwa-banner-body">
      ${uiIcon('refresh')}
      <span>Hay una nueva versión disponible de PagaYApp.</span>
    </div>
    <div class="pwa-banner-actions">
      <button type="button" class="pwa-banner-btn" id="btnApplySwUpdate">Actualizar</button>
    </div>
  `;
  const btn = banner.querySelector('#btnApplySwUpdate');
  if (btn && typeof onReload === 'function') {
    btn.addEventListener('click', onReload);
  }
}

export function updateStorageBanner(usage, onAction) {
  const banner = document.getElementById('storageWarningBanner');
  if (!banner) return;
  if (!usage || usage.level === 'ok') {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const isDanger = usage.level === 'danger';
  banner.className = `pwa-banner ${isDanger ? 'pwa-banner-danger' : 'pwa-banner-warning'}`;
  banner.innerHTML = `
    <div class="pwa-banner-body">
      ${uiIcon('alert')}
      <span>Almacenamiento local al <strong>${usage.pct}%</strong>. Descarga un respaldo y libera cierres antiguos.</span>
    </div>
    <div class="pwa-banner-actions">
      <button type="button" class="pwa-banner-btn" id="btnStorageBannerAction">Gestionar</button>
    </div>
  `;
  const btn = banner.querySelector('#btnStorageBannerAction');
  if (btn && typeof onAction === 'function') {
    btn.addEventListener('click', onAction);
  }
}

export function updateStorageMeter(usage) {
  const fill = document.getElementById('storageBarFill');
  const text = document.getElementById('storageBarText');
  if (!usage) return;
  const mb = (usage.bytes / (1024 * 1024)).toFixed(2);
  if (fill) {
    fill.style.width = `${Math.max(2, usage.pct)}%`;
    fill.classList.remove('warning', 'danger');
    if (usage.level === 'warning') fill.classList.add('warning');
    if (usage.level === 'danger') fill.classList.add('danger');
  }
  if (text) {
    text.textContent = `${mb} MB de 5.00 MB usados (${usage.pct}%)`;
  }
}

/* -------------------------------------------------------------------------- */
/* Compartir texto (Web Share → Clipboard → execCommand)                      */
/* -------------------------------------------------------------------------- */

export async function shareTextNativeOrCopy(text) {
  const content = String(text ?? '');
  if (!content) return false;

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({ text: content });
      return true;
    } catch (err) {
      if (err && err.name === 'AbortError') return false;
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(content);
      showToast('Texto copiado. Pégalo donde quieras compartir.', 'success');
      return true;
    } catch (_) {
      // continuar con fallback legacy
    }
  }

  const temp = document.createElement('textarea');
  temp.value = content;
  temp.setAttribute('readonly', '');
  temp.style.position = 'fixed';
  temp.style.opacity = '0';
  document.body.appendChild(temp);
  temp.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (_) {
    ok = false;
  }
  document.body.removeChild(temp);
  showToast(
    ok ? 'Texto copiado. Pégalo donde quieras compartir.' : 'No se pudo compartir automáticamente.',
    ok ? 'success' : 'warning'
  );
  return ok;
}

/* -------------------------------------------------------------------------- */
/* Bindings globales de modales, teclado virtual y drawer                     */
/* -------------------------------------------------------------------------- */

export function initUiChrome() {
  if (uiEventsBound) return;
  uiEventsBound = true;

  hydrateStaticIcons();
  showWebViewBannerIfNeeded();

  // Botones [data-close-modal]
  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.getAttribute('data-close-modal'));
      return;
    }
    // Clic en el fondo oscuro del modal
    if (e.target.classList && e.target.classList.contains('modal') && e.target.id) {
      closeModal(e.target.id);
    }
  });

  // Botones del modal de confirmación
  const okBtn = document.getElementById('confirmModalOk');
  const cancelBtn = document.getElementById('confirmModalCancel');
  if (okBtn) okBtn.addEventListener('click', () => resolveConfirm(true));
  if (cancelBtn) cancelBtn.addEventListener('click', () => resolveConfirm(false));

  // Drawer abrir/cerrar
  const menuBtn = document.getElementById('btnOpenDrawer');
  const drawerBackdrop = document.getElementById('drawerBackdrop');
  const drawerCloseBtn = document.getElementById('btnCloseDrawer');
  if (menuBtn) menuBtn.addEventListener('click', () => toggleDrawer(true));
  if (drawerBackdrop) drawerBackdrop.addEventListener('click', () => toggleDrawer(false));
  if (drawerCloseBtn) drawerCloseBtn.addEventListener('click', () => toggleDrawer(false));

  // Escape cierra modal superior o drawer
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const panel = document.getElementById('drawerPanel');
    if (panel && panel.classList.contains('active')) {
      toggleDrawer(false);
      return;
    }
    const openModals = document.querySelectorAll('.modal.active');
    if (openModals.length > 0) {
      const topModal = openModals[openModals.length - 1];
      closeModal(topModal.id);
    }
  });

  // Scroll automático al enfocar inputs dentro de modales (evita que el teclado los tape en 360px)
  document.addEventListener('focusin', (e) => {
    const target = e.target;
    if (!target || !target.matches('input, select, textarea')) return;
    if (!target.closest('.modal-content, .overlay-card')) return;
    setTimeout(() => {
      try {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      } catch (_) {
        // navegadores antiguos sin smooth
      }
    }, 220);
  });
}
