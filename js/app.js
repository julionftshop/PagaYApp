/**
 * PagaYApp — Orquestador principal (v3.4)
 * Conecta Login, Registro (3 pasos), Perfil, Control de Planes, Aviso Día 26 / Corte Día 5 y Bloqueo via Google Apps Script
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
  loadUserProfile,
  saveUserProfile
} from './sync.js';
import { createInventoryController } from './inventory.js';

const API_URL = 'https://script.google.com/macros/s/AKfycbxLP-Onr3bs9hYgY3ztHveCo0Xmle3S4DDUFtLBH21m8QLIyG7JZZm6ok8RuQBc6IjWxQ/exec';
const PASSWORD_REGEX = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

let db = null;
let userProfile = null;
let pendingSwWorker = null;
let currentRegStep = 1;
let expiryWarnShown = false;
let inventoryCtrl = null;

/* -------------------------------------------------------------------------- */
/* Helpers de UI global y Perfil                                              */
/* -------------------------------------------------------------------------- */
function showOverlay(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.add('active');
  el.setAttribute('aria-hidden', 'false');
}

function hideOverlay(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('active');
  el.setAttribute('aria-hidden', 'true');
}

function showInlineError(id, msg) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('hidden');
}

function clearInlineError(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = '';
  el.classList.add('hidden');
}

function checkExpirationWarning(planName) {
  if (expiryWarnShown) return;
  const plan = String(userProfile?.plan || 'BASICO').toUpperCase();
  const status = String(userProfile?.status || '').toLowerCase();
  const expStr = userProfile?.expiresAt || '';

  if (plan === 'BASICO' || status === 'suspended' || !expStr) return;

  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);
  const vence = new Date(`${expStr}T00:00:00`);
  if (Number.isNaN(vence.getTime())) return;

  const diffDias = Math.ceil((vence - hoy) / (1000 * 60 * 60 * 24));
  const esDia26 = hoy.getDate() === 26;
  if (diffDias >= 0 && (esDia26 || diffDias <= 5)) {
    expiryWarnShown = true;
    const cuando = diffDias === 0 ? 'hoy' : `en ${diffDias} día(s)`;
    showToast(`Tu plan ${planName} vence ${cuando} (corte día 5). Renueva para evitar suspensión.`, 'warning');
  }
}

function renderHeader() {
  if (!db) return;
  const nameEl = document.getElementById('headerBizName');
  const subEl = document.getElementById('headerBizSub');
  const rateEl = document.getElementById('headerRate');
  const planEl = document.getElementById('dashPlanLabel');
  const idEl = document.getElementById('cfgAssignedId');
  const statusEl = document.getElementById('userAccessStatusText');

  if (nameEl) nameEl.textContent = db.config.bizName || userProfile?.bizName || 'Mi Negocio';
  if (subEl) subEl.textContent = db.config.city || 'Comercio • Principal';
  if (rateEl) rateEl.textContent = formatBs(db.config.rate || 1).replace(/^Bs\s*/i, '');

  const prodCountEl = document.getElementById('dashProdCount');
  if (prodCountEl) {
    const total = Array.isArray(db.products) ? db.products.length : 0;
    prodCountEl.textContent = `${total} producto${total === 1 ? '' : 's'} en inventario`;
  }

  const plan = (userProfile?.plan || 'BASICO').toUpperCase();
  const planName = plan === 'FULL' ? 'Full' : plan === 'EVOLUCION' ? 'Evolución' : 'Básico';
  if (planEl) planEl.textContent = planName;
  if (idEl) idEl.textContent = userProfile?.id || 'Sin asignar';

  if (statusEl) {
    const st = (userProfile?.status || 'active').toLowerCase();
    const label = st === 'suspended' ? 'Suspendido' : st === 'pending' ? 'Pendiente' : 'Activo';
    const exp = userProfile?.expiresAt ? ` • Vence: ${userProfile.expiresAt}` : '';
    statusEl.textContent = `Estado: ${label} • Plan ${planName}${exp}`;
  }

  // Rellenar formulario "Editar Negocio y Recibos" en Mi Perfil
  const cfgName = document.getElementById('cfgBizName');
  const cfgRif = document.getElementById('cfgRif');
  const cfgPhone = document.getElementById('cfgPhone');
  const cfgCity = document.getElementById('cfgCity');

  if (cfgName && !cfgName.matches(':focus')) cfgName.value = db.config.bizName || userProfile?.bizName || '';
  if (cfgRif && !cfgRif.matches(':focus')) cfgRif.value = db.config.rif || '';
  if (cfgPhone && !cfgPhone.matches(':focus')) cfgPhone.value = db.config.phone || userProfile?.whatsapp || '';
  if (cfgCity && !cfgCity.matches(':focus')) cfgCity.value = db.config.city || '';

  // Aviso de vencimiento dentro de la app (día 26 o últimos 5 días antes del corte)
  checkExpirationWarning(planName);
}

