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
  const subEl = document.getElementById('headerBizSub');
  const rateEl = document.getElementById('headerRate');

  if (nameEl) nameEl.textContent = db.config.bizName || 'Mi Negocio';
  if (subEl) subEl.textContent = db.config.city || 'Comercio • Principal';
  if (rateEl) rateEl.textContent = formatBs(db.config.rate || 1).replace(/^Bs\s*/i, '');
}

function closeDrawer() {
  const drawer = document.getElementById('drawerPanel');
  const backdrop = document.getElementById('drawerBackdrop');
  if (drawer) {
    drawer.classList.remove('active');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (backdrop) backdrop.classList.remove('active');
}

function updateThemeUI(theme) {
  const label = document.getElementById('drawerThemeLabel');
  if (label) {
    label.textContent = theme === 'dark' ? 'Modo claro' : 'Modo oscuro';
  }
}

function updateBlockedOverlay() {
  const overlay = document.getElementById('accessLockOverlay');
  const idEl = document.getElementById('accessLockId');
  if (!overlay) return;

  if (isProfileSuspended(userProfile)) {
    overlay.classList.add('active');
    overlay.setAttribute('aria-hidden', 'false');
    if (idEl) idEl.textContent = userProfile.id;
  } else {
    overlay.classList.remove('active');
    overlay.setAttribute('aria-hidden', 'true');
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

function openCalcModal() {
  const rate = Number(db?.config?.rate || 50);
  const label = document.getElementById('calcRateLabel');
  if (label) label.textContent = `${rate.toFixed(2)} Bs/$`;
  openModal('calcModal');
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
  document.addEventListener('click', (e) => {
    // 1. Tabs inferiores
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.tab);
      return;
    }

    // 2. Navegación del menú lateral (Drawer)
    const drawerBtn = e.target.closest('[data-drawer-tab]');
    if (drawerBtn) {
      switchTab(drawerBtn.dataset.drawerTab);
      closeDrawer();
      return;
    }

    // 3. Acciones del menú lateral (Conversor, Tema, Planes, Soporte)
    const drawerAction = e.target.closest('[data-drawer-action]');
    if (drawerAction) {
      const action = drawerAction.dataset.drawerAction;
      closeDrawer();

      if (action === 'calc') {
        openCalcModal();
      } else if (action === 'theme') {
        db.config.theme = db.config.theme === 'dark' ? 'light' : 'dark';
        applyTheme(db.config.theme);
        updateThemeUI(db.config.theme);
        saveDB(db);
      } else if (action === 'plans') {
        openModal('plansModal');
      } else if (action === 'support') {
        const msg = encodeURIComponent('Hola, necesito soporte con PagaYApp POS.');
        window.open(`https://wa.me/584243078219?text=${msg}`, '_blank', 'noopener');
      }
      return;
    }

    // 4. Botones de abrir conversor ($ <-> Bs)
    if (e.target.closest('[data-open-calc]')) {
      openCalcModal();
      return;
    }

    // 5. Botón "Ver Planes" en Más
    if (e.target.closest('#btnOpenPlans')) {
      openModal('plansModal');
      return;
    }

    // 6. Botón "Solicitar Plan Evolución" dentro del modal de Planes
    if (e.target.closest('#btnRequestPlanUpgrade')) {
      const id = userProfile?.id || 'Sin asignar';
      const msg = encodeURIComponent(`Hola, quiero solicitar el Plan Evolución para mi negocio (ID: ${id}).`);
      window.open(`https://wa.me/584243078219?text=${msg}`, '_blank', 'noopener');
      return;
    }

    // 7. Cerrar modales
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
      closeModal(closeBtn.dataset.closeModal);
      return;
    }

    // 8. Actualizar Service Worker
    if (e.target.closest('#swUpdateBtn')) {
      applySwUpdate();
      return;
    }

    // 9. Abrir modal de Tasa del Dólar
    if (e.target.closest('#btnOpenRate')) {
      const input = document.getElementById('inputRate');
      if (input) input.value = String(db.config.rate || '');
      openModal('rateModal');
      return;
    }

    // 10. Reintentar validación desde pantalla de bloqueo
    if (e.target.closest('#btnRetryAccessCheck')) {
      showToast('Verificando estado con el servidor...', 'info');
      runBackgroundSync({ force: true });
      return;
    }

    // 11. Limpiar conversor
    if (e.target.closest('#btnClearCalc')) {
      const usd = document.getElementById('calcUsdInput');
      const bs = document.getElementById('calcBsInput');
      if (usd) usd.value = '';
      if (bs) bs.value = '';
      return;
    }

    // 12. Volver desde Catálogo a Vender
    if (e.target.closest('#btnCatalogBack')) {
      switchTab('vender');
      return;
    }

    // 13. Exportar respaldo JSON
    if (e.target.closest('#btnExportBackup')) {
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

  // Conversor rápido $ <-> Bs en tiempo real
  const calcUsd = document.getElementById('calcUsdInput');
  const calcBs = document.getElementById('calcBsInput');
  if (calcUsd && calcBs) {
    calcUsd.addEventListener('input', () => {
      const rate = Number(db?.config?.rate || 50);
      const val = parseLocaleNumber(calcUsd.value);
      calcBs.value = !Number.isNaN(val) && val > 0 ? round2(val * rate).toFixed(2) : '';
    });
    calcBs.addEventListener('input', () => {
      const rate = Number(db?.config?.rate || 50);
      const val = parseLocaleNumber(calcBs.value);
      calcUsd.value = !Number.isNaN(val) && val > 0 && rate > 0 ? round2(val / rate).toFixed(2) : '';
    });
  }

  // Guardar tasa de cambio
  const saveRateBtn = document.getElementById('btnSaveRate');
  if (saveRateBtn) {
    saveRateBtn.addEventListener('click', () => {
      const input = document.getElementById('inputRate');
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
  const importInput = document.getElementById('inputImportBackup');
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
        updateThemeUI(db.config.theme);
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
  const currentTheme = db.config.theme || 'dark';
  applyTheme(currentTheme);
  updateThemeUI(currentTheme);
  renderHeader();
  updateBlockedOverlay();

  requestPersistentStorage();
  refreshQuotaStatus();
  bindGlobalEvents();
  registerServiceWorker();
  runBackgroundSync({ force: false });
}

document.addEventListener('DOMContentLoaded', init);
