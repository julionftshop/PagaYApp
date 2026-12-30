(all agent edits)
/**
- PagaYApp POS — Utilidades transversales (v3.1)
 *
- Única fuente de verdad para:
- - Redondeo y tolerancias monetarias
- - Parseo numérico tolerante a coma/punto (es-VE)
- - Fechas locales (YYYY-MM-DD, nunca toISOString() para lógica de negocio)
- - Generación de IDs no colisionables
- - Validación de referencias de pago y saneamiento XSS
- - Fórmula unificada de Recargo % sobre costo (markup)
 */

export const MONEY_EPS = 0.01;
export const QTY_EPS = 0.0001;

export const DEFAULT_CATEGORIES = [
  'Víveres',
  'Bebidas',
  'Charcutería',
  'Panadería',
  'Limpieza',
  'Otros'
];

export const PROTECTED_CATEGORY = 'Otros';

export function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function round3(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 1000) / 1000;
}

/**
- Parsea entradas numéricas móviles aceptando coma o punto decimal.
- - "1.234,56" -> 1234.56
- - "1,234.56" -> 1234.56
- - "12,50"    -> 12.5
- - "0.250"    -> 0.25
- Rechaza notación científica (e/E), signo +, letras y separadores ambiguos.
- Por defecto rechaza negativos salvo { allowNegative: true }.
 */
export function parseLocaleNumber(raw, { allowNegative = false } = {}) {
  if (raw == null) return NaN;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return NaN;
    if (!allowNegative && raw < 0) return NaN;
    return raw;
  }

  let s = String(raw).trim();
  if (!s) return NaN;

  // Rechaza espacios internos, letras (incluye e/E) y signo '+'
  if (!/^-?[\d.,]+$/.test(s)) return NaN;

  const isNegative = s.startsWith('-');
  if (isNegative) {
    if (!allowNegative) return NaN;
    s = s.slice(1);
  }
  if (!s || !/\d/.test(s)) return NaN;

  const hasComma = s.includes(',');
  const hasDot = s.includes('.');

  let normalized = s;

  if (hasComma && hasDot) {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    const decSep = lastComma > lastDot ? ',' : '.';
    const thouSep = decSep === ',' ? '.' : ',';
    const decParts = s.split(decSep);
    if (decParts.length !== 2 || !/^\d+$/.test(decParts[1])) return NaN;
    const intClean = decParts[0].split(thouSep).join('');
    if (!/^\d*$/.test(intClean)) return NaN;
    normalized = `${intClean || '0'}.${decParts[1]}`;
  } else if (hasComma) {
    const parts = s.split(',');
    if (parts.length !== 2) return NaN;
    normalized = `${parts[0] || '0'}.${parts[1]}`;
  } else if (hasDot) {
    const parts = s.split('.');
    if (parts.length !== 2) return NaN;
    normalized = `${parts[0] || '0'}.${parts[1]}`;
  }

  if (!/^\d+(\.\d+)?$/.test(normalized)) return NaN;

  const num = Number((isNegative ? '-' : '') + normalized);
  return Number.isFinite(num) ? num : NaN;
}

export function isMoneyCovered(paid, total) {
  return Number(paid) + MONEY_EPS >= Number(total);
}

export function isExactBalance(diff) {
  return Math.abs(Number(diff)) <= MONEY_EPS;
}

/**
- Retorna 'YYYY-MM-DD' en hora local del dispositivo.
 */
