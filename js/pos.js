/**
- PagaYApp POS — Punto de Venta, Cobro Reutilizable, Vuelto Cruzado, Anulación y Recibos (v3.1)
 *
- Exports puros reutilizables (incluye Fase 5 `clients.js` y tests Node):
- - getNativeCurrencyForMethod / validateSinglePayment / buildSinglePaymentBreakdown
- - computeCashSaleBreakdown / computeMixedPaymentBreakdown / computeFiadoSaleBreakdown
- - executeSaleInDb / voidMovementInDb
- - buildReceiptText / renderReceiptHtml / renderReceiptToPngBlob
 */

import {
  MONEY_EPS,
  QTY_EPS,
  escapeHtml,
  formatBs,
  formatQty,
  formatUsd,
  generateId,
  getLocalDateKey,
  getLocalDateTimeStr,
  getLocalTimeStr,
  isMoneyCovered,
  normalizeText,
  parseLocaleNumber,
  round2,
  round3,
  validatePaymentRef
} from './utils.js';
import {
  getItemSubtotalUsd,
  getMovementPaymentLabel,
  getMovementTotalBs,
  getMovementTotalUsd,
  getNextReceiptNumber
} from './state.js';
import {
  closeModal,
  openModal,
  shareTextNativeOrCopy,
  showToast,
  uiIcon
} from './ui.js';

/* -------------------------------------------------------------------------- */
/* Lógica pura de cobro reutilizable (Ventas, Fiado inicial y Abonos)         */
/* -------------------------------------------------------------------------- */

export function getNativeCurrencyForMethod(method) {
  return method === 'efectivo_usd' ? 'USD' : 'BS';
}

export function computePaymentUsdEquivalent({ amount, currency, rate }) {
  const safeRate = Number(rate) > 0 ? Number(rate) : 1;
  const val = Number(amount) || 0;
  if (currency === 'BS') return round2(val / safeRate);
  return round2(val);
}

/**
- Valida un pago simple (reutilizable en abono inicial de fiado y abonos de clientes).
 */
export function validateSinglePayment({
  method,
  amountRaw,
  inputCurrency,
  refRaw = '',
  rate,
  required = true
}) {
  const safeRate = Number(rate) > 0 ? Number(rate) : 1;
  const safeMethod = ['efectivo_usd', 'efectivo_bs', 'pagomovil', 'punto'].includes(method)
    ? method
    : 'efectivo_usd';
  const nativeCurrency = inputCurrency === 'BS' || inputCurrency === 'USD'
    ? inputCurrency
    : getNativeCurrencyForMethod(safeMethod);

  const str = String(amountRaw ?? '').trim();
  if (str === '') {
    if (required) {
      return { ok: false, error: 'Ingresa un monto válido mayor a 0.' };
    }
    return {
      ok: true,
      method: safeMethod,
      inputCurrency: nativeCurrency,
      nativeAmount: 0,
      amountUsd: 0,
      amountBs: 0,
      refNum: ''
    };
  }

  const parsed = parseLocaleNumber(str);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, error: 'Ingresa un monto numérico válido.' };
  }
  if (required && parsed <= 0) {
    return { ok: false, error: 'El monto debe ser mayor a 0.' };
  }

  const nativeAmount = round2(parsed);
  const amountUsd = nativeCurrency === 'BS' ? round2(nativeAmount / safeRate) : nativeAmount;
  const amountBs = nativeCurrency === 'USD' ? round2(nativeAmount * safeRate) : nativeAmount;

  let refNum = '';
  if (safeMethod === 'pagomovil' && nativeAmount > 0) {
    const refCheck = validatePaymentRef(refRaw);
    if (!refCheck.valid) {
      return { ok: false, error: 'Ingresa al menos los últimos 4 dígitos de referencia de Pago Móvil.' };
    }
    refNum = refCheck.digits;
  }

  return {
    ok: true,
    method: safeMethod,
    inputCurrency: nativeCurrency,
    nativeAmount,
    amountUsd,
    amountBs,
    refNum
  };
}

/**
- Construye el breakdown en moneda nativa para un pago simple validado.
 */
export function buildSinglePaymentBreakdown(payment) {
  const breakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: 0, fiadoUsd: 0 };
  if (!payment || payment.amountUsd <= 0) return breakdown;
  if (payment.method === 'efectivo_usd') breakdown.efUsd = round2(payment.amountUsd);
  else if (payment.method === 'efectivo_bs') breakdown.efBs = round2(payment.amountBs);
  else if (payment.method === 'pagomovil') breakdown.pmBs = round2(payment.amountBs);
  else if (payment.method === 'punto') breakdown.puntoBs = round2(payment.amountBs);
  return breakdown;
}
/**
- Calcula breakdown neto en caja + vuelto en misma moneda o cruzado ($ ↔ Bs / Pago Móvil).
 */
export function computeCashSaleBreakdown({
  totalUsd,
  rate,
  paymentMethod,
  receivedRaw = '',
  changeMethod = 'misma',
  changePmRefRaw = ''
}) {
  const safeRate = Number(rate) > 0 ? Number(rate) : 1;
  const safeTotalUsd = round2(totalUsd);
  const totalBs = round2(safeTotalUsd * safeRate);
  const isUsd = paymentMethod === 'efectivo_usd';
  const targetNative = isUsd ? safeTotalUsd : totalBs;

  const breakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: 0, fiadoUsd: 0 };
  if (isUsd) breakdown.efUsd = safeTotalUsd;
  else breakdown.efBs = totalBs;

  const recStr = String(receivedRaw ?? '').trim();
  if (recStr === '') {
    return { ok: true, breakdown, changeInfo: undefined };
  }

  const received = parseLocaleNumber(recStr);
  if (!Number.isFinite(received) || received < 0) {
    return { ok: false, error: 'El monto recibido no es válido.' };
  }
  const safeReceived = round2(received);
  if (safeReceived + MONEY_EPS < targetNative) {
    const label = isUsd ? formatUsd(targetNative) : formatBs(targetNative);
    return { ok: false, error: `El monto recibido no cubre el total (${label}).` };
  }

  const diffNative = round2(Math.max(0, safeReceived - targetNative));
  if (diffNative <= MONEY_EPS) {
    const changeInfo = isUsd
      ? { receivedUsd: safeReceived, changeMethod: 'misma', changeAmount: 0, changeCurrency: 'USD' }
      : { receivedBs: safeReceived, changeMethod: 'misma', changeAmount: 0, changeCurrency: 'BS' };
    return { ok: true, breakdown, changeInfo };
  }

  // Normaliza: elegir la misma moneda equivale a 'misma'
  const effectiveChangeMethod =
    changeMethod === 'misma' || changeMethod === paymentMethod
      ? 'misma'
      : ['efectivo_usd', 'efectivo_bs', 'pagomovil'].includes(changeMethod)
        ? changeMethod
        : 'misma';

  if (effectiveChangeMethod === 'misma') {
    // Neto en caja: breakdown se queda en el total exacto de la venta
    const changeInfo = isUsd
      ? { receivedUsd: safeReceived, changeMethod: 'misma', changeAmount: diffNative, changeCurrency: 'USD' }
      : { receivedBs: safeReceived, changeMethod: 'misma', changeAmount: diffNative, changeCurrency: 'BS' };
    return { ok: true, breakdown, changeInfo };
  }

  // Vuelto cruzado: suma bruto recibido y resta vuelto en la moneda entregada
  const changeCurrency = getNativeCurrencyForMethod(effectiveChangeMethod);
  const diffUsd = isUsd ? diffNative : diffNative / safeRate;
  const changeAmount = changeCurrency === 'USD'
    ? round2(diffUsd)
    : round2(diffUsd * safeRate);

  const crossedBreakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: 0, fiadoUsd: 0 };
  if (isUsd) crossedBreakdown.efUsd = safeReceived;
  else crossedBreakdown.efBs = safeReceived;

  let changePmRef = '';
  if (effectiveChangeMethod === 'pagomovil') {
    const refStr = String(changePmRefRaw ?? '').trim();
    if (refStr) {
      const refCheck = validatePaymentRef(refStr);
      if (!refCheck.valid) {
        return { ok: false, error: 'La referencia de Pago Móvil del vuelto debe tener al menos 4 dígitos.' };
      }
      changePmRef = refCheck.digits;
    }
    crossedBreakdown.pmBs = round2(-changeAmount);
  } else if (effectiveChangeMethod === 'efectivo_bs') {
    crossedBreakdown.efBs = round2(-changeAmount);
  } else {
    crossedBreakdown.efUsd = round2(-changeAmount);
  }

  const changeInfo = {
    changeMethod: effectiveChangeMethod,
    changeAmount,
    changeCurrency
  };
  if (isUsd) changeInfo.receivedUsd = safeReceived;
  else changeInfo.receivedBs = safeReceived;
  if (changePmRef) changeInfo.changePmRef = changePmRef;

  return { ok: true, breakdown: crossedBreakdown, changeInfo };
}

