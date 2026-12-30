/**
- PagaYApp POS — Estado, Migración v2→v3, Funciones Derivadas y Respaldo JSON (v3.1)
 *
- Guarda únicamente la fuente de verdad histórica bajo `pagayapp_db_v3`.
- Los subtotales, ganancias, totales en Bs y etiquetas de pago se derivan mediante funciones puras.
 */

import {
  DEFAULT_CATEGORIES,
  PROTECTED_CATEGORY,
  generateId,
  getLocalDateKey,
  getLocalTimeStr,
  parseDateStrToLocalKey,
  parseLocaleNumber,
  normalizeText,
  round2,
  round3,
  formatReceiptNo,
  formatUsd,
  formatBs
} from './utils.js';

export const DB_KEY_V3 = 'pagayapp_db_v3';
export const DB_KEY_V2 = 'pagayapp_db_v2';
export const PROFILE_KEY = 'pagayapp_user_profile';
export const AUTO_CLOSE_DATE_KEY = 'ultimo_cierre_auto_fecha';
export const AUTO_WARN_PREFIX = 'auto_warned_';

export const SCHEMA_VERSION = 3;
export const STORAGE_BUDGET_BYTES = 5 * 1024 * 1024; // Presupuesto conservador UTF-16 (~5 MB)
export const MAX_CLOSURES_SOFT_LIMIT = 90;

const ALLOWED_MOV_TYPES = ['venta', 'fiado', 'abono'];
const ALLOWED_METHODS = ['efectivo_usd', 'efectivo_bs', 'pagomovil', 'punto', 'mixto'];
const ALLOWED_CHANGE_METHODS = ['misma', 'efectivo_usd', 'efectivo_bs', 'pagomovil'];
const ALLOWED_LEDGER_TYPES = ['fiado', 'abono', 'anulacion'];

export function createDefaultConfig() {
  return {
    schemaVersion: SCHEMA_VERSION,
    bizName: 'Mi Negocio',
    bizType: 'Bodega / Abasto',
    rif: '',
    phone: '',
    address: '',
    city: '',
    email: '',
    cashier: 'Principal',
    receiptFooter: '¡Gracias por su compra! Vuelva pronto',
    logo: '',
    rate: 50.0,
    theme: 'dark',
    categories: DEFAULT_CATEGORIES.slice(),
    lowStockThreshold: 3,
    receiptCounter: 1,
    autoCloseTime: '21:00',
    autoCloseEnabled: false,
    schedule: {},
    lastBackupAt: null
  };
}

export function createDefaultDB() {
  return {
    config: createDefaultConfig(),
    products: [],
    clients: [],
    movements: [],
    closureHistory: []
  };
}

export function createDefaultProfile() {
  return {
    id: '',
    nombre: '',
    cedula: '',
    whatsapp: '',
    correo: '',
    status: '',
    lastSync: 0,
    pendingSync: false
  };
}

/* -------------------------------------------------------------------------- */
/* Helpers seguros de localStorage y cuota UTF-16                             */
/* -------------------------------------------------------------------------- */

function getStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch (_) {
    return null;
  }
}

export function readStorage(key) {
  const ls = getStorage();
  if (!ls) return null;
  try {
    return ls.getItem(key);
  } catch (_) {
    return null;
  }
}

export function writeStorage(key, value) {
  const ls = getStorage();
  if (!ls) return { ok: false, error: 'STORAGE_UNAVAILABLE' };
  try {
    ls.setItem(key, value);
    return { ok: true };
  } catch (err) {
    const isQuota =
      err &&
      (err.name === 'QuotaExceededError' ||
        err.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        err.code === 22 ||
        err.code === 1014);
    return { ok: false, error: isQuota ? 'QUOTA_EXCEEDED' : 'STORAGE_ERROR', rawError: err };
  }
}

export function removeStorage(key) {
  const ls = getStorage();
  if (!ls) return;
  try {
    ls.removeItem(key);
  } catch (_) {
    // ignorar
  }
}

/**
- Estima el uso actual de localStorage en bytes UTF-16 (2 bytes por carácter).
 */
