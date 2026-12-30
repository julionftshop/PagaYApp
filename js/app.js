/**
 * PagaYApp POS — Orquestador principal (v3.1)
 */
import {
  formatBs,
  getLocalDateKey,
  parseLocaleNumber,
  round2
} from './utils.js';
import {
  buildBackupPayload,
  cleanupOldAutoWarnKeys,
  loadDB,
  parseAndValidateBackup,
  requestPersistentStorage,
  saveDB
} from './state.js';
import {
  applyTheme,
  closeModal,
  initUiChrome,
  openModal,
  showSwUpdateBanner,
  showToast,
  switchTab,
  updateStorageBanner
} from './ui.js';
import {
  checkProfileStatus,
  isProfileSuspended,
  loadUserProfile,
  saveUserProfile,
  syncRegisterProfile
} from './sync.js';

let db = null;
let userProfile = null;
let pendingSwWorker = null;

/* -------------------------------------------------------------------------- */
/* Helpers de UI global                                                       */
/* -------------------------------------------------------------------------- */
function renderHeader() {
  if (!db) return;
  const nameEl = document.getElementById('headerBizName');
  const cityEl = document.getElementById('headerBizCity');
  const rateEl = document.getElementById('headerRateBtn');

  if (nameEl) nameEl.textContent = db.config.bizName || 'Mi Bodega';
  if (cityEl) cityEl.textContent = db.config.city || 'Venezuela';
  if (rateEl) rateEl.textContent = formatBs(db.config.rate || 1);
}

function updateBlockedOverlay() {
  const overlay = document.getElementById('suspendedOverlay');
  const idEl = document.getElementById('suspendedUserId');
  if (!overlay) return;

  if (isProfileSuspended(userProfile)) {
    overlay.classList.remove('hidden');
    if (idEl) idEl.textContent = userProfile.id;
  } else {
    overlay.classList.add('hidden');
  }
}

function refreshQuotaStatus() {
  const res = saveDB(db);
  if (res && res.usage) {
    updateStorageBanner(res.usage, () => switchTab('mas'));
  }
  if (res && res.error === 'QUOTA_EXCEEDED') {
    showToast('Almacenamiento lleno. Descarga un respaldo JSON.', 'danger');
  }
}

/* -------------------------------------------------------------------------- */
/* Service Worker y aviso de actualización                                    */
/* -------------------------------------------------------------------------- */
function applySwUpdate() {
  if (pendingSwWorker) {
    pendingSwWorker.postMessage({ type: 'SKIP_WAITING' });
  }
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;

  navigator.serviceWorker
    .register('./sw.js', { scope: './' })
    .then((reg) => {
      if (reg.waiting) {
        pendingSwWorker = reg.waiting;
        showSwUpdateBanner(applySwUpdate);
      }

      reg.addEventListener('updatefound', () => {
        const worker = reg.installing;
        if (!worker) return;
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) {
            pendingSwWorker = worker;
            showSwUpdateBanner(applySwUpdate);
          }
        });
      });
    })
    .catch(() => {
      // Silencioso en entornos sin HTTPS
    });

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.location.reload();
  });
}

/* -------------------------------------------------------------------------- */
/* Sincronización en segundo plano                                            */
/* -------------------------------------------------------------------------- */
async function runBackgroundSync({ force = false } = {}) {
  if (!userProfile || !navigator.onLine) return;

  if (userProfile.pendingSync) {
    const reg = await syncRegisterProfile(userProfile, db.config);
    userProfile = reg.profile;
  } else {
    const chk = await checkProfileStatus(userProfile, { force });
    userProfile = chk.profile;
  }

  updateBlockedOverlay();
}

/* -------------------------------------------------------------------------- */
/* Eventos globales (delegación, cero handlers inline)                        */
/* -------------------------------------------------------------------------- */
function bindGlobalEvents() {
  // Bottom nav y Drawer
  document.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.tab);
      return;
    }

    const drawerBtn = e.target.closest('[data-drawer-tab]');
    if (drawerBtn) {
      switchTab(drawerBtn.dataset.drawerTab);
      const drawer = document.getElementById('drawerPanel');
      const backdrop = document.getElementById('drawerBackdrop');
      if (drawer) drawer.classList.remove('active');
      if (backdrop) backdrop.classList.remove('active');
      return;
    }

    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }

    if (e.target.closest('#swUpdateBtn')) {
      applySwUpdate();
      return;
    }

    if (e.target.closest('#headerRateBtn')) {
      const input = document.getElementById('rateInput');
      if (input) input.value = String(db.config.rate || '');
      openModal('rateModal');
      return;
    }

    if (e.target.closest('#retryValidationBtn')) {
      showToast('Verificando estado con el servidor...', 'info');
      runBackgroundSync({ force: true });
      return;
    }

    if (e.target.closest('#toggleThemeBtn')) {
      db.config.theme = db.config.theme === 'dark' ? 'light' : 'dark';
      applyTheme(db.config.theme);
      saveDB(db);
      return;
    }

    if (e.target.closest('#exportBackupBtn')) {
      const payload = buildBackupPayload(db);
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pagayapp-respaldo-${getLocalDateKey()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Respaldo JSON descargado.', 'success');
    }
  });

  // Guardar tasa de cambio
  const saveRateBtn = document.getElementById('saveRateBtn');
  if (saveRateBtn) {
    saveRateBtn.addEventListener('click', () => {
      const input = document.getElementById('rateInput');
      const val = parseLocaleNumber(input ? input.value : '');
      if (Number.isNaN(val) || val <= 0) {
        showToast('Ingresa una tasa válida mayor a 0.', 'danger');
        return;
      }
      db.config.rate = round2(val);
      saveDB(db);
      renderHeader();
      closeModal('rateModal');
      showToast(`Tasa actualizada: ${formatBs(db.config.rate)}`, 'success');
      window.dispatchEvent(new CustomEvent('pagayapp:rate-changed', { detail: db.config.rate }));
    });
  }

  // Importar respaldo JSON
  const importInput = document.getElementById('importBackupInput');
  if (importInput) {
    importInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = parseAndValidateBackup(text);
        if (!parsed.ok) {
          showToast('Archivo de respaldo inválido o dañado.', 'danger');
          return;
        }
        db = parsed.db;
        saveDB(db);
        if (parsed.profile) {
          saveUserProfile(userProfile || parsed.profile);
        }
        renderHeader();
        applyTheme(db.config.theme);
        showToast('Respaldo restaurado correctamente.', 'success');
        window.location.reload();
      } catch {
        showToast('No se pudo leer el archivo JSON.', 'danger');
      } finally {
        e.target.value = '';
      }
    });
  }

  // Reanudación y conexión
  window.addEventListener('online', () => runBackgroundSync({ force: false }));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runBackgroundSync({ force: false });
  });
}

/* -------------------------------------------------------------------------- */
/* Arranque                                                                   */
/* -------------------------------------------------------------------------- */
function init() {
  initUiChrome();

  const loaded = loadDB();
  db = loaded.db;
  userProfile = loadUserProfile();

  cleanupOldAutoWarnKeys();
  applyTheme(db.config.theme || 'dark');
  renderHeader();
  updateBlockedOverlay();

  requestPersistentStorage();
  refreshQuotaStatus();
  bindGlobalEvents();
  registerServiceWorker();
  runBackgroundSync({ force: false });
}

document.addEventListener('DOMContentLoaded', init);