/**
- Calcula pago mixto con tolerancia MONEY_EPS = 0.01 y vuelto neto en efectivo cuando aplica.
 */
export function computeMixedPaymentBreakdown({
  totalUsd,
  rate,
  efUsdRaw = '',
  efBsRaw = '',
  pmBsRaw = '',
  puntoBsRaw = '',
  pmRefRaw = ''
}) {
  const safeRate = Number(rate) > 0 ? Number(rate) : 1;
  const safeTotalUsd = round2(totalUsd);

  const readField = (raw, label) => {
    const s = String(raw ?? '').trim();
    if (!s) return { ok: true, val: 0 };
    const n = parseLocaleNumber(s);
    if (!Number.isFinite(n) || n < 0) return { ok: false, error: `Valor inválido en ${label}.` };
    return { ok: true, val: round2(n) };
  };

  const fUsd = readField(efUsdRaw, 'Divisas ($)');
  const fBs = readField(efBsRaw, 'Efectivo (Bs)');
  const fPm = readField(pmBsRaw, 'Pago Móvil (Bs)');
  const fPt = readField(puntoBsRaw, 'Punto (Bs)');
  const firstErr = [fUsd, fBs, fPm, fPt].find((x) => !x.ok);
  if (firstErr) return { ok: false, error: firstErr.error };

  const efUsd = fUsd.val;
  const efBs = fBs.val;
  const pmBs = fPm.val;
  const puntoBs = fPt.val;

  const paidUsdRaw = efUsd + (efBs + pmBs + puntoBs) / safeRate;
  const paidUsd = round2(paidUsdRaw);
  const diffUsd = round2(paidUsd - safeTotalUsd);

  if (!isMoneyCovered(paidUsd, safeTotalUsd)) {
    const missingUsd = round2(Math.abs(diffUsd));
    return {
      ok: false,
      error: `Faltan ${formatUsd(missingUsd)} (${formatBs(round2(missingUsd * safeRate))}) para cubrir el total.`,
      paidUsd,
      diffUsd
    };
  }

  let refNum = '';
  if (pmBs > 0) {
    const refCheck = validatePaymentRef(pmRefRaw);
    if (!refCheck.valid) {
      return { ok: false, error: 'Ingresa al menos los últimos 4 dígitos de referencia de Pago Móvil.' };
    }
    refNum = refCheck.digits;
  }

  const breakdown = { efUsd, efBs, pmBs, puntoBs, fiadoUsd: 0 };
  let changeInfo;

  if (diffUsd > MONEY_EPS) {
    const diffBs = round2(diffUsd * safeRate);
    // Mantiene neto en caja cuando el efectivo recibido cubre el vuelto
    if (efUsd >= diffUsd) {
      breakdown.efUsd = round2(efUsd - diffUsd);
      changeInfo = { changeMethod: 'efectivo_usd', changeAmount: diffUsd, changeCurrency: 'USD' };
    } else if (efBs >= diffBs) {
      breakdown.efBs = round2(efBs - diffBs);
      changeInfo = { changeMethod: 'efectivo_bs', changeAmount: diffBs, changeCurrency: 'BS' };
    } else {
      changeInfo = { changeMethod: 'misma', changeAmount: diffUsd, changeCurrency: 'USD' };
    }
  }

  return { ok: true, breakdown, refNum, paidUsd, diffUsd, changeInfo };
}

/**
- Calcula breakdown de venta fiada reutilizando validateSinglePayment() para el abono inicial.
 */
export function computeFiadoSaleBreakdown({
  totalUsd,
  rate,
  initMethod = 'efectivo_usd',
  initAmountRaw = '',
  initRefRaw = ''
}) {
  const safeTotalUsd = round2(totalUsd);
  const initRes = validateSinglePayment({
    method: initMethod,
    amountRaw: initAmountRaw,
    inputCurrency: getNativeCurrencyForMethod(initMethod),
    refRaw: initRefRaw,
    rate,
    required: false
  });
  if (!initRes.ok) return initRes;

  if (initRes.amountUsd > safeTotalUsd + MONEY_EPS) {
    return {
      ok: false,
      error: `El abono inicial (${formatUsd(initRes.amountUsd)}) supera el total de la venta (${formatUsd(safeTotalUsd)}).`
    };
  }

  const initialPayUsd = round2(Math.min(safeTotalUsd, initRes.amountUsd));
  const debtAdded = round2(Math.max(0, safeTotalUsd - initialPayUsd));
  const breakdown = buildSinglePaymentBreakdown(initRes);
  breakdown.fiadoUsd = debtAdded;

  return {
    ok: true,
    breakdown,
    initialPayment: initRes,
    initialPayUsd,
    debtAdded,
    refNum: initRes.refNum
  };
}

/* -------------------------------------------------------------------------- */
/* Ejecución atómica de venta y anulación total sobre db                      */
/* -------------------------------------------------------------------------- */