export function estimateStorageUsage() {
  const ls = getStorage();
  if (!ls) {
    return { bytes: 0, limitBytes: STORAGE_BUDGET_BYTES, pct: 0, level: 'ok' };
  }
  let chars = 0;
  try {
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i) || '';
      const v = ls.getItem(k) || '';
      chars += k.length + v.length;
    }
  } catch (_) {
    // ignorar
  }
  const bytes = chars * 2;
  const pct = Math.min(100, round2((bytes / STORAGE_BUDGET_BYTES) * 100));
  const level = pct >= 90 ? 'danger' : pct >= 75 ? 'warning' : 'ok';
  return { bytes, limitBytes: STORAGE_BUDGET_BYTES, pct, level };
}

/**
- Limpia claves `auto_warned_<YYYY-MM-DD>` de fechas anteriores al día actual.
 */
export function cleanupOldAutoWarnKeys(todayKey = getLocalDateKey()) {
  const ls = getStorage();
  if (!ls) return 0;
  const toRemove = [];
  for (let i = 0; i < ls.length; i++) {
    const key = ls.key(i);
    if (key && key.startsWith(AUTO_WARN_PREFIX)) {
      const datePart = key.slice(AUTO_WARN_PREFIX.length);
      if (/^\d{4}-\d{2}-\d{2}$/.test(datePart) && datePart < todayKey) {
        toRemove.push(key);
      }
    }
  }
  toRemove.forEach((k) => removeStorage(k));
  return toRemove.length;
}

export function requestPersistentStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage && typeof navigator.storage.persist === 'function') {
      return navigator.storage.persist().catch(() => false);
    }
  } catch (_) {
    // ignorar
  }
  return Promise.resolve(false);
}

/* -------------------------------------------------------------------------- */
/* Funciones puras derivadas (cero redundancia en el esquema v3)              */
/* -------------------------------------------------------------------------- */

export function getItemSubtotalUsd(item) {
  if (!item) return 0;
  return round2((Number(item.unitPriceUsd) || 0) * (Number(item.qty) || 0));
}

export function getItemProfitUsd(item) {
  if (!item) return 0;
  const price = Number(item.unitPriceUsd) || 0;
  const cost = Number(item.unitCostUsd) || 0;
  return round2((price - cost) * (Number(item.qty) || 0));
}

export function getMovementTotalUsd(mov) {
  if (!mov) return 0;
  if (Array.isArray(mov.items) && mov.items.length > 0) {
    return round2(mov.items.reduce((acc, it) => acc + getItemSubtotalUsd(it), 0));
  }
  return round2(Number(mov.baseAmountUsd) || 0);
}

export function getMovementTotalBs(mov) {
  if (!mov) return 0;
  const rate = Number(mov.rate) > 0 ? Number(mov.rate) : 1;
  return round2(getMovementTotalUsd(mov) * rate);
}

export function getMovementProfitUsd(mov) {
  if (!mov || mov.status === 'voided' || mov.type === 'abono') return 0;
  if (!Array.isArray(mov.items) || mov.items.length === 0) return 0;
  return round2(mov.items.reduce((acc, it) => acc + getItemProfitUsd(it), 0));
}

/**
- Desglosa ingresos y salidas de Pago Móvil (en Bs) para cotejo bancario limpio.
 */
export function getMovementPmSplit(mov) {
  if (!mov || !mov.breakdown) return { pmInBs: 0, pmOutBs: 0, pmOutRef: '' };
  const netPmBs = round2(Number(mov.breakdown.pmBs) || 0);
  const ci = mov.changeInfo;
  if (ci && ci.changeMethod === 'pagomovil' && Number(ci.changeAmount) > 0) {
    const pmOutBs = round2(Number(ci.changeAmount) || 0);
    const pmInBs = round2(Math.max(0, netPmBs + pmOutBs));
    return { pmInBs, pmOutBs, pmOutRef: String(ci.changePmRef || '') };
  }
  if (netPmBs >= 0) {
    return { pmInBs: netPmBs, pmOutBs: 0, pmOutRef: '' };
  }
  return { pmInBs: 0, pmOutBs: round2(Math.abs(netPmBs)), pmOutRef: String((ci && ci.changePmRef) || '') };
}

