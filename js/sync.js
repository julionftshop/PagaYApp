/**
 * PagaYApp POS — Sincronización y control de acceso (v3.1)
 * Protocolo único: POST text/plain;charset=utf-8 hacia Google Apps Script
 */
import { generateUserId } from './utils.js';

export const USER_DB_URL =
  'https://script.google.com/macros/s/AKfycbxLP-Onr3bs9hYgY3ztHveCo0Xmle3S4DDUFtLBH21m8QLIyG7JZZm6ok8RuQBc6IjWxQ/exec';

export const PROFILE_STORAGE_KEY = 'pagayapp_user_profile';
const REQUEST_TIMEOUT_MS = 18000;
const RETRY_DELAY_MS = 1500;
const AUTO_CHECK_THROTTLE_MS = 20 * 60 * 1000; // 20 minutos

let lastAutoCheckAt = 0;

/* -------------------------------------------------------------------------- */
/* Perfil local                                                               */
/* -------------------------------------------------------------------------- */
export function loadUserProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      id: String(parsed.id || '').trim() || generateUserId(),
      nombre: String(parsed.nombre || '').trim(),
      cedula: String(parsed.cedula || '').trim(),
      whatsapp: String(parsed.whatsapp || '').trim(),
      correo: String(parsed.correo || '').trim(),
      status: ['active', 'pending', 'suspended'].includes(parsed.status)
        ? parsed.status
        : 'pending',
      lastSync: parsed.lastSync || null,
      pendingSync: Boolean(parsed.pendingSync)
    };
  } catch {
    return null;
  }
}

export function saveUserProfile(profile) {
  try {
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
    return true;
  } catch {
    return false;
  }
}

export function createInitialProfile({ nombre, cedula = '', whatsapp, correo }) {
  return {
    id: generateUserId(),
    nombre: String(nombre || '').trim(),
    cedula: String(cedula || '').trim(),
    whatsapp: String(whatsapp || '').trim(),
    correo: String(correo || '').trim(),
    status: 'pending',
    lastSync: null,
    pendingSync: true
  };
}

/**
 * Regla estricta v3.1:
 * SOLO se bloquea la app si el servidor confirmó status === 'suspended'.
 */
export function isProfileSuspended(profile) {
  return Boolean(profile && profile.status === 'suspended');
}

/* -------------------------------------------------------------------------- */
/* Transporte HTTP POST text/plain (evita preflight OPTIONS CORS en GAS)      */
/* -------------------------------------------------------------------------- */
async function postToGasOnce(payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(USER_DB_URL, {
      method: 'POST',
      redirect: 'follow',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (!res.ok) {
      return { ok: false, error: 'HTTP_ERROR', statusCode: res.status };
    }

    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      // GAS suele devolver HTML en errores de cuota o despliegue
      return { ok: false, error: 'INVALID_RESPONSE' };
    }

    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'INVALID_RESPONSE' };
    }

    return data;
  } catch (err) {
    const isAbort = err && err.name === 'AbortError';
    return { ok: false, error: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR' };
  } finally {
    clearTimeout(timer);
  }
}

async function postToGasWithRetry(payload) {
  const first = await postToGasOnce(payload);
  if (first.ok) return first;
  if (first.error === 'NETWORK_ERROR' || first.error === 'TIMEOUT') {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    return postToGasOnce(payload);
  }
  return first;
}

/* -------------------------------------------------------------------------- */
/* Operaciones públicas: register y check                                     */
/* -------------------------------------------------------------------------- */
export async function syncRegisterProfile(profile, config = {}) {
  if (!profile || !profile.id) {
    return { ok: false, error: 'NO_PROFILE', profile };
  }

  const payload = {
    action: 'register',
    id: profile.id,
    nombre: profile.nombre,
    cedula: profile.cedula || '',
    whatsapp: profile.whatsapp,
    correo: profile.correo,
    bizName: config.bizName || '',
    bizType: config.bizType || '',
    city: config.city || '',
    rif: config.rif || '',
    telefono_info:
      typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 120) : ''
  };

  const data = await postToGasWithRetry(payload);

  if (data.ok === true && data.registered === true) {
    const updated = {
      ...profile,
      status: ['active', 'pending', 'suspended'].includes(data.status)
        ? data.status
        : profile.status,
      lastSync: new Date().toISOString(),
      pendingSync: false
    };
    saveUserProfile(updated);
    return { ok: true, profile: updated, message: data.message || '' };
  }

  const pendingProfile = { ...profile, pendingSync: true };
  saveUserProfile(pendingProfile);
  return { ok: false, error: data.error || 'SYNC_FAILED', profile: pendingProfile };
}

export async function checkProfileStatus(profile, { force = false } = {}) {
  if (!profile || !profile.id) {
    return { ok: false, skipped: true, error: 'NO_PROFILE', profile };
  }

  const now = Date.now();
  if (!force && now - lastAutoCheckAt < AUTO_CHECK_THROTTLE_MS) {
    return { ok: false, skipped: true, profile };
  }
  lastAutoCheckAt = now;

  const data = await postToGasWithRetry({ action: 'check', id: profile.id });

  if (data.ok !== true) {
    // Error de red/timeout/HTML: NO altera el status local
    return { ok: false, error: data.error || 'CHECK_FAILED', profile };
  }

  if (data.registered === false || data.status === 'unregistered') {
    const updated = { ...profile, pendingSync: true };
    saveUserProfile(updated);
    return { ok: true, registered: false, profile: updated, message: data.message || '' };
  }

  const nextStatus = ['active', 'pending', 'suspended'].includes(data.status)
    ? data.status
    : profile.status;

  const updated = {
    ...profile,
    status: nextStatus,
    lastSync: new Date().toISOString(),
    pendingSync: false
  };
  saveUserProfile(updated);
  return { ok: true, registered: true, profile: updated, message: data.message || '' };
}