export function executeSaleInDb(db, {
  cartItems,
  customerName = '',
  customerPhone = '',
  paymentType = 'efectivo_usd',
  clientId = null,
  saleOptions = {},
  now = new Date()
}) {
  if (!Array.isArray(cartItems) || cartItems.length === 0) {
    return { ok: false, error: 'La cuenta está vacía.' };
  }

  const rate = Number(db.config.rate) > 0 ? Number(db.config.rate) : 1;

  // Revalidar stock y precios reales contra db.products
  const resolvedItems = [];
  for (const ci of cartItems) {
    const prod = db.products.find((p) => String(p.id) === String(ci.id));
    if (!prod) {
      return { ok: false, error: `"${ci.name}" ya no existe en el inventario.` };
    }
    const qty = round3(Number(ci.qty) || 0);
    if (qty <= 0) {
      return { ok: false, error: `Cantidad inválida para "${prod.name}".` };
    }
    if (qty > Number(prod.stock) + QTY_EPS) {
      return { ok: false, error: `Stock insuficiente para "${prod.name}" (${formatQty(prod.stock, prod.unit)} disp.).` };
    }
    resolvedItems.push({
      prod,
      item: {
        id: prod.id,
        name: prod.name,
        unit: prod.unit === 'kg' ? 'kg' : 'unidad',
        qty,
        unitPriceUsd: round2(prod.price),
        unitCostUsd: round2(prod.cost || 0)
      }
    });
  }

  const totalUsd = round2(resolvedItems.reduce((acc, x) => acc + getItemSubtotalUsd(x.item), 0));
  let finalCustomerName = String(customerName || '').trim() || 'Consumidor Final';
  let finalCustomerPhone = String(customerPhone || '').trim();
  let finalClientId = null;
  let breakdown;
  let refNum = '';
  let changeInfo;
  let fiadoClient = null;
  let fiadoCalc = null;

  if (paymentType === 'fiado') {
    fiadoClient = db.clients.find((c) => String(c.id) === String(clientId));
    if (!fiadoClient) {
      return { ok: false, error: 'Selecciona o crea un cliente para anotar el fiado.' };
    }
    fiadoCalc = computeFiadoSaleBreakdown({
      totalUsd,
      rate,
      initMethod: saleOptions.initMethod || 'efectivo_usd',
      initAmountRaw: saleOptions.initAmountRaw || '',
      initRefRaw: saleOptions.initRefRaw || ''
    });
    if (!fiadoCalc.ok) return fiadoCalc;
    breakdown = fiadoCalc.breakdown;
    refNum = fiadoCalc.refNum;
    finalCustomerName = fiadoClient.name;
    finalCustomerPhone = fiadoClient.phone || '';
    finalClientId = fiadoClient.id;
  } else if (paymentType === 'mixto') {
    const mix = computeMixedPaymentBreakdown({
      totalUsd,
      rate,
      efUsdRaw: saleOptions.efUsdRaw,
      efBsRaw: saleOptions.efBsRaw,
      pmBsRaw: saleOptions.pmBsRaw,
      puntoBsRaw: saleOptions.puntoBsRaw,
      pmRefRaw: saleOptions.pmRefRaw
    });
    if (!mix.ok) return mix;
    breakdown = mix.breakdown;
    refNum = mix.refNum;
    changeInfo = mix.changeInfo;
  } else if (paymentType === 'pagomovil') {
    const pm = validateSinglePayment({
      method: 'pagomovil',
      amountRaw: round2(totalUsd * rate).toFixed(2),
      inputCurrency: 'BS',
      refRaw: saleOptions.refRaw,
      rate,
      required: true
    });
    if (!pm.ok) return pm;
    breakdown = { efUsd: 0, efBs: 0, pmBs: round2(totalUsd * rate), puntoBs: 0, fiadoUsd: 0 };
    refNum = pm.refNum;
  } else if (paymentType === 'punto') {
    breakdown = { efUsd: 0, efBs: 0, pmBs: 0, puntoBs: round2(totalUsd * rate), fiadoUsd: 0 };
  } else {
    const cash = computeCashSaleBreakdown({
      totalUsd,
      rate,
      paymentMethod: paymentType === 'efectivo_bs' ? 'efectivo_bs' : 'efectivo_usd',
      receivedRaw: saleOptions.receivedRaw,
      changeMethod: saleOptions.changeMethod || 'misma',
      changePmRefRaw: saleOptions.changePmRefRaw || ''
    });
    if (!cash.ok) return cash;
    breakdown = cash.breakdown;
    changeInfo = cash.changeInfo;
  }

  // Aplicar cambios de stock y deuda
  resolvedItems.forEach(({ prod, item }) => {
    prod.stock = Math.max(0, round3(Number(prod.stock) - item.qty));
  });

  const movId = generateId('MOV');
  const receiptNo = getNextReceiptNumber(db);
  const dateKey = getLocalDateKey(now);
  const time = getLocalTimeStr(now);

  if (fiadoClient && fiadoCalc) {
    fiadoClient.debt = round2(Number(fiadoClient.debt || 0) + fiadoCalc.debtAdded);
    breakdown.clientBalanceAfter = fiadoClient.debt;
    if (!Array.isArray(fiadoClient.ledger)) fiadoClient.ledger = [];
    fiadoClient.ledger.unshift({
      id: generateId('LDG'),
      movementId: movId,
      dateKey,
      time,
      type: 'fiado',
      amountUsd: fiadoCalc.debtAdded,
      nativeCurrency: 'USD',
      nativeAmount: fiadoCalc.debtAdded,
      rate,
      method: fiadoCalc.initialPayUsd > 0 ? fiadoCalc.initialPayment.method : 'efectivo_usd',
      refNum,
      balanceAfter: fiadoClient.debt,
      note: fiadoCalc.initialPayUsd > 0
        ? `Venta #${receiptNo} (${formatUsd(totalUsd)} - Inicial ${formatUsd(fiadoCalc.initialPayUsd)})`
        : `Venta #${receiptNo} (${formatUsd(totalUsd)})`
    });
  }

  const movement = {
    id: movId,
    receiptNo,
    dateKey,
    time,
    status: 'active',
    type: paymentType === 'fiado' ? 'fiado' : 'venta',
    method: paymentType,
    customerName: finalCustomerName,
    customerPhone: finalCustomerPhone,
    refNum,
    rate,
    items: resolvedItems.map((x) => x.item),
    breakdown
  };
  if (finalClientId != null) movement.clientId = finalClientId;
  if (changeInfo) movement.changeInfo = changeInfo;

  db.movements.unshift(movement);
  return { ok: true, movement };
}

/**
- Anulación TOTAL de un movimiento del día:
- - No elimina el registro ni reutiliza receiptNo.
- - Restituye stock (si el producto aún existe) y ajusta deuda/ledger si es fiado o abono.
 */
export function voidMovementInDb(db, movementId, reason = '', now = new Date()) {
  const mov = (db.movements || []).find((m) => String(m.id) === String(movementId));
  if (!mov) return { ok: false, error: 'Movimiento no encontrado.' };
  if (mov.status === 'voided') return { ok: false, error: 'Este movimiento ya está anulado.' };

  const missingProducts = [];
  if (mov.type === 'venta' || mov.type === 'fiado') {
    (mov.items || []).forEach((it) => {
      const prod = db.products.find((p) => String(p.id) === String(it.id));
      if (prod) {
        prod.stock = round3(Number(prod.stock || 0) + Number(it.qty || 0));
      } else {
        missingProducts.push(it.name);
      }
    });
  }

  let clientAdjusted = false;
  const findClient = () => {
    if (mov.clientId != null) {
      return db.clients.find((c) => String(c.id) === String(mov.clientId)) || null;
    }
    const matches = db.clients.filter((c) => normalizeText(c.name) === normalizeText(mov.customerName));
    return matches.length === 1 ? matches[0] : null;
  };

  if (mov.type === 'fiado') {
    const client = findClient();
    const fiadoUsd = round2(Number(mov.breakdown?.fiadoUsd) || 0);
    if (client && fiadoUsd > 0) {
      client.debt = round2(Math.max(0, Number(client.debt || 0) - fiadoUsd));
      if (!Array.isArray(client.ledger)) client.ledger = [];
      client.ledger.unshift({
        id: generateId('LDG'),
        movementId: mov.id,
        dateKey: getLocalDateKey(now),
        time: getLocalTimeStr(now),
        type: 'anulacion',
        amountUsd: fiadoUsd,
        nativeCurrency: 'USD',
        nativeAmount: fiadoUsd,
        rate: mov.rate || db.config.rate || 1,
        method: mov.method,
        refNum: mov.refNum || '',
        balanceAfter: client.debt,
        note: `Anulación venta fiada #${mov.receiptNo}${reason ? `: ${String(reason).trim()}` : ''}`
      });
      clientAdjusted = true;
    }
  } else if (mov.type === 'abono') {
    const client = findClient();
    const abonoUsd = round2(Number(mov.baseAmountUsd) || getMovementTotalUsd(mov));
    if (client && abonoUsd > 0) {
      client.debt = round2(Number(client.debt || 0) + abonoUsd);
      if (!Array.isArray(client.ledger)) client.ledger = [];
      client.ledger.unshift({
        id: generateId('LDG'),
        movementId: mov.id,
        dateKey: getLocalDateKey(now),
        time: getLocalTimeStr(now),
        type: 'anulacion',
        amountUsd: abonoUsd,
        nativeCurrency: 'USD',
        nativeAmount: abonoUsd,
        rate: mov.rate || db.config.rate || 1,
        method: mov.method,
        refNum: mov.refNum || '',
        balanceAfter: client.debt,
        note: `Anulación abono #${mov.receiptNo}${reason ? `: ${String(reason).trim()}` : ''}`
      });
      clientAdjusted = true;
    }
  }

  mov.status = 'voided';
  mov.voidReason = String(reason || '').trim();
  mov.voidedAt = getLocalDateTimeStr(now);

  return { ok: true, movement: mov, missingProducts, clientAdjusted };
}