export function getMovementPaymentLabel(mov) {
  if (!mov) return '';
  const b = mov.breakdown || {};
  const ref = mov.refNum ? ` #${mov.refNum}` : '';
  const method = mov.method || 'efectivo_usd';

  if (mov.type === 'fiado') {
    const fiadoUsd = round2(Number(b.fiadoUsd) || 0);
    const totalUsd = getMovementTotalUsd(mov);
    const paidUsd = round2(Math.max(0, totalUsd - fiadoUsd));
    if (paidUsd > 0) {
      return `Fiado (Inicial ${formatUsd(paidUsd)} | Resta ${formatUsd(fiadoUsd)})`;
    }
    return `Fiado / Crédito (${formatUsd(fiadoUsd)})`;
  }

  if (method === 'mixto') {
    const parts = [];
    if (b.efUsd > 0) parts.push(`${formatUsd(b.efUsd)} Ef.`);
    if (b.efBs > 0) parts.push(`${formatBs(b.efBs)} Ef.`);
    if (b.pmBs > 0) parts.push(`${formatBs(b.pmBs)} PM${ref}`);
    if (b.puntoBs > 0) parts.push(`${formatBs(b.puntoBs)} Punto`);
    return parts.length > 0 ? `Mixto: ${parts.join(' + ')}` : 'Pago Mixto';
  }

  if (method === 'pagomovil') return `Pago Móvil${ref}`;
  if (method === 'punto') return 'Punto de Venta';
  if (method === 'efectivo_bs') return 'Efectivo Bolívares (Bs)';
  return 'Efectivo Divisas ($)';
}

export function getNextReceiptNumber(db) {
  const current = Math.max(1, parseInt(db.config.receiptCounter, 10) || 1);
  db.config.receiptCounter = current + 1;
  return formatReceiptNo(current);
}

/* -------------------------------------------------------------------------- */
/* Saneamiento estricto y Migración v2 → v3                                   */
/* -------------------------------------------------------------------------- */

function sanitizeCategories(rawList) {
  const seen = new Set();
  const result = [];
  const source = Array.isArray(rawList) && rawList.length > 0 ? rawList : DEFAULT_CATEGORIES;

  source.forEach((cat) => {
    const label = String(cat ?? '').trim();
    const norm = normalizeText(label);
    if (label && !seen.has(norm)) {
      seen.add(norm);
      result.push(label);
    }
  });

  if (!seen.has(normalizeText(PROTECTED_CATEGORY))) {
    result.push(PROTECTED_CATEGORY);
  }
  return result;
}

export function sanitizeConfig(rawConfig) {
  const def = createDefaultConfig();
  const src = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const parsedRate = parseLocaleNumber(src.rate);
  const parsedCounter = parseInt(src.receiptCounter, 10);
  const parsedThreshold = parseLocaleNumber(src.lowStockThreshold);

  return {
    schemaVersion: SCHEMA_VERSION,
    bizName: String(src.bizName ?? def.bizName).trim() || def.bizName,
    bizType: String(src.bizType ?? def.bizType).trim() || def.bizType,
    rif: String(src.rif ?? '').trim(),
    phone: String(src.phone ?? '').trim(),
    address: String(src.address ?? '').trim(),
    city: String(src.city ?? '').trim(),
    email: String(src.email ?? '').trim(),
    cashier: String(src.cashier ?? def.cashier).trim() || def.cashier,
    receiptFooter: String(src.receiptFooter ?? def.receiptFooter).trim() || def.receiptFooter,
    logo: typeof src.logo === 'string' && src.logo.startsWith('data:image/') ? src.logo : '',
    rate: Number.isFinite(parsedRate) && parsedRate > 0 ? round2(parsedRate) : def.rate,
    theme: src.theme === 'light' ? 'light' : 'dark',
    categories: sanitizeCategories(src.categories),
    lowStockThreshold: Number.isFinite(parsedThreshold) && parsedThreshold >= 0 ? round3(parsedThreshold) : def.lowStockThreshold,
    receiptCounter: Number.isFinite(parsedCounter) && parsedCounter >= 1 ? parsedCounter : 1,
    autoCloseTime: /^\d{2}:\d{2}$/.test(String(src.autoCloseTime || '')) ? String(src.autoCloseTime) : def.autoCloseTime,
    autoCloseEnabled: Boolean(src.autoCloseEnabled),
    schedule: src.schedule && typeof src.schedule === 'object' && !Array.isArray(src.schedule) ? src.schedule : {},
    lastBackupAt: src.lastBackupAt ? String(src.lastBackupAt) : null
  };
}

