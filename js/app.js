/**
 * PagaYApp — Orquestador principal (v3.2)
 * Conecta Login, Registro (3 pasos), Perfil, Control de Planes y Bloqueo via Google Apps Script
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

const API_URL = 'https://script.google.com/macros/s/AKfycbxLP-Onr3bs9hYgY3ztHveCo0Xmle3S4DDUFtLBH21m8QLIyG7JZZm6ok8RuQBc6IjWxQ/exec';
const PASSWORD_REGEX = /^(?=.*[A-Za-z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

let db = null;
let userProfile = null;
let pendingSwWorker = null;
let currentRegStep = 1;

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
      bizName: data.bizName || '',
      plan: data.plan || 'BASICO',
      status: data.status || 'active',
      expiresAt: data.expiresAt || '',
      pendingSync: false
    };
    saveUserProfile(userProfile);

    if (data.bizName) {
      db.config.bizName = data.bizName;
      saveDB(db);
    }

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
  const whatsapp = document.getElementById('regWhatsapp')?.value