/* -------------------------------------------------------------------------- */
/* Recibos: Texto, HTML 58mm e Imagen PNG de 384 px (<canvas>)                */
/* -------------------------------------------------------------------------- */

function formatChangeInfoDisplay(ci) {
  if (!ci || !(Number(ci.changeAmount) > 0)) return '';
  const amt = ci.changeCurrency === 'BS' ? formatBs(ci.changeAmount) : formatUsd(ci.changeAmount);
  const labels = {
    misma: amt,
    efectivo_usd: `${amt} (Ef. USD)`,
    efectivo_bs: `${amt} (Ef. Bs)`,
    pagomovil: `${amt} (PM${ci.changePmRef ? ` #${ci.changePmRef}` : ''})`
  };
  return labels[ci.changeMethod] || amt;
}

export function buildReceiptText(mov, cfg) {
  const totalUsd = getMovementTotalUsd(mov);
  const totalBs = getMovementTotalBs(mov);
  const paymentLabel = getMovementPaymentLabel(mov);
  const isAbono = mov.type === 'abono';
  const title = isAbono ? 'RECIBO DE ABONO' : 'NOTA DE VENTA';
  const voidHeader = mov.status === 'voided' ? '⚠️ *COMPROBANTE ANULADO*\n' : '';

  const itemsText = Array.isArray(mov.items) && mov.items.length > 0
    ? mov.items
        .map((it) => `• ${it.unit === 'kg' ? `${(it.qty * 1000).toFixed(0)}g` : `${it.qty}x`} ${it.name}: ${formatUsd(getItemSubtotalUsd(it))}`)
        .join('\n')
    : `• ${mov.note || (isAbono ? 'Abono a cuenta' : 'Venta')}: ${formatUsd(totalUsd)}`;

  const changeStr = formatChangeInfoDisplay(mov.changeInfo);
  const balAfter = mov.breakdown && typeof mov.breakdown.clientBalanceAfter === 'number'
    ? `*Saldo cliente:* ${formatUsd(mov.breakdown.clientBalanceAfter)}\n`
    : '';
  const voidLine = mov.status === 'voided' && mov.voidReason
    ? `*Motivo anulación:* ${mov.voidReason}\n`
    : '';

  return (
    `${voidHeader}*${title} #${mov.receiptNo}*\n` +
    `*${cfg.bizName || 'Mi Negocio'}*\n` +
    `${cfg.rif ? `RIF/CI: ${cfg.rif}\n` : ''}` +
    `Fecha: ${mov.dateKey} ${mov.time}\n` +
    `Cliente: ${mov.customerName || 'Consumidor Final'}\n\n` +
    `*DETALLE:*\n${itemsText}\n\n` +
    `*Total USD:* ${formatUsd(totalUsd)}\n` +
    `*Total Bs:* ${formatBs(totalBs)} (Tasa ${(mov.rate || 1).toFixed(2)})\n` +
    `*Pago:* ${paymentLabel}\n` +
    `${changeStr ? `*Vuelto:* ${changeStr}\n` : ''}` +
    `${balAfter}${voidLine}\n_${cfg.receiptFooter || '¡Gracias por su compra!'}_`
  );
}

export function renderReceiptHtml(mov, cfg) {
  const totalUsd = getMovementTotalUsd(mov);
  const totalBs = getMovementTotalBs(mov);
  const isAbono = mov.type === 'abono';
  const paymentLabel = getMovementPaymentLabel(mov);
  const changeStr = formatChangeInfoDisplay(mov.changeInfo);
  const receivedStr = mov.changeInfo?.receivedUsd
    ? formatUsd(mov.changeInfo.receivedUsd)
    : mov.changeInfo?.receivedBs
      ? formatBs(mov.changeInfo.receivedBs)
      : '';

  const itemsHtml = Array.isArray(mov.items) && mov.items.length > 0
    ? mov.items.map((it) => `
      <div class="receipt-item">
        <div style="font-weight:700;">${escapeHtml(it.name)}</div>
        <div class="receipt-row">
          <span>${it.unit === 'kg' ? `${(it.qty * 1000).toFixed(0)}g (${it.qty.toFixed(3)} Kg)` : `${it.qty} unid.`} x ${formatUsd(it.unitPriceUsd)}</span>
          <strong>${formatUsd(getItemSubtotalUsd(it))}</strong>
        </div>
      </div>`).join('')
    : `
      <div class="receipt-item">
        <div style="font-weight:700;">${escapeHtml(mov.note || (isAbono ? 'Abono a cuenta' : 'Concepto'))}</div>
        <div class="receipt-row"><span>Monto</span><strong>${formatUsd(totalUsd)}</strong></div>
      </div>`;

  const logoHtml = cfg.logo ? `<img src="${escapeHtml(cfg.logo)}" class="receipt-logo" alt="Logo">` : '';
  const voidStamp = mov.status === 'voided'
    ? `<div class="receipt-void-stamp">*** ANULADO ***${mov.voidReason ? `<div style="font-size:10px; font-weight:600; margin-top:2px;">${escapeHtml(mov.voidReason)}</div>` : ''}</div>`
    : '';

  return `
    <div class="receipt-center">
      ${logoHtml}
      <div class="receipt-title">${escapeHtml(cfg.bizName || 'Mi Negocio')}</div>
      ${cfg.rif ? `<div>RIF/CI: ${escapeHtml(cfg.rif)}</div>` : ''}
      ${(cfg.address || cfg.city) ? `<div>${escapeHtml([cfg.address, cfg.city].filter(Boolean).join(', '))}</div>` : ''}
      ${cfg.phone ? `<div>Tel: +58 ${escapeHtml(cfg.phone)}</div>` : ''}
    </div>
    ${voidStamp}
    <div class="receipt-divider"></div>
    <div class="receipt-row">
      <strong>${isAbono ? 'RECIBO ABONO' : 'NOTA DE VENTA'}</strong>
      <strong>#${escapeHtml(mov.receiptNo)}</strong>
    </div>
    <div class="receipt-row">
      <span>Fecha: ${escapeHtml(mov.dateKey)}</span>
      <span>Hora: ${escapeHtml(mov.time)}</span>
    </div>
    <div class="receipt-row">
      <span>Cajero: ${escapeHtml(cfg.cashier || 'Principal')}</span>
      <span>Tasa: ${(mov.rate || 1).toFixed(2)} Bs</span>
    </div>
    <div class="receipt-row">
      <span>Cliente:</span>
      <span style="text-align:right; max-width:68%;">${escapeHtml(mov.customerName || 'Consumidor Final')}</span>
    </div>
    <div class="receipt-divider"></div>
    ${itemsHtml}
    <div class="receipt-divider"></div>
    <div class="receipt-row receipt-total"><span>TOTAL USD:</span><span>${formatUsd(totalUsd)}</span></div>
    <div class="receipt-row" style="font-weight:700;"><span>TOTAL BS:</span><span>${formatBs(totalBs)}</span></div>
    <div class="receipt-divider"></div>
    <div class="receipt-row"><span>Pago:</span><span style="text-align:right; max-width:68%;">${escapeHtml(paymentLabel)}</span></div>
    ${receivedStr ? `<div class="receipt-row"><span>Recibido:</span><span>${escapeHtml(receivedStr)}</span></div>` : ''}
    ${changeStr ? `<div class="receipt-row"><span>Vuelto:</span><span>${escapeHtml(changeStr)}</span></div>` : ''}
    ${mov.breakdown && typeof mov.breakdown.clientBalanceAfter === 'number'
      ? `<div class="receipt-row"><span>Saldo cliente:</span><strong>${formatUsd(mov.breakdown.clientBalanceAfter)}</strong></div>`
      : ''}
    <div class="receipt-divider"></div>
    <div class="receipt-center" style="font-size:10.5px;">
      <div>${escapeHtml(cfg.receiptFooter || '¡Gracias por su compra!')}</div>
      <div style="margin-top:3px;">PagaYApp POS</div>
    </div>
  `;
}