export function sanitizeProduct(raw, validCategories = DEFAULT_CATEGORIES) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? '').trim();
  if (!name) return null;

  const cost = parseLocaleNumber(raw.cost);
  const price = parseLocaleNumber(raw.price);
  const stock = parseLocaleNumber(raw.stock);
  const rawCat = String(raw.category ?? '').trim();
  const matchedCat = validCategories.find((c) => normalizeText(c) === normalizeText(rawCat));

  const out = {
    id: raw.id != null && String(raw.id).trim() !== '' ? raw.id : generateId('PRD'),
    name,
    category: matchedCat || PROTECTED_CATEGORY,
    unit: raw.unit === 'kg' ? 'kg' : 'unidad',
    cost: Number.isFinite(cost) && cost >= 0 ? round2(cost) : 0,
    price: Number.isFinite(price) && price >= 0 ? round2(price) : 0,
    stock: Number.isFinite(stock) && stock >= 0 ? round3(stock) : 0
  };

  const rawMin = parseLocaleNumber(raw.lowStockMin);
  if (Number.isFinite(rawMin) && rawMin >= 0) {
    out.lowStockMin = round3(rawMin);
  }

  return out;
}

function sanitizeLedgerEntry(raw, fallbackRate) {
  if (!raw || typeof raw !== 'object') return null;
  const type = ALLOWED_LEDGER_TYPES.includes(raw.type) ? raw.type : 'fiado';
  const rate = parseLocaleNumber(raw.rate);
  const safeRate = Number.isFinite(rate) && rate > 0 ? round2(rate) : fallbackRate;
  const amountUsd = parseLocaleNumber(raw.amountUsd, { allowNegative: false });
  const safeUsd = Number.isFinite(amountUsd) ? round2(amountUsd) : 0;
  const nativeCurrency = raw.nativeCurrency === 'BS' ? 'BS' : 'USD';
  const nativeRaw = parseLocaleNumber(raw.nativeAmount, { allowNegative: false });
  const nativeAmount = Number.isFinite(nativeRaw)
    ? round2(nativeRaw)
    : nativeCurrency === 'BS'
      ? round2(safeUsd * safeRate)
      : safeUsd;
  const balanceRaw = parseLocaleNumber(raw.balanceAfter, { allowNegative: false });

  return {
    id: raw.id != null && String(raw.id).trim() !== '' ? raw.id : generateId('LDG'),
    movementId: raw.movementId != null ? raw.movementId : null,
    dateKey: raw.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey)
      ? raw.dateKey
      : parseDateStrToLocalKey(raw.dateStr),
    time: raw.time && /^\d{2}:\d{2}/.test(String(raw.time)) ? String(raw.time).slice(0, 5) : '00:00',
    type,
    amountUsd: safeUsd,
    nativeCurrency,
    nativeAmount,
    rate: safeRate,
    method: ALLOWED_METHODS.includes(raw.method) ? raw.method : 'efectivo_usd',
    refNum: String(raw.refNum ?? '').replace(/\D/g, ''),
    balanceAfter: Number.isFinite(balanceRaw) ? round2(balanceRaw) : 0,
    note: String(raw.note ?? '').trim()
  };
}

export function sanitizeClient(raw, fallbackRate = 50) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name ?? '').trim();
  if (!name) return null;

  const debtRaw = parseLocaleNumber(raw.debt);
  const debt = Number.isFinite(debtRaw) && debtRaw >= 0 ? round2(debtRaw) : 0;
  const ledger = Array.isArray(raw.ledger)
    ? raw.ledger.map((e) => sanitizeLedgerEntry(e, fallbackRate)).filter(Boolean)
    : [];

  // Migración v2 → v3: si hay saldo previo sin ledger, crear asiento inicial trazable
  if (debt > 0 && ledger.length === 0) {
    ledger.push({
      id: generateId('LDG'),
      movementId: null,
      dateKey: getLocalDateKey(),
      time: getLocalTimeStr(),
      type: 'fiado',
      amountUsd: debt,
      nativeCurrency: 'USD',
      nativeAmount: debt,
      rate: fallbackRate > 0 ? fallbackRate : 1,
      method: 'efectivo_usd',
      refNum: '',
      balanceAfter: debt,
      note: 'Saldo migrado desde v2'
    });
  }

  return {
    id: raw.id != null && String(raw.id).trim() !== '' ? raw.id : generateId('CLI'),
    name,
    phone: String(raw.phone ?? '').trim(),
    debt,
    ledger
  };
}

function findProductCost(products, id, name) {
  if (!Array.isArray(products)) return 0;
  if (id != null) {
    const byId = products.find((p) => String(p.id) === String(id));
    if (byId) return round2(Number(byId.cost) || 0);
  }
  const norm = normalizeText(name);
  if (norm) {
    const byName = products.find((p) => normalizeText(p.name) === norm);
    if (byName) return round2(Number(byName.cost) || 0);
  }
  return 0;
}