export function getLocalDateKey(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
- Retorna 'HH:MM' en formato 24h local.
 */
export function getLocalTimeStr(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

/**
- Retorna 'YYYY-MM-DD HH:MM' en hora local.
 */
export function getLocalDateTimeStr(date = new Date()) {
  return `${getLocalDateKey(date)} ${getLocalTimeStr(date)}`;
}

/**
- Intenta convertir una fecha en texto ('YYYY-MM-DD', 'DD/MM/YYYY', 'D/M/YYYY', ISO)
- a clave local 'YYYY-MM-DD'. Si falla, usa fallbackDate.
 */
export function parseDateStrToLocalKey(raw, fallbackDate = new Date()) {
  if (typeof raw === 'string') {
    const s = raw.trim();

    // Ya es YYYY-MM-DD (con posible hora detrás)
    const isoLocalMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoLocalMatch) {
      const y = Number(isoLocalMatch[1]);
      const mo = Number(isoLocalMatch[2]);
      const da = Number(isoLocalMatch[3]);
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
        return `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
      }
    }

    // Formato latino DD/MM/YYYY o DD-MM-YYYY
    const dmyMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (dmyMatch) {
      const da = Number(dmyMatch[1]);
      const mo = Number(dmyMatch[2]);
      const y = Number(dmyMatch[3]);
      if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
        return `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
      }
    }

    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) {
      return getLocalDateKey(parsed);
    }
  } else if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return getLocalDateKey(raw);
  } else if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return getLocalDateKey(parsed);
    }
  }

  return getLocalDateKey(fallbackDate);
}

function randomHex4() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint16Array(1);
    crypto.getRandomValues(buf);
    return buf[0].toString(16).toUpperCase().padStart(4, '0');
  }
  return Math.floor(Math.random() * 0x10000).toString(16).toUpperCase().padStart(4, '0');
}

/**
- ID no colisionable para entidades internas (productos, clientes, movimientos, cierres).
 */
export function generateId(prefix = 'ID') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const ts36 = Date.now().toString(36).toUpperCase();
  return `${prefix}-${ts36}-${randomHex4()}`;
}

/**
- ID legible y no colisionable para comercios/usuarios: USR-<ts36>-<rand4Hex>
 */
export function generateUserId() {
  const ts36 = Date.now().toString(36).toUpperCase();
  return `USR-${ts36}-${randomHex4()}`;
}

/**
- Limpia dígitos de una referencia de Pago Móvil y valida longitud mínima (>= 4).
 */
export function validatePaymentRef(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return {
    digits,
    valid: digits.length >= 4
  };
}

/**
- Normaliza texto para búsquedas y detección de categorías duplicadas (sin tildes/mayúsculas).
 */
export function normalizeText(str) {
  return String(str ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

/**
- Escapa caracteres HTML peligrosos contra XSS.
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
- Recargo % sobre costo (markup único en toda la app):
- price = cost * (1 + markupPct / 100)
 */
export function calcPriceFromMarkup(cost, markupPct) {
  const c = Number(cost);
  const m = Number(markupPct);
  if (!Number.isFinite(c) || c < 0 || !Number.isFinite(m)) return 0;
  return round2(Math.max(0, c * (1 + m / 100)));
}

/**
- Retorna el recargo % sobre costo o `null` si cost <= 0 o price <= 0.
- Evita Infinity% y NaN%.
 */
export function calcMarkupPct(cost, price) {
  const c = Number(cost);
  const p = Number(price);
  if (!Number.isFinite(c) || !Number.isFinite(p) || c <= 0 || p <= 0) return null;
  return round2(((p - c) / c) * 100);
}

export function formatUsd(amount) {
  const n = round2(amount);
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

export function formatBs(amount) {
  const n = round2(amount);
  const sign = n < 0 ? '-' : '';
  return `${sign}Bs ${Math.abs(n).toFixed(2)}`;
}

export function formatQty(qty, unit = 'unidad') {
  const q = round3(qty);
  if (unit === 'kg') return `${q.toFixed(3)} Kg`;
  return Number.isInteger(q) ? `${q} u` : `${q} u`;
}

export function formatReceiptNo(counter) {
  const n = Math.max(1, parseInt(counter, 10) || 1);
  return String(n).padStart(6, '0');
}

export function cleanPhoneVE(raw) {
  return String(raw ?? '')
    .replace(/\D/g, '')
    .replace(/^58/, '')
    .replace(/^0/, '');
}

/**
- Detecta WebViews embebidos comunes (WhatsApp, Instagram, Facebook) cuyo almacenamiento es aislado.
 */
export function isInAppWebView(ua = typeof navigator !== 'undefined' ? navigator.userAgent : '') {
  return /WhatsApp|Instagram|FBAN|FBAV|FB_IAB|Line\/|TikTok/i.test(String(ua || ''));
}