function wrapCanvasText(ctx, text, maxWidth) {
  const words = String(text || '').split(/\s+/);
  const lines = [];
  let line = '';
  words.forEach((word) => {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  });
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

/**
- Renderiza el recibo en un PNG blanco/negro nítido de exactamente 384 px de ancho
- (resolución nativa estándar de impresoras térmicas de 58 mm como Phomemo).
 */
export async function renderReceiptToPngBlob(mov, cfg) {
  const W = 384;
  const PAD = 18;
  const INNER_W = W - PAD * 2;
  const FONT = '"Courier New", Courier, monospace';

  const totalUsd = getMovementTotalUsd(mov);
  const totalBs = getMovementTotalBs(mov);
  const isAbono = mov.type === 'abono';
  const paymentLabel = getMovementPaymentLabel(mov);
  const changeStr = formatChangeInfoDisplay(mov.changeInfo);

  // Construimos lista de comandos de dibujo para medir la altura exacta antes de dibujar
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = 100;
  const measureCtx = canvas.getContext('2d');
  measureCtx.font = `15px ${FONT}`;

  const ops = [];
  let y = 22;

  const pushCenter = (text, font, lineH) => {
    measureCtx.font = font;
    wrapCanvasText(measureCtx, text, INNER_W).forEach((ln) => {
      ops.push({ kind: 'center', text: ln, font, y });
      y += lineH;
    });
  };
  const pushPair = (left, right, font, lineH) => {
    measureCtx.font = font;
    ops.push({ kind: 'pair', left, right, font, y });
    y += lineH;
  };
  const pushLeft = (text, font, lineH) => {
    measureCtx.font = font;
    wrapCanvasText(measureCtx, text, INNER_W).forEach((ln) => {
      ops.push({ kind: 'left', text: ln, font, y });
      y += lineH;
    });
  };
  const pushDivider = () => {
    ops.push({ kind: 'divider', y });
    y += 14;
  };

  pushCenter((cfg.bizName || 'MI NEGOCIO').toUpperCase(), `bold 19px ${FONT}`, 24);
  if (cfg.rif) pushCenter(`RIF/CI: ${cfg.rif}`, `14px ${FONT}`, 18);
  const addr = [cfg.address, cfg.city].filter(Boolean).join(', ');
  if (addr) pushCenter(addr, `13px ${FONT}`, 17);
  if (cfg.phone) pushCenter(`Tel: +58 ${cfg.phone}`, `13px ${FONT}`, 17);

  if (mov.status === 'voided') {
    y += 4;
    ops.push({ kind: 'voidBox', y, text: mov.voidReason || '' });
    y += mov.voidReason ? 52 : 34;
  }

  y += 4;
  pushDivider();
  pushPair(isAbono ? 'RECIBO ABONO' : 'NOTA DE VENTA', `#${mov.receiptNo}`, `bold 15px ${FONT}`, 20);
  pushPair(`Fecha: ${mov.dateKey}`, `Hora: ${mov.time}`, `13px ${FONT}`, 18);
  pushPair(`Cajero: ${cfg.cashier || 'Principal'}`, `Tasa: ${(mov.rate || 1).toFixed(2)}`, `13px ${FONT}`, 18);
  pushLeft(`Cliente: ${mov.customerName || 'Consumidor Final'}`, `13px ${FONT}`, 18);
  pushDivider();

  if (Array.isArray(mov.items) && mov.items.length > 0) {
    mov.items.forEach((it) => {
      pushLeft(it.name, `bold 14px ${FONT}`, 18);
      const qtyTxt = it.unit === 'kg'
        ? `${(it.qty * 1000).toFixed(0)}g (${it.qty.toFixed(3)}Kg) x ${formatUsd(it.unitPriceUsd)}`
        : `${it.qty} unid. x ${formatUsd(it.unitPriceUsd)}`;
      pushPair(qtyTxt, formatUsd(getItemSubtotalUsd(it)), `13px ${FONT}`, 19);
    });
  } else {
    pushPair(mov.note || (isAbono ? 'Abono a cuenta' : 'Concepto'), formatUsd(totalUsd), `bold 14px ${FONT}`, 20);
  }

  pushDivider();
  pushPair('TOTAL USD:', formatUsd(totalUsd), `bold 18px ${FONT}`, 24);
  pushPair('TOTAL BS:', formatBs(totalBs), `bold 15px ${FONT}`, 21);
  pushDivider();

  pushLeft(`Pago: ${paymentLabel}`, `13px ${FONT}`, 18);
  if (mov.changeInfo?.receivedUsd) pushPair('Recibido:', formatUsd(mov.changeInfo.receivedUsd), `13px ${FONT}`, 18);
  else if (mov.changeInfo?.receivedBs) pushPair('Recibido:', formatBs(mov.changeInfo.receivedBs), `13px ${FONT}`, 18);
  if (changeStr) pushPair('Vuelto:', changeStr, `13px ${FONT}`, 18);
  if (mov.breakdown && typeof mov.breakdown.clientBalanceAfter === 'number') {
    pushPair('Saldo cliente:', formatUsd(mov.breakdown.clientBalanceAfter), `bold 14px ${FONT}`, 20);
  }

  pushDivider();
  pushCenter(cfg.receiptFooter || '¡Gracias por su compra!', `13px ${FONT}`, 18);
  pushCenter('PagaYApp POS', `12px ${FONT}`, 18);
  y += 14;

  // Dibujar en canvas final con altura exacta
  canvas.width = W;
  canvas.height = Math.ceil(y);
  const ctx2d = canvas.getContext('2d');
  ctx2d.fillStyle = '#ffffff';
  ctx2d.fillRect(0, 0, W, canvas.height);
  ctx2d.fillStyle = '#000000';
  ctx2d.strokeStyle = '#000000';
  ctx2d.textBaseline = 'top';

  ops.forEach((op) => {
    if (op.kind === 'center') {
      ctx2d.font = op.font;
      ctx2d.textAlign = 'center';
      ctx2d.fillText(op.text, W / 2, op.y);
    } else if (op.kind === 'left') {
      ctx2d.font = op.font;
      ctx2d.textAlign = 'left';
      ctx2d.fillText(op.text, PAD, op.y);
    } else if (op.kind === 'pair') {
      ctx2d.font = op.font;
      ctx2d.textAlign = 'left';
      ctx2d.fillText(op.left, PAD, op.y);
      ctx2d.textAlign = 'right';
      ctx2d.fillText(op.right, W - PAD, op.y);
    } else if (op.kind === 'divider') {
      ctx2d.save();
      ctx2d.setLineDash([5, 4]);
      ctx2d.lineWidth = 1;
      ctx2d.beginPath();
      ctx2d.moveTo(PAD, op.y + 4);
      ctx2d.lineTo(W - PAD, op.y + 4);
      ctx2d.stroke();
      ctx2d.restore();
    } else if (op.kind === 'voidBox') {
      const boxH = op.text ? 44 : 28;
      ctx2d.lineWidth = 2;
      ctx2d.strokeRect(PAD, op.y, INNER_W, boxH);
      ctx2d.font = `bold 15px ${FONT}`;
      ctx2d.textAlign = 'center';
      ctx2d.fillText('*** ANULADO ***', W / 2, op.y + 6);
      if (op.text) {
        ctx2d.font = `12px ${FONT}`;
        ctx2d.fillText(op.text.slice(0, 34), W / 2, op.y + 25);
      }
    }
  });

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('No se pudo generar la imagen PNG del recibo.'));
    }, 'image/png');
  });
}