function sanitizeBreakdown(rawBreakdown) {
  if (!rawBreakdown || typeof rawBreakdown !== 'object') return null;
  const readSigned = (v) => {
    const n = parseLocaleNumber(v, { allowNegative: true });
    return Number.isFinite(n) ? round2(n) : 0;
  };
  const out = {
    efUsd: readSigned(rawBreakdown.efUsd),
    efBs: readSigned(rawBreakdown.efBs),
    pmBs: readSigned(rawBreakdown.pmBs),
    puntoBs: readSigned(rawBreakdown.puntoBs),
    fiadoUsd: Math.max(0, readSigned(rawBreakdown.fiadoUsd))
  };
  if (typeof rawBreakdown.clientBalanceAfter === 'number' && Number.isFinite(rawBreakdown.clientBalanceAfter)) {
    out.clientBalanceAfter = round2(Math.max(0, rawBreakdown.clientBalanceAfter));
  }
  return out;
}

function sanitizeChangeInfo(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const changeMethod = ALLOWED_CHANGE_METHODS.includes(raw.changeMethod) ? raw.changeMethod : 'misma';
  const changeAmt = parseLocaleNumber(raw.changeAmount);
  const info = {
    changeMethod,
    changeAmount: Number.isFinite(changeAmt) && changeAmt >= 0 ? round2(changeAmt) : 0,
    changeCurrency: raw.changeCurrency === 'BS' ? 'BS' : 'USD'
  };
  const recUsd = parseLocaleNumber(raw.receivedUsd);
  const recBs = parseLocaleNumber(raw.receivedBs);
  if (Number.isFinite(recUsd) && recUsd > 0) info.receivedUsd = round2(recUsd);
  if (Number.isFinite(recBs) && recBs > 0) info.receivedBs = round2(recBs);
  if (raw.changePmRef) info.changePmRef = String(raw.changePmRef).replace(/\D/g, '');
  return info;
}