function closeDrawer() {
  const drawer = document.getElementById('drawerPanel');
  const backdrop = document.getElementById('drawerBackdrop');
  if (document.activeElement && drawer?.contains(document.activeElement)) {
    document.activeElement.blur();
  }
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
  const idEl = document.getElementById('accessLockId');
  const status = String(userProfile?.status || '').toLowerCase();

  if (userProfile && status === 'suspended') {
    showOverlay('accessLockOverlay');
    if (idEl) idEl.textContent = userProfile.id || '-';
  } else {
    hideOverlay('accessLockOverlay');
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
/* API Google Apps Script (Login / Register / Check)                          */
/* -------------------------------------------------------------------------- */
async function apiPost(payload) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(payload)
  });
  return res.json();
}

function setRegStep(step) {
  currentRegStep = step;
  [1, 2, 3].forEach((n) => {
    const stepEl = document.getElementById(`regStep${n}`);
    const dotEl = document.getElementById(`stepDot${n}`);
    if (stepEl) stepEl.classList.toggle('active', n === step);
    if (dotEl) {
      dotEl.classList.toggle('active', n === step);
      dotEl.classList.toggle('done', n < step);
    }
  });
}

async function handleLogin() {
  clearInlineError('loginError');
  const loginUser = document.getElementById('loginUser')?.value.trim() || '';
  const loginPin = document.getElementById('loginPin')?.value.trim() || '';
  const btn = document.getElementById('btnDoLogin');

  if (!loginUser || !loginPin) {
    showInlineError('loginError', 'Ingresa tu correo/WhatsApp y tu contraseña.');
    return;
  }

  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Verificando...'; }
    const data = await apiPost({ action: 'login', user: loginUser, pin: loginPin });
    if (!data.ok) {
      showInlineError('loginError', data.message || 'Credenciales incorrectas.');
      return;
    }

    userProfile = {
      id: data.id,
      nombre: data.nombre || '',
      whatsapp: data.whatsapp || '',
      bizName: data.bizName || '',
      plan: data.plan || 'BASICO',
      status: data.status || 'active',
      expiresAt: data.expiresAt || '',
      pendingSync: false
    };
    saveUserProfile(userProfile);

    if (data.bizName) db.config.bizName = data.bizName;
    if (data.whatsapp) db.config.phone = data.whatsapp;
    if (data.city) db.config.city = data.city;
    if (data.rif) db.config.rif = data.rif;
    saveDB(db);

    expiryWarnShown = false;
    hideOverlay('loginOverlay');
    renderHeader();
    updateBlockedOverlay();
    showToast(`¡Bienvenido, ${data.nombre || 'comercio'}!`, 'success');
  } catch {
    showInlineError('loginError', 'No hay conexión con el servidor. Intenta de nuevo.');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Iniciar sesión'; }
  }
}

async function handleRegister() {
  clearInlineError('regError3');
  const rateVal = parseLocaleNumber(document.getElementById('regRate')?.value || '');
  const termsOk = document.getElementById('regTerms')?.checked;

  if (Number.isNaN(rateVal) || rateVal <= 0) {
    showInlineError('regError3', 'Ingresa una tasa del dólar válida mayor a 0.');
    return;
  }
  if (!termsOk) {
    showInlineError('regError3', 'Debes aceptar los términos de uso.');
    return;
  }

  const nombre = document.getElementById('regNombre')?.value.trim() || '';
  const cedulaTipo = document.getElementById('regCedulaTipo')?.value || 'V';
  const cedulaNum = document.getElementById('regCedulaNum')?.value.trim() || '';
  const whatsapp = document.getElementById('regWhatsapp')?.value.trim() || '';
  const correo = document.getElementById('regCorreo')?.value.trim() || '';
  const pin = document.getElementById('regPin')?.value.trim() || '';
  const bizName = document.getElementById('regBizName')?.value.trim() || '';
  const bizType = document.getElementById('regBizType')?.value || 'Bodega / Abasto';
  const city = document.getElementById('regCity')?.value.trim() || '';
  const rif = document.getElementById('regRif')?.value.trim() || '';
  const newId = userProfile?.id || `PYA-${Math.floor(10000 + Math.random() * 90000)}`;
  const btn = document.getElementById('btnSubmitRegister');

  try {
    if (btn) { btn.disabled = true; btn.textContent = 'Registrando...'; }
    const data = await apiPost({
      action: 'register',
      id: newId,
      nombre,
      cedula: cedulaNum ? `${cedulaTipo}-${cedulaNum}` : '',
      whatsapp,
      correo,
      pin,
      bizName,
      bizType,
      city,
      rif
    });

    if (!data.ok) {
      showInlineError('regError3', data.message || 'No se pudo completar el registro.');
      return;
    }

    userProfile = {
      id: data.id || newId,
      nombre,
      whatsapp,
      bizName,
      plan: data.plan || 'BASICO',
      status: data.status || 'active',
      expiresAt: data.expiresAt || '',
      pendingSync: false
    };
    saveUserProfile(userProfile);

    db.config.bizName = bizName;
    db.config.bizType = bizType;
    db.config.city = city;
    db.config.rif = rif;
    db.config.phone = whatsapp;
    db.config.rate = round2(rateVal);
    saveDB(db);

    expiryWarnShown = false;
    hideOverlay('userRegisterOverlay');
    showOverlay('welcomePlanOverlay');
    renderHeader();
    updateBlockedOverlay();
  } catch {
    showInlineError('regError3', 'Sin conexión al servidor. Revisa tu internet e intenta de nuevo.');
  } finally {
    if (btn) { btn.disabled = false; btn.innerHTML = 'Finalizar y Entrar'; }
  }
}