async function shareOrDownloadReceiptPng(mov, cfg) {
  try {
    const blob = await renderReceiptToPngBlob(mov, cfg);
    const filename = `Recibo_${mov.receiptNo}.png`;
    const file = new File([blob], filename, { type: 'image/png' });

    if (typeof navigator !== 'undefined' && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: `Comprobante #${mov.receiptNo}`
        });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1200);
    showToast('Imagen PNG (384 px) descargada para Phomemo', 'success');
  } catch (_) {
    showToast('No se pudo generar la imagen PNG del recibo.', 'danger');
  }
}

/* -------------------------------------------------------------------------- */
/* Controlador DOM / UI del POS                                               */
/* -------------------------------------------------------------------------- */

export function createPosController(ctx) {
  let cart = [];
  let activeWeightProd = null;
  let activeReceiptMov = null;
  let weightSyncLock = false;

  const getDb = () => ctx.getDb();

  function showInlineError(elId, msg) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function getCartTotalUsd() {
    return round2(cart.reduce((acc, item) => acc + item.price * item.qty, 0));
  }

  function updateCartBar() {
    const bar = document.getElementById('cartBar');
    if (!bar) return;
    const sellActive = document.getElementById('sec-vender')?.classList.contains('active');
    if (cart.length === 0 || !sellActive) {
      bar.classList.remove('active');
      document.body.classList.remove('has-cart');
      return;
    }
    const totalUsd = getCartTotalUsd();
    const rate = getDb().config.rate || 1;
    const countEl = document.getElementById('cartCount');
    if (countEl) {
      countEl.innerHTML = `${uiIcon('cart')}<span>${cart.length} ítem(s) • Ver Cuenta</span>`;
    }
    const totalEl = document.getElementById('cartTotalDisplay');
    if (totalEl) totalEl.textContent = `${formatUsd(totalUsd)} | ${formatBs(round2(totalUsd * rate))}`;
    bar.classList.add('active');
    document.body.classList.add('has-cart');
  }

  function addToCart(prod, qtyToAdd) {
    if (!prod || prod.stock <= 0) return;
    const existing = cart.find((c) => String(c.id) === String(prod.id));
    const currentQty = existing ? existing.qty : 0;
    const nextQty = round3(currentQty + qtyToAdd);

    if (nextQty > Number(prod.stock) + QTY_EPS) {
      showToast(`Stock insuficiente (${formatQty(prod.stock, prod.unit)} disp.)`, 'warning');
      return;
    }

    if (existing) {
      existing.qty = nextQty;
      existing.price = round2(prod.price);
    } else {
      cart.push({
        id: prod.id,
        name: prod.name,
        unit: prod.unit === 'kg' ? 'kg' : 'unidad',
        price: round2(prod.price),
        qty: round3(qtyToAdd)
      });
    }
    updateCartBar();
  }

  function handleProductSelected(prod) {
    if (!prod || prod.stock <= 0) return;
    if (prod.unit === 'kg') {
      activeWeightProd = prod;
      const rate = getDb().config.rate || 1;
      document.getElementById('weightProdTitle').textContent = prod.name;
      document.getElementById('weightPricePerKg').textContent = `${formatUsd(prod.price)} (${formatBs(round2(prod.price * rate))})`;
      document.getElementById('weightStockAvail').textContent = formatQty(prod.stock, 'kg');
      setWeightGrams(250);
      openModal('weightModal');
    } else {
      addToCart(prod, 1);
      showToast(`${prod.name} agregado`, 'success', 1500);
    }
  }

  function removeProductFromCart(prodId) {
    cart = cart.filter((c) => String(c.id) !== String(prodId));
    updateCartBar();
  }

  function syncCartWithInventory() {
    const db = getDb();
    cart = cart.filter((ci) => {
      const prod = db.products.find((p) => String(p.id) === String(ci.id));
      if (!prod || prod.stock <= 0) return false;
      ci.name = prod.name;
      ci.price = round2(prod.price);
      if (ci.qty > prod.stock) ci.qty = round3(prod.stock);
      return true;
    });
    updateCartBar();
  }

  /* ---- Modal de peso ---- */

  function updateWeightPreview(kg) {
    if (!activeWeightProd) return;
    const safeKg = Number.isFinite(kg) && kg > 0 ? kg : 0;
    const totalUsd = round2(safeKg * activeWeightProd.price);
    const rate = getDb().config.rate || 1;
    document.getElementById('weightTotalUsd').textContent = formatUsd(totalUsd);
    document.getElementById('weightTotalBs').textContent = formatBs(round2(totalUsd * rate));
  }

  function setWeightGrams(grams) {
    weightSyncLock = true;
    document.getElementById('inputGrams').value = String(grams);
    const kg = round3(grams / 1000);
    document.getElementById('inputKilos').value = kg > 0 ? kg.toFixed(3) : '';
    updateWeightPreview(kg);
    weightSyncLock = false;
  }

  function handleConfirmWeight() {
    if (!activeWeightProd) return;
    const kg = parseLocaleNumber(document.getElementById('inputKilos').value);
    if (!Number.isFinite(kg) || kg <= 0) {
      showToast('Introduce un peso válido mayor a 0.', 'warning');
      return;
    }
    const safeKg = round3(kg);
    if (safeKg > Number(activeWeightProd.stock) + QTY_EPS) {
      showToast(`Stock insuficiente (${formatQty(activeWeightProd.stock, 'kg')} disp.)`, 'warning');
      return;
    }
    addToCart(activeWeightProd, safeKg);
    closeModal('weightModal');
    showToast(`${activeWeightProd.name} (${safeKg.toFixed(3)} Kg) agregado`, 'success', 1600);
  }

  /* ---- Modal de carrito y cobro ---- */

  function renderFiadoClientSelect(selectedId = null) {
    const sel = document.getElementById('fiadoClientSelect');
    if (!sel) return;
    const clients = getDb().clients || [];
    if (clients.length === 0) {
      sel.innerHTML = '<option value="">Sin clientes registrados</option>';
      return;
    }
    sel.innerHTML = clients
      .map((c) => `<option value="${escapeHtml(String(c.id))}">${escapeHtml(c.name)} (Debe: ${formatUsd(c.debt)})</option>`)
      .join('');
    if (selectedId != null) {
      sel.value = String(selectedId);
    }
  }

  function renderCartItems() {
    const list = document.getElementById('cartItemsList');
    if (!list) return;
    const totalUsd = getCartTotalUsd();
    const rate = getDb().config.rate || 1;

    list.innerHTML = cart.map((item, idx) => {
      const sub = round2(item.price * item.qty);
      const isKg = item.unit === 'kg';
      const qtyLabel = isKg ? `${(item.qty * 1000).toFixed(0)}g (${item.qty.toFixed(3)} Kg)` : `${item.qty} unid.`;
      return `
        <div class="list-row">
          <div class="list-main">
            <div class="fw-bold" style="font-size:14px;">${escapeHtml(item.name)}</div>
            <div class="text-muted" style="font-size:12px;">
              ${qtyLabel} × ${formatUsd(item.price)} = <strong class="text-accent">${formatUsd(sub)}</strong>
            </div>
          </div>
          <div class="qty-controls">
            ${isKg
              ? `<button type="button" class="btn btn-danger-outline btn-icon" data-cart-remove="${idx}" aria-label="Quitar">${uiIcon('trash')}</button>`
              : `
                <button type="button" class="qty-btn" data-cart-qty="${idx}" data-delta="-1" aria-label="Restar">−</button>
                <span style="min-width:20px; text-align:center; font-weight:700;">${item.qty}</span>
                <button type="button" class="qty-btn" data-cart-qty="${idx}" data-delta="1" aria-label="Sumar">+</button>
              `
            }
          </div>
        </div>
      `;
    }).join('');

    document.getElementById('modalTotalUsd').textContent = formatUsd(totalUsd);
    document.getElementById('modalTotalBs').textContent = formatBs(round2(totalUsd * rate));
    updateCashPreview();
    updateMixPreview();
    updateFiadoInitPreview();
  }

  function togglePaymentAreas() {
    const type = document.getElementById('paymentType').value;
    document.getElementById('cashCalcArea').classList.toggle('hidden', type !== 'efectivo_usd' && type !== 'efectivo_bs');
    document.getElementById('pagomovilArea').classList.toggle('hidden', type !== 'pagomovil');
    document.getElementById('mixtoArea').classList.toggle('hidden', type !== 'mixto');
    document.getElementById('fiadoSelectArea').classList.toggle('hidden', type !== 'fiado');
    showInlineError('cartError', '');
    updateCashPreview();
    updateMixPreview();
    updateFiadoInitPreview();
  }

  function updateCashPreview() {
    const type = document.getElementById('paymentType').value;
    if (type !== 'efectivo_usd' && type !== 'efectivo_bs') return;

    const rate = getDb().config.rate || 1;
    const totalUsd = getCartTotalUsd();
    const recRaw = document.getElementById('amountReceived').value;
    const changeMethod = document.getElementById('changeMethodSelect').value;
    const summaryEl = document.getElementById('changeSummaryText');
    const methodWrap = document.getElementById('changeMethodWrap');
    const noticeEl = document.getElementById('changeCrossNotice');
    const pmRefWrap = document.getElementById('changePmRefWrap');

    const res = computeCashSaleBreakdown({
      totalUsd,
      rate,
      paymentMethod: type,
      receivedRaw: recRaw,
      changeMethod
    });

    if (!recRaw.trim() || !res.ok || !res.changeInfo || res.changeInfo.changeAmount <= MONEY_EPS) {
      summaryEl.classList.add('hidden');
      methodWrap.classList.add('hidden');
      noticeEl.classList.add('hidden');
      pmRefWrap.classList.add('hidden');
      return;
    }

    const ci = res.changeInfo;
    summaryEl.textContent = `Vuelto a entregar: ${formatChangeInfoDisplay(ci)}`;
    summaryEl.classList.remove('hidden');
    methodWrap.classList.remove('hidden');

    const isCrossed = ci.changeMethod !== 'misma';
    if (isCrossed) {
      const targetLabel = ci.changeMethod === 'pagomovil'
        ? 'Pago Móvil (Vueltos PM)'
        : ci.changeMethod === 'efectivo_bs'
          ? 'Efectivo Bs'
          : 'Efectivo USD';
      noticeEl.textContent = `Se sumará el monto recibido bruto y se descontará ${formatChangeInfoDisplay(ci)} del arqueo de ${targetLabel}.`;
      noticeEl.classList.remove('hidden');
    } else {
      noticeEl.classList.add('hidden');
    }
    pmRefWrap.classList.toggle('hidden', changeMethod !== 'pagomovil');
  }

  function updateMixPreview() {
    if (document.getElementById('paymentType').value !== 'mixto') return;
    const rate = getDb().config.rate || 1;
    const totalUsd = getCartTotalUsd();
    const pmVal = parseLocaleNumber(document.getElementById('mixPmBs').value);
    document.getElementById('mixRefWrap').classList.toggle('hidden', !(Number.isFinite(pmVal) && pmVal > 0));

    const res = computeMixedPaymentBreakdown({
      totalUsd,
      rate,
      efUsdRaw: document.getElementById('mixEfUsd').value,
      efBsRaw: document.getElementById('mixEfBs').value,
      pmBsRaw: document.getElementById('mixPmBs').value,
      puntoBsRaw: document.getElementById('mixPuntoBs').value,
      pmRefRaw: document.getElementById('mixRefNum').value
    });

    const el = document.getElementById('mixStatusDisplay');
    if (res.ok) {
      if (Math.abs(res.diffUsd) <= MONEY_EPS) {
        el.textContent = `✓ Cubierto exacto (${formatUsd(res.paidUsd)})`;
        el.className = 'fw-bold text-success';
      } else {
        el.textContent = `✓ Cubierto • Vuelto: ${formatChangeInfoDisplay(res.changeInfo)}`;
        el.className = 'fw-bold text-success';
      }
    } else {
      el.textContent = res.error;
      el.className = 'fw-bold text-warning';
    }
  }

  function fillMixRemainder(targetId, inBs) {
    const rate = getDb().config.rate || 1;
    const totalUsd = getCartTotalUsd();
    const ids = ['mixEfUsd', 'mixEfBs', 'mixPmBs', 'mixPuntoBs'];
    let otherUsd = 0;
    ids.forEach((id) => {
      if (id === targetId) return;
      const v = parseLocaleNumber(document.getElementById(id).value);
      if (Number.isFinite(v) && v > 0) {
        otherUsd += id === 'mixEfUsd' ? v : v / rate;
      }
    });
    const remUsd = Math.max(0, round2(totalUsd - otherUsd));
    const el = document.getElementById(targetId);
    if (el) {
      el.value = remUsd > 0 ? (inBs ? round2(remUsd * rate).toFixed(2) : remUsd.toFixed(2)) : '';
    }
    updateMixPreview();
  }

  function clearMixFields() {
    ['mixEfUsd', 'mixEfBs', 'mixPmBs', 'mixPuntoBs', 'mixRefNum'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    updateMixPreview();
  }

  function updateFiadoInitPreview() {
    if (document.getElementById('paymentType').value !== 'fiado') return;
    const method = document.getElementById('fiadoInitMethod').value;
    const isUsd = getNativeCurrencyForMethod(method) === 'USD';
    document.getElementById('fiadoInitAmountLabel').textContent = isUsd ? 'Monto ($ USD)' : 'Monto (Bs)';
    document.getElementById('fiadoInitRefWrap').classList.toggle('hidden', method !== 'pagomovil');

    const totalUsd = getCartTotalUsd();
    const rate = getDb().config.rate || 1;
    const rawAmt = document.getElementById('fiadoInitAmount').value;
    const sumEl = document.getElementById('fiadoInitSummary');

    if (!rawAmt.trim()) {
      sumEl.textContent = `Se anotará el total: ${formatUsd(totalUsd)} (${formatBs(round2(totalUsd * rate))})`;
      return;
    }

    const parsed = parseLocaleNumber(rawAmt);
    if (!Number.isFinite(parsed) || parsed < 0) {
      sumEl.textContent = 'Monto de abono inicial inválido.';
      return;
    }
    const initUsd = isUsd ? round2(parsed) : round2(parsed / rate);
    const restUsd = round2(Math.max(0, totalUsd - initUsd));
    sumEl.textContent = `Inicial: ${formatUsd(initUsd)} • Queda debiendo: ${formatUsd(restUsd)} (${formatBs(round2(restUsd * rate))})`;
  }

  function openCartModal() {
    if (cart.length === 0) return;
    document.getElementById('saleCustomerOptional').value = '';
    document.getElementById('paymentType').value = 'efectivo_usd';
    document.getElementById('amountReceived').value = '';
    document.getElementById('changeMethodSelect').value = 'misma';
    document.getElementById('changePmRef').value = '';
    document.getElementById('saleRefNum').value = '';
    document.getElementById('fiadoInitMethod').value = 'efectivo_usd';
    document.getElementById('fiadoInitAmount').value = '';
    document.getElementById('fiadoInitRefNum').value = '';
    clearMixFields();
    renderFiadoClientSelect();
    showInlineError('cartError', '');
    renderCartItems();
    togglePaymentAreas();
    openModal('cartModal');
  }

  function handleConfirmSale() {
    const type = document.getElementById('paymentType').value;
    const db = getDb();

    const res = executeSaleInDb(db, {
      cartItems: cart,
      customerName: document.getElementById('saleCustomerOptional').value,
      paymentType: type,
      clientId: type === 'fiado' ? document.getElementById('fiadoClientSelect').value : null,
      saleOptions: {
        receivedRaw: document.getElementById('amountReceived').value,
        changeMethod: document.getElementById('changeMethodSelect').value,
        changePmRefRaw: document.getElementById('changePmRef').value,
        refRaw: document.getElementById('saleRefNum').value,
        efUsdRaw: document.getElementById('mixEfUsd').value,
        efBsRaw: document.getElementById('mixEfBs').value,
        pmBsRaw: document.getElementById('mixPmBs').value,
        puntoBsRaw: document.getElementById('mixPuntoBs').value,
        pmRefRaw: document.getElementById('mixRefNum').value,
        initMethod: document.getElementById('fiadoInitMethod').value,
        initAmountRaw: document.getElementById('fiadoInitAmount').value,
        initRefRaw: document.getElementById('fiadoInitRefNum').value
      }
    });

    if (!res.ok) {
      showInlineError('cartError', res.error);
      return;
    }

    cart = [];
    ctx.saveAndNotify();
    updateCartBar();
    closeModal('cartModal');
    if (typeof ctx.onSaleCompleted === 'function') ctx.onSaleCompleted(res.movement);
    showToast('Venta registrada con éxito', 'success');
    openReceiptModal(res.movement);
  }

  /* ---- Recibo y Anulación ---- */

  function openReceiptModal(movement) {
    if (!movement) return;
    activeReceiptMov = movement;
    document.getElementById('printableReceiptArea').innerHTML = renderReceiptHtml(movement, getDb().config);
    const voidBtn = document.getElementById('btnOpenVoidFromReceipt');
    if (voidBtn) {
      voidBtn.classList.toggle('hidden', movement.status === 'voided');
    }
    openModal('receiptModal');
  }

  function openVoidModal() {
    if (!activeReceiptMov || activeReceiptMov.status === 'voided') return;
    document.getElementById('voidReasonInput').value = '';
    openModal('voidModal');
  }

  function handleConfirmVoid() {
    if (!activeReceiptMov) return;
    const reason = document.getElementById('voidReasonInput').value;
    const res = voidMovementInDb(getDb(), activeReceiptMov.id, reason);
    if (!res.ok) {
      showToast(res.error, 'danger');
      return;
    }

    ctx.saveAndNotify();
    closeModal('voidModal');
    openReceiptModal(res.movement);

    if (res.missingProducts && res.missingProducts.length > 0) {
      showToast(`Anulado. No se pudo reponer stock de: ${res.missingProducts.join(', ')}`, 'warning', 4000);
    } else {
      showToast('Movimiento anulado y revertido correctamente', 'info');
    }
    if (typeof ctx.onMovementChanged === 'function') ctx.onMovementChanged();
  }

  function bindEvents() {
    document.getElementById('cartBar')?.addEventListener('click', openCartModal);
    document.getElementById('btnClearCart')?.addEventListener('click', () => {
      cart = [];
      updateCartBar();
      closeModal('cartModal');
      showToast('Cuenta vaciada', 'info');
    });

    // Peso
    document.getElementById('weightQuickPills')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-grams]');
      if (!btn) return;
      setWeightGrams(Number(btn.getAttribute('data-grams')) || 100);
    });
    document.getElementById('inputGrams')?.addEventListener('input', (e) => {
      if (weightSyncLock) return;
      weightSyncLock = true;
      const g = parseLocaleNumber(e.target.value);
      const kg = Number.isFinite(g) && g > 0 ? round3(g / 1000) : 0;
      document.getElementById('inputKilos').value = kg > 0 ? kg.toFixed(3) : '';
      updateWeightPreview(kg);
      weightSyncLock = false;
    });
    document.getElementById('inputKilos')?.addEventListener('input', (e) => {
      if (weightSyncLock) return;
      weightSyncLock = true;
      const kg = parseLocaleNumber(e.target.value);
      const g = Number.isFinite(kg) && kg > 0 ? Math.round(kg * 1000) : 0;
      document.getElementById('inputGrams').value = g > 0 ? String(g) : '';
      updateWeightPreview(kg);
      weightSyncLock = false;
    });
    document.getElementById('btnConfirmWeight')?.addEventListener('click', handleConfirmWeight);

    // Cobro y pago mixto / vuelto cruzado / fiado
    document.getElementById('paymentType')?.addEventListener('change', togglePaymentAreas);
    document.getElementById('amountReceived')?.addEventListener('input', updateCashPreview);
    document.getElementById('changeMethodSelect')?.addEventListener('change', updateCashPreview);
    ['mixEfUsd', 'mixEfBs', 'mixPmBs', 'mixPuntoBs', 'mixRefNum'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', updateMixPreview);
    });
    document.getElementById('btnClearMix')?.addEventListener('click', clearMixFields);
    document.getElementById('fiadoInitMethod')?.addEventListener('change', updateFiadoInitPreview);
    document.getElementById('fiadoInitAmount')?.addEventListener('input', updateFiadoInitPreview);
    document.getElementById('btnNewClientFromCart')?.addEventListener('click', () => {
      if (typeof ctx.onRequestNewClientFromCart === 'function') ctx.onRequestNewClientFromCart();
    });
    document.getElementById('btnConfirmSale')?.addEventListener('click', handleConfirmSale);

    // Recibo y anulación
    document.getElementById('btnShareReceiptPng')?.addEventListener('click', () => {
      if (activeReceiptMov) shareOrDownloadReceiptPng(activeReceiptMov, getDb().config);
    });
    document.getElementById('btnShareReceiptText')?.addEventListener('click', () => {
      if (activeReceiptMov) shareTextNativeOrCopy(buildReceiptText(activeReceiptMov, getDb().config));
    });
    document.getElementById('btnPrintReceipt')?.addEventListener('click', () => {
      if (activeReceiptMov && typeof window.print === 'function') {
        try {
          window.print();
          return;
        } catch (_) {
          // fallback toast
        }
      }
      showToast('Usa Imagen PNG o Texto si tu navegador no permite imprimir.', 'warning');
    });
    document.getElementById('btnOpenVoidFromReceipt')?.addEventListener('click', openVoidModal);
    document.getElementById('btnConfirmVoid')?.addEventListener('click', handleConfirmVoid);

    // Delegación para carrito y botones "Resto"
    document.addEventListener('click', (e) => {
      const restBtn = e.target.closest('[data-mix-rest]');
      if (restBtn) {
        fillMixRemainder(restBtn.getAttribute('data-mix-rest'), restBtn.getAttribute('data-mix-bs') === '1');
        return;
      }
      const remBtn = e.target.closest('[data-cart-remove]');
      if (remBtn) {
        const idx = Number(remBtn.getAttribute('data-cart-remove'));
        cart.splice(idx, 1);
        updateCartBar();
        if (cart.length === 0) closeModal('cartModal');
        else renderCartItems();
        return;
      }
      const qtyBtn = e.target.closest('[data-cart-qty]');
      if (qtyBtn) {
        const idx = Number(qtyBtn.getAttribute('data-cart-qty'));
        const delta = Number(qtyBtn.getAttribute('data-delta'));
        const item = cart[idx];
        if (!item) return;
        const prod = getDb().products.find((p) => String(p.id) === String(item.id));
        if (delta > 0 && prod && item.qty + delta > prod.stock + QTY_EPS) {
          showToast(`No hay más stock (${formatQty(prod.stock, prod.unit)} disp.)`, 'warning');
          return;
        }
        item.qty = round3(item.qty + delta);
        if (item.qty <= 0) cart.splice(idx, 1);
        updateCartBar();
        if (cart.length === 0) closeModal('cartModal');
        else renderCartItems();
      }
    });
  }

  bindEvents();

  return {
    handleProductSelected,
    removeProductFromCart,
    syncCartWithInventory,
    updateCartBar,
    openReceiptModal,
    refreshFiadoClientSelect: renderFiadoClientSelect,
    clearCart: () => { cart = []; updateCartBar(); }
  };
}