export function sanitizeMovement(raw, fallbackRate = 50, products = []) {
  if (!raw || typeof raw !== 'object') return null;

  const id = raw.id != null && String(raw.id).trim() !== '' ? raw.id : generateId('MOV');
  const receiptNo = raw.receiptNo
    ? String(raw.receiptNo).trim()
    : String(id).replace(/\D/g, '').slice(-6).padStart(6, '0');
  const type = ALLOWED_MOV_TYPES.includes(raw.type) ? raw.type : 'venta';
  const method = ALLOWED_METHODS.includes(raw.method) ? raw.method : 'efectivo_usd';
  const rateRaw = parseLocaleNumber(raw.rate);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? round2(rateRaw) : (fallbackRate > 0 ? fallbackRate : 1);

  const dateKey = raw.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey)
    ? raw.dateKey
    : parseDateStrToLocalKey(raw.dateStr ?? raw.id);
  const time = raw.time && /^\d{1,2}:\d{2}/.test(String(raw.time))
    ? String(raw.time).slice(0, 5).padStart(5, '0')
    : '00:00';

  const items = Array.isArray(raw.items)
    ? raw.items
        .map((it) => {
          if (!it || typeof it !== 'object') return null;
          const qtyRaw = parseLocaleNumber(it.qty);
          const qty = Number.isFinite(qtyRaw) && qtyRaw > 0 ? round3(qtyRaw) : 0;
          const subRaw = parseLocaleNumber(it.subtotalUsd);
          const priceRaw = parseLocaleNumber(it.unitPriceUsd);
          const unitPriceUsd = Number.isFinite(priceRaw) && priceRaw >= 0
            ? round2(priceRaw)
            : qty > 0 && Number.isFinite(subRaw)
              ? round2(Math.max(0, subRaw / qty))
              : 0;
          const costRaw = parseLocaleNumber(it.unitCostUsd);
          const profitRaw = parseLocaleNumber(it.profitUsd);
          let unitCostUsd = 0;
          if (Number.isFinite(costRaw) && costRaw >= 0) {
            unitCostUsd = round2(costRaw);
          } else if (qty > 0 && Number.isFinite(profitRaw)) {
            unitCostUsd = round2(Math.max(0, unitPriceUsd - profitRaw / qty));
          } else {
            unitCostUsd = findProductCost(products, it.id, it.name);
          }
          return {
            id: it.id != null ? it.id : null,
            name: String(it.name ?? 'Producto').trim() || 'Producto',
            unit: it.unit === 'kg' ? 'kg' : 'unidad',
            qty,
            unitPriceUsd,
            unitCostUsd
          };
        })
        .filter(Boolean)
    : [];

 const legacyAmountUsd = parseLocaleNumber(raw.amountUsd ?? raw.baseAmountUsd);
  const computedItemsTotal = items.length > 0
    ? round2(items.reduce((acc, it) => acc + getItemSubtotalUsd(it), 0))
    : 0;
  const effectiveAmountUsd = items.length > 0
    ? computedItemsTotal
    : (Number.isFinite(legacyAmountUsd) && legacyAmountUsd >= 0 ? round2(legacyAmountUsd) : 0);

  const legacyAmountBsRaw = parseLocaleNumber(raw.amountBs);
  const effectiveAmountBs = Number.isFinite(legacyAmountBsRaw) && legacyAmountBsRaw >= 0
    ? round2(legacyAmountBsRaw)
    : round2(effectiveAmountUsd * rate);

  let note = String(raw.note ?? '').trim();
  let breakdown = sanitizeBreakdown(raw.breakdown);

  if (!breakdown) {
    if (type === 'fiado') {
      breakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: 0, fiadoUsd: effectiveAmountUsd };
    } else if (method === 'efectivo_bs') {
      breakdown = { efUsd: 0, efBs: effectiveAmountBs, pmBs: 0, puntoBs: 0, fiadoUsd: 0 };
    } else if (method === 'pagomovil') {
      breakdown = { efUsd: 0, efBs: 0, pmBs: effectiveAmountBs, puntoBs: 0, fiadoUsd: 0 };
    } else if (method === 'punto') {
      breakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: effectiveAmountBs, fiadoUsd: 0 };
    } else {
      breakdown = { efUsd: effectiveAmountUsd, efBs: 0, pmBs: 0, puntoBs: 0, fiadoUsd: 0 };
      if (method === 'mixto' && !note) {
        note = 'Migrado sin desglose';
      }
    }
  }

  const out = {
    id,
    receiptNo,
    dateKey,
    time,
    status: raw.status === 'voided' ? 'voided' : 'active',
    type,
    method,
    customerName: String(raw.customerName ?? 'Consumidor Final').trim() || 'Consumidor Final',
    customerPhone: String(raw.customerPhone ?? '').trim(),
    refNum: String(raw.refNum ?? '').replace(/\D/g, ''),
    rate,
    items,
    breakdown
  };

  if (items.length === 0) {
    out.baseAmountUsd = effectiveAmountUsd;
  }
  if (raw.clientId != null) {
    out.clientId = raw.clientId;
  }
  const changeInfo = sanitizeChangeInfo(raw.changeInfo);
  if (changeInfo) {
    out.changeInfo = changeInfo;
  }
  if (note) {
    out.note = note;
  }
  if (out.status === 'voided') {
    out.voidReason = String(raw.voidReason ?? '').trim();
    out.voidedAt = raw.voidedAt ? String(raw.voidedAt) : '';
  }

  return out;
}