async function runBackgroundSync({ force = false } = {}) {
  if (!userProfile || !userProfile.id || !navigator.onLine) return;

  try {
    const data = await apiPost({ action: 'check', id: userProfile.id });
    if (data && data.ok && data.registered) {
      userProfile.plan = data.plan || userProfile.plan || 'BASICO';
      userProfile.status = data.status || userProfile.status || 'active';
      userProfile.expiresAt = data.expiresAt || '';
      saveUserProfile(userProfile);
      renderHeader();
      updateBlockedOverlay();
      if (force) showToast('Estado verificado correctamente.', 'success');
    } else if (force) {
      showToast('No se encontró tu ID en la nube.', 'warning');
    }
  } catch {
    if (force) showToast('Sin conexión para validar el estado.', 'warning');
  }
}

/* -------------------------------------------------------------------------- */
/* Service Worker                                                             */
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
    .catch(() => {});

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.location.reload();
  });
}

/* -------------------------------------------------------------------------- */
/* Eventos globales                                                           */
/* -------------------------------------------------------------------------- */
function bindGlobalEvents() {
  document.addEventListener('click', (e) => {
    // Tabs inferiores y tarjetas del dashboard
    const tabBtn = e.target.closest('[data-tab]');
    if (tabBtn) {
      switchTab(tabBtn.dataset.tab);
      return;
    }

    // Navegación del Drawer
    const drawerBtn = e.target.closest('[data-drawer-tab]');
    if (drawerBtn) {
      switchTab(drawerBtn.dataset.drawerTab);
      closeDrawer();
      return;
    }

    // Acciones del Drawer / Header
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
        const msg = encodeURIComponent('Hola, necesito soporte con PagaYApp.');
        window.open(`https://wa.me/584243078219?text=${msg}`, '_blank', 'noopener');
      }
      return;
    }

    // Login / Registro / Bienvenida
    if (e.target.closest('#btnDoLogin')) { handleLogin(); return; }
    if (e.target.closest('#btnGoToRegister')) {
      hideOverlay('loginOverlay');
      setRegStep(1);
      showOverlay('userRegisterOverlay');
      return;
    }
    if (e.target.closest('#btnRegNext1')) {
      clearInlineError('regError1');
      const nombre = document.getElementById('regNombre')?.value.trim() || '';
      const whatsapp = document.getElementById('regWhatsapp')?.value.trim() || '';
      const correo = document.getElementById('regCorreo')?.value.trim() || '';
      const pin = document.getElementById('regPin')?.value.trim() || '';
      if (!nombre || !whatsapp || !correo) {
        showInlineError('regError1', 'Completa nombre, WhatsApp y correo.');
        return;
      }
      if (!PASSWORD_REGEX.test(pin)) {
        showInlineError('regError1', 'La contraseña debe tener mínimo 8 caracteres, al menos 1 letra, 1 número y 1 símbolo (!@#$...).');
        return;
      }
      setRegStep(2);
      return;
    }
    if (e.target.closest('#btnRegBack2')) { setRegStep(1); return; }
    if (e.target.closest('#btnRegNext2')) {
      clearInlineError('regError2');
      const bizName = document.getElementById('regBizName')?.value.trim() || '';
      if (!bizName) {
        showInlineError('regError2', 'Ingresa el nombre comercial de tu negocio.');
        return;
      }
      setRegStep(3);
      return;
    }
    if (e.target.closest('#btnRegBack3')) { setRegStep(2); return; }
    if (e.target.closest('#btnSubmitRegister')) { handleRegister(); return; }
    if (e.target.closest('#btnStartAfterWelcome')) {
      hideOverlay('welcomePlanOverlay');
      switchTab('inicio');
      return;
    }

    // Cerrar sesión
    if (e.target.closest('#btnLogout')) {
      localStorage.removeItem('pagayapp_user_profile_v3');
      localStorage.removeItem('pagayapp_user');
      userProfile = null;
      expiryWarnShown = false;
      showOverlay('loginOverlay');
      showToast('Sesión cerrada.', 'info');
      return;
    }

    // Verificar estado
    if (e.target.closest('#btnVerifyAccess') || e.target.closest('#btnRetryAccessCheck')) {
      showToast('Verificando estado con el servidor...', 'info');
      runBackgroundSync({ force: true });
      return;
    }

    // Copiar ID de negocio
    if (e.target.closest('#btnCopyStoreId')) {
      const id = userProfile?.id || '';
      if (id && navigator.clipboard) {
        navigator.clipboard.writeText(id);
        showToast('Código copiado.', 'success');
      }
      return;
    }

    // Guardar Datos del Negocio desde Mi Perfil
    if (e.target.closest('#btnSaveBizConfig')) {
      const bizName = document.getElementById('cfgBizName')?.value.trim() || '';
      const rif = document.getElementById('cfgRif')?.value.trim() || '';
      const phone = document.getElementById('cfgPhone')?.value.trim() || '';
      const city = document.getElementById('cfgCity')?.value.trim() || '';

      if (!bizName) {
        showToast('El nombre del negocio es obligatorio.', 'danger');
        return;
      }

      db.config.bizName = bizName;
      db.config.rif = rif;
      db.config.phone = phone;
      db.config.city = city;
      saveDB(db);

      if (userProfile) {
        userProfile.bizName = bizName;
        userProfile.whatsapp = phone || userProfile.whatsapp;
        saveUserProfile(userProfile);
      }

      renderHeader();
      showToast('Datos del negocio guardados.', 'success');
      return;
    }

    // Calculadora / Planes / Modales
    if (e.target.closest('[data-open-calc]')) { openCalcModal(); return; }
    if (e.target.closest('#btnOpenPlans')) { openModal('plansModal'); return; }
    if (e.target.closest('#btnRequestPlanUpgrade')) {
      const id = userProfile?.id || 'Sin asignar';
      const msg = encodeURIComponent(`Hola, quiero solicitar el Plan Evolución ($25/mes) para mi negocio (ID: ${id}).`);
      window.open(`https://wa.me/584243078219?text=${msg}`, '_blank', 'noopener');
      return;
    }

    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) { closeModal(closeBtn.dataset.closeModal); return; }
    if (e.target.closest('#swUpdateBtn')) { applySwUpdate(); return; }

    if (e.target.closest('#btnOpenRate')) {
      const input = document.getElementById('inputRate');
      if (input) input.value = String(db.config.rate || '');
      openModal('rateModal');
      return;
    }

    if (e.target.closest('#btnClearCalc')) {
      const usd = document.getElementById('calcUsdInput');
      const bs = document.getElementById('calcBsInput');
      if (usd) usd.value = '';
      if (bs) bs.value = '';
      return;
    }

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

  // Mostrar/ocultar campo RIF en registro
  document.addEventListener('change', (e) => {
    if (e.target.name === 'regLegal') {
      const wrap = document.getElementById('regRifWrap');
      const isReg = e.target.value === 'registrado';
      if (wrap) wrap.classList.toggle('hidden', !isReg);
      document.getElementById('cardUnreg')?.classList.toggle('selected', !isReg);
      document.getElementById('cardReg')?.classList.toggle('selected', isReg);
    }
  });

  // Conversor rápido $ <-> Bs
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
        if (parsed.profile) saveUserProfile(userProfile || parsed.profile);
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

  requestPersistentStorage();
  refreshQuotaStatus();
  bindGlobalEvents();

  inventoryCtrl = createInventoryController({
    getDb: () => db,
    saveAndNotify: () => {
      refreshQuotaStatus();
      renderHeader();
    },
    onInventoryChanged: () => renderHeader(),
    onProductSelected: (prod) => {
      showToast(`${prod.name} seleccionado (pronto se conecta a Caja)`, 'info');
    },
    onProductDeleted: () => renderHeader()
  });
  inventoryCtrl.renderAll();

  window.addEventListener('pagayapp:rate-changed', () => {
    inventoryCtrl?.renderAll();
  });

  registerServiceWorker();

  // Si NO hay sesión guardada -> mostrar siempre Inicio de Sesión primero
  if (!userProfile || !userProfile.id) {
    showOverlay('loginOverlay');
  } else {
    updateBlockedOverlay();
    runBackgroundSync({ force: false });
  }
}

document.addEventListener('DOMContentLoaded', init);