export function sanitizeClosure(raw, fallbackRate = 50) {
  if (!raw || typeof raw !== 'object') return null;

  const rateRaw = parseLocaleNumber(raw.rateAtClose ?? raw.rate);
  const rateAtClose = Number.isFinite(rateRaw) && rateRaw > 0 ? round2(rateRaw) : fallbackRate;
  const dateKey = raw.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(raw.dateKey)
    ? raw.dateKey
    : parseDateStrToLocalKey(raw.date ?? raw.closedAt ?? raw.id);
  const obs = String(raw.obs ?? '').trim();
  const isAutomatic = typeof raw.isAutomatic === 'boolean'
    ? raw.isAutomatic
    : obs.toLowerCase().includes('automático') || obs.toLowerCase().includes('automatico');

  const rawSummary = raw.summary && typeof raw.summary === 'object' ? raw.summary : {};
  const sysPmBs = round2(parseLocaleNumber(rawSummary.sysPmBs, { allowNegative: true }) || 0);
  const sysPmInBs = Number.isFinite(parseLocaleNumber(rawSummary.sysPmInBs))
    ? round2(parseLocaleNumber(rawSummary.sysPmInBs))
    : Math.max(0, sysPmBs);
  const sysPmOutBs = Number.isFinite(parseLocaleNumber(rawSummary.sysPmOutBs))
    ? round2(parseLocaleNumber(rawSummary.sysPmOutBs))
    : (sysPmBs < 0 ? Math.abs(sysPmBs) : 0);

  const summary = {
    sysEfUsd: round2(parseLocaleNumber(rawSummary.sysEfUsd, { allowNegative: true }) || 0),
    sysEfBs: round2(parseLocaleNumber(rawSummary.sysEfBs, { allowNegative: true }) || 0),
    sysPuntoBs: round2(parseLocaleNumber(rawSummary.sysPuntoBs, { allowNegative: true }) || 0),
    sysPmBs,
    sysPmInBs,
    sysPmOutBs,
    sysFiadoUsd: round2(Math.max(0, parseLocaleNumber(rawSummary.sysFiadoUsd) || 0)),
    pmInItems: Array.isArray(rawSummary.pmInItems)
      ? rawSummary.pmInItems
      : (Array.isArray(rawSummary.pmItems) ? rawSummary.pmItems : []),
    pmOutItems: Array.isArray(rawSummary.pmOutItems) ? rawSummary.pmOutItems : []
  };

  let countedBreakdown = null;
  if (raw.countedBreakdown && typeof raw.countedBreakdown === 'object') {
    countedBreakdown = {
      efUsd: round2(parseLocaleNumber(raw.countedBreakdown.efUsd, { allowNegative: true }) || 0),
      efBs: round2(parseLocaleNumber(raw.countedBreakdown.efBs, { allowNegative: true }) || 0),
      puntoBs: round2(parseLocaleNumber(raw.countedBreakdown.puntoBs, { allowNegative: true }) || 0),
      pmBs: round2(parseLocaleNumber(raw.countedBreakdown.pmBs, { allowNegative: true }) || 0)
    };
  }

  const reconciled = typeof raw.reconciled === 'boolean' ? raw.reconciled : Boolean(countedBreakdown);
  if (!reconciled) {
    countedBreakdown = null;
  }

  let diffs = null;
  if (reconciled && countedBreakdown) {
    diffs = {
      efUsd: round2(countedBreakdown.efUsd - summary.sysEfUsd),
      efBs: round2(countedBreakdown.efBs - summary.sysEfBs),
      puntoBs: round2(countedBreakdown.puntoBs - summary.sysPuntoBs),
      pmBs: round2(countedBreakdown.pmBs - summary.sysPmBs)
    };
  }

  return {
    id: raw.id != null && String(raw.id).trim() !== '' ? raw.id : generateId('CLS'),
    dateKey,
    closedAt: String(raw.closedAt ?? raw.date ?? `${dateKey} 00:00`),
    reconciledAt: raw.reconciledAt ? String(raw.reconciledAt) : null,
    cashier: String(raw.cashier ?? 'Principal').trim() || 'Principal',
    rateAtClose,
    isAutomatic,
    reconciled,
    summary,
    countedBreakdown,
    diffs,
    productSummary: Array.isArray(raw.productSummary) ? raw.productSummary : [],
    obs
  };
}

/**
- Migra un objeto de base de datos v2 (o parcial v3) a un esquema v3.1 completo y validado.
 */
export function migrateV2ToV3(rawObj) {
  const src = rawObj && typeof rawObj === 'object' ? rawObj : {};
  const config = sanitizeConfig(src.config);
  const products = Array.isArray(src.products)
    ? src.products.map((p) => sanitizeProduct(p, config.categories)).filter(Boolean)
    : [];
  const clients = Array.isArray(src.clients)
    ? src.clients.map((c) => sanitizeClient(c, config.rate)).filter(Boolean)
    : [];
  const rawMovements = Array.isArray(src.movements) ? src.movements : [];

  // Calcular maxReceipt solo sobre receiptNo explícitos para evitar saltos por dígitos de Date.now()
  let maxExplicitReceipt = 0;
  rawMovements.forEach((rm) => {
    if (rm && rm.receiptNo != null && /^\d+$/.test(String(rm.receiptNo).trim())) {
      const n = parseInt(String(rm.receiptNo).trim(), 10);
      if (Number.isFinite(n) && n > maxExplicitReceipt) maxExplicitReceipt = n;
    }
  });
  let nextCounter = Math.max(config.receiptCounter, maxExplicitReceipt + 1);

  const movements = rawMovements
    .map((m) => {
      const hasExplicit = m && m.receiptNo != null && String(m.receiptNo).trim() !== '';
      const sanitized = sanitizeMovement(m, config.rate, products);
      if (sanitized && !hasExplicit) {
        sanitized.receiptNo = formatReceiptNo(nextCounter++);
      }
      return sanitized;
    })
    .filter(Boolean);

  config.receiptCounter = nextCounter;

  const closureHistory = Array.isArray(src.closureHistory)
    ? src.closureHistory.map((h) => sanitizeClosure(h, config.rate)).filter(Boolean)
    : [];

  return {
    config,
    products,
    clients,
    movements,
    closureHistory
  };
}

/* -------------------------------------------------------------------------- */
/* Carga, guardado y gestión de copia v2                                      */
/* -------------------------------------------------------------------------- */

export function hasLegacyV2Backup() {
  return readStorage(DB_KEY_V2) !== null;
}

export function removeLegacyV2Backup() {
  removeStorage(DB_KEY_V2);
}

export function getLegacyV2Raw() {
  return readStorage(DB_KEY_V2);
}

export function loadDB() {
  cleanupOldAutoWarnKeys();

  const rawV3 = readStorage(DB_KEY_V3);
  if (rawV3) {
    try {
      const parsed = JSON.parse(rawV3);
      return {
        db: migrateV2ToV3(parsed),
        migratedFromV2: false,
        hasLegacyV2: hasLegacyV2Backup()
      };
    } catch (_) {
      // Si v3 estuviera corrupto, intentamos recuperar desde v2
    }
  }

  const rawV2 = readStorage(DB_KEY_V2);
  if (rawV2) {
    try {
      const parsedV2 = JSON.parse(rawV2);
      const migrated = migrateV2ToV3(parsedV2);
      // Persistimos v3 conservando v2 temporalmente hasta que el usuario confirme/exporte
      writeStorage(DB_KEY_V3, JSON.stringify(migrated));
      return {
        db: migrated,
        migratedFromV2: true,
        hasLegacyV2: true
      };
    } catch (_) {
      // fallback a DB vacía
    }
  }

  return {
    db: createDefaultDB(),
    migratedFromV2: false,
    hasLegacyV2: false
  };
}

export function saveDB(db) {
  const payload = JSON.stringify(db);
  const res = writeStorage(DB_KEY_V3, payload);
  const usage = estimateStorageUsage();
  return {
    ok: res.ok,
    error: res.error || null,
    usage
  };
}

export function loadUserProfile() {
  const raw = readStorage(PROFILE_KEY);
  if (!raw) return createDefaultProfile();
  try {
    const parsed = JSON.parse(raw);
    return Object.assign(createDefaultProfile(), parsed && typeof parsed === 'object' ? parsed : {});
  } catch (_) {
    return createDefaultProfile();
  }
}

export function saveUserProfile(profile) {
  return writeStorage(PROFILE_KEY, JSON.stringify(Object.assign(createDefaultProfile(), profile || {})));
}

/* -------------------------------------------------------------------------- */
/* Respaldo y restauración JSON                                               */
/* -------------------------------------------------------------------------- */

export function buildBackupPayload(db, { includeProfile = false, profile = null } = {}) {
  const payload = {
    app: 'PagaYApp POS',
    schemaVersion: SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    data: db
  };
  if (includeProfile && profile) {
    payload.profile = profile;
  }
  return payload;
}

/**
- Valida, migra y sanea un respaldo JSON (v3 o v2) sin mutar el estado actual.
- Por defecto NO sobreescribe el perfil del usuario salvo que el llamador decida aplicarlo.
 */
export function parseAndValidateBackup(rawJsonText) {
  let parsed;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (_) {
    return { ok: false, error: 'El archivo no contiene un JSON válido.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'Estructura de respaldo inválida.' };
  }

  const isV3Envelope = parsed.data && typeof parsed.data === 'object' && parsed.data.config;
  const candidate = isV3Envelope ? parsed.data : parsed;

  if (!candidate.config || !Array.isArray(candidate.products)) {
    return { ok: false, error: 'El archivo no corresponde a un respaldo de PagaYApp POS.' };
  }

  const sourceVersion = Number(parsed.schemaVersion || candidate.config.schemaVersion || 2);
  const sanitizedDb = migrateV2ToV3(candidate);

  let sanitizedProfile = null;
  if (parsed.profile && typeof parsed.profile === 'object' && parsed.profile.id) {
    sanitizedProfile = Object.assign(createDefaultProfile(), parsed.profile);
  }

  return {
    ok: true,
    db: sanitizedDb,
    profile: sanitizedProfile,
    sourceVersion
  };
}