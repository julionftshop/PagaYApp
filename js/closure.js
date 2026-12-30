/**
- PagaYApp POS — Hoy, Rankings Reales, Cierre por Moneda Nativa y Auto-Cierre (v3.1)
 *
- Reglas clave:
- - En Hoy separa Ventas del día + Ganancia generada (devengado, incluye fiados)
-   de Abonos cobrados hoy (flujo de caja, NO es venta ni ganancia).
- - Dos rankings reales: Mayor ganancia hoy ($) y Top recargo % sobre costo.
- - Arqueo estrictamente por moneda nativa (USD vs USD, Bs vs Bs),
-   distinguiendo pmInBs vs pmOutBs.
- - Al cerrar, limpia de db.movements todos los registros de ese dateKey.
- - Cierres automáticos de días atrasados usan su dateKey real y reconciled: false.
- - Reconciliación posterior usa exclusivamente el summary congelado del cierre.
- - Alerta de retención cuando closureHistory.length > MAX_CLOSURES_SOFT_LIMIT (90).
 */

import {
  MONEY_EPS,
  calcMarkupPct,
  escapeHtml,
  formatBs,
  formatQty,
  formatUsd,
  generateId,
  getLocalDateKey,
  getLocalDateTimeStr,
  isExactBalance,
  parseLocaleNumber,
  round2,
  round3
} from './utils.js';
import {
  AUTO_CLOSE_DATE_KEY,
  AUTO_WARN_PREFIX,
  MAX_CLOSURES_SOFT_LIMIT,
  getItemProfitUsd,
  getItemSubtotalUsd,
  getMovementPaymentLabel,
  getMovementPmSplit,
  getMovementProfitUsd,
  getMovementTotalBs,
  getMovementTotalUsd
} from './state.js';
import {
  closeModal,
  confirmDialog,
  openModal,
  renderEmptyState,
  setAlertBanner,
  shareTextNativeOrCopy,
  showToast,
  switchTab,
  uiIcon
} from './ui.js';

/* -------------------------------------------------------------------------- */
/* Lógica pura exportada (testeable sin DOM)                                  */
/* -------------------------------------------------------------------------- */

export function buildDayMetrics(db, dateKey = getLocalDateKey()) {
  const dayMovs = (db.movements || []).filter((m) => m.dateKey === dateKey);
  const activeMovs = dayMovs.filter((m) => m.status === 'active');

  let cashSalesUsd = 0;
  let cashSalesBs = 0;
  let fiadoSalesUsd = 0;
  let fiadoSalesBs = 0;
  let abonosUsd = 0;
  let abonosBs = 0;
  let profitUsd = 0;
  const prodMap = new Map();

  activeMovs.forEach((m) => {
    const usd = getMovementTotalUsd(m);
    const bs = getMovementTotalBs(m);

    if (m.type === 'venta') {
      cashSalesUsd += usd;
      cashSalesBs += bs;
      profitUsd += getMovementProfitUsd(m);
    } else if (m.type === 'fiado') {
      fiadoSalesUsd += usd;
      fiadoSalesBs += bs;
      profitUsd += getMovementProfitUsd(m);
    } else if (m.type === 'abono') {
      // Flujo de caja: NO suma a ventas ni a ganancia devengada
      abonosUsd += usd;
      abonosBs += bs;
    }

    if ((m.type === 'venta' || m.type === 'fiado') && Array.isArray(m.items)) {
      m.items.forEach((it) => {
        const key = `${it.name}__${it.unit || 'unidad'}`;
        if (!prodMap.has(key)) {
          prodMap.set(key, { name: it.name, unit: it.unit || 'unidad', qty: 0, totalUsd: 0, profitUsd: 0 });
        }
        const entry = prodMap.get(key);
        entry.qty = round3(entry.qty + (Number(it.qty) || 0));
        entry.totalUsd = round2(entry.totalUsd + getItemSubtotalUsd(it));
        entry.profitUsd = round2(entry.profitUsd + getItemProfitUsd(it));
      });
    }
  });

  const productSummary = Array.from(prodMap.values()).sort((a, b) => b.profitUsd - a.profitUsd);

  return {
    dateKey,
    dayMovs,
    activeMovs,
    cashSalesUsd: round2(cashSalesUsd),
    cashSalesBs: round2(cashSalesBs),
    fiadoSalesUsd: round2(fiadoSalesUsd),
    fiadoSalesBs: round2(fiadoSalesBs),
    abonosUsd: round2(abonosUsd),
    abonosBs: round2(abonosBs),
    profitUsd: round2(profitUsd),
    productSummary
  };
}

export function buildRankings(db, dateKey = getLocalDateKey()) {
  const metrics = buildDayMetrics(db, dateKey);
  const byGainToday = metrics.productSummary.slice(0, 5);

  let excludedNoCostCount = 0;
  const byMarkupPct = (db.products || [])
    .map((p) => {
      if (!(Number(p.cost) > 0) || !(Number(p.price) > 0)) {
        if (Number(p.price) > 0 && !(Number(p.cost) > 0)) excludedNoCostCount += 1;
        return null;
      }
      const pct = calcMarkupPct(p.cost, p.price);
      if (pct === null) return null;
      return { name: p.name, cost: p.cost, price: p.price, pct };
    })
    .filter(Boolean)
    .sort((a, b) => b.pct - a.pct)
    .slice(0, 5);

  return { byGainToday, byMarkupPct, excludedNoCostCount };
}

/**
- Construye el resumen esperado ESTRICTAMENTE por moneda nativa (USD vs USD, Bs vs Bs),
- separando ingresos de Pago Móvil (pmInBs) de vueltos enviados por Pago Móvil (pmOutBs).
 */
export function buildNativeClosureSummary(movements, dateKey) {
  let sysEfUsd = 0;
  let sysEfBs = 0;
  let sysPuntoBs = 0;
  let sysPmInBs = 0;
  let sysPmOutBs = 0;
  let sysFiadoUsd = 0;
  const pmInItems = [];
  const pmOutItems = [];

  (movements || []).forEach((m) => {
    if (m.dateKey !== dateKey || m.status !== 'active') return;
    const b = m.breakdown || {};

    sysEfUsd += Number(b.efUsd) || 0;
    sysEfBs += Number(b.efBs) || 0;
    sysPuntoBs += Number(b.puntoBs) || 0;
    sysFiadoUsd += Number(b.fiadoUsd) || 0;

    const { pmInBs, pmOutBs, pmOutRef } = getMovementPmSplit(m);
    if (pmInBs > 0) {
      sysPmInBs += pmInBs;
      pmInItems.push({
        time: m.time,
        receiptNo: m.receiptNo,
        ref: m.refNum || 'Sin ref.',
        bs: round2(pmInBs),
        customer: m.customerName || 'Consumidor Final'
      });
    }
    if (pmOutBs > 0) {
      sysPmOutBs += pmOutBs;
      pmOutItems.push({
        time: m.time,
        receiptNo: m.receiptNo,
        ref: pmOutRef || 'Sin ref.',
        bs: round2(pmOutBs),
        customer: m.customerName || 'Consumidor Final'
      });
    }
  });

  const roundedIn = round2(sysPmInBs);
  const roundedOut = round2(sysPmOutBs);

  return {
    sysEfUsd: round2(sysEfUsd),
    sysEfBs: round2(sysEfBs),
    sysPuntoBs: round2(sysPuntoBs),
    sysPmInBs: roundedIn,
    sysPmOutBs: roundedOut,
    sysPmBs: round2(roundedIn - roundedOut),
    sysFiadoUsd: round2(sysFiadoUsd),
    pmInItems,
    pmOutItems
  };
}

export function computeNativeDiffs(summary, counted) {
  return {
    efUsd: round2((Number(counted?.efUsd) || 0) - (Number(summary?.sysEfUsd) || 0)),
    efBs: round2((Number(counted?.efBs) || 0) - (Number(summary?.sysEfBs) || 0)),
    puntoBs: round2((Number(counted?.puntoBs) || 0) - (Number(summary?.sysPuntoBs) || 0)),
    pmBs: round2((Number(counted?.pmBs) || 0) - (Number(summary?.sysPmBs) || 0))
  };
}

/**
- Ejecuta el cierre para `dateKey`, archiva en `closureHistory[]`
- y LIMPIA de `db.movements` todos los registros (activos y anulados) de ese `dateKey`.
 */
export function executeClosureInDb(db, {
  dateKey = getLocalDateKey(),
  countedBreakdown = null,
  obs = '',
  isAutomatic = false,
  now = new Date()
} = {}) {
  const dayMovs = (db.movements || []).filter((m) => m.dateKey === dateKey);
  const summary = buildNativeClosureSummary(db.movements, dateKey);
  const metrics = buildDayMetrics(db, dateKey);
  const rateAtClose = Number(db.config.rate) > 0 ? round2(db.config.rate) : 1;

  const hasCount = Boolean(countedBreakdown) && !isAutomatic;
  const normalizedCount = hasCount
    ? {
        efUsd: round2(Number(countedBreakdown.efUsd) || 0),
        efBs: round2(Number(countedBreakdown.efBs) || 0),
        puntoBs: round2(Number(countedBreakdown.puntoBs) || 0),
        pmBs: round2(Number(countedBreakdown.pmBs) || 0)
      }
    : null;

  const closure = {
    id: generateId('CLS'),
    dateKey,
    closedAt: getLocalDateTimeStr(now),
    reconciledAt: hasCount ? getLocalDateTimeStr(now) : null,
    cashier: db.config.cashier || 'Principal',
    rateAtClose,
    isAutomatic: Boolean(isAutomatic),
    reconciled: hasCount,
    summary,
    countedBreakdown: normalizedCount,
    diffs: normalizedCount ? computeNativeDiffs(summary, normalizedCount) : null,
    productSummary: metrics.productSummary,
    obs: String(obs || '').trim()
  };

  if (!Array.isArray(db.closureHistory)) db.closureHistory = [];
  db.closureHistory.unshift(closure);
  // Orden descendente por fecha real de negocio
  db.closureHistory.sort((a, b) => String(b.dateKey).localeCompare(String(a.dateKey)));

  // Limpia de db.movements todos los movimientos del dateKey cerrado (mantiene otros días intactos)
  db.movements = (db.movements || []).filter((m) => m.dateKey !== dateKey);

  return { ok: true, closure, removedCount: dayMovs.length };
}

/**
- Reconcilia o reabre el conteo físico de un cierre existente usando su `summary` congelado.
- Nunca toca `db.movements`.
 */
export function reconcileClosureInDb(db, closureId, { countedBreakdown, obs = '', now = new Date() }) {
  const closure = (db.closureHistory || []).find((c) => String(c.id) === String(closureId));
  if (!closure) return { ok: false, error: 'Cierre no encontrado.' };

  const normalized = {
    efUsd: round2(Number(countedBreakdown?.efUsd) || 0),
    efBs: round2(Number(countedBreakdown?.efBs) || 0),
    puntoBs: round2(Number(countedBreakdown?.puntoBs) || 0),
    pmBs: round2(Number(countedBreakdown?.pmBs) || 0)
  };

  closure.countedBreakdown = normalized;
  closure.diffs = computeNativeDiffs(closure.summary, normalized);
  closure.reconciled = true;
  closure.reconciledAt = getLocalDateTimeStr(now);
  closure.obs = String(obs ?? closure.obs ?? '').trim();

  return { ok: true, closure };
}

/**
- Cierra automáticamente cualquier día atrasado (`m.dateKey < todayKey`)
- usando el `dateKey` real de esos movimientos y `reconciled: false`.
 */
export function closeOverdueDaysInDb(db, todayKey = getLocalDateKey(), now = new Date()) {
  const overdueDates = Array.from(
    new Set((db.movements || []).map((m) => m.dateKey).filter((dk) => /^\d{4}-\d{2}-\d{2}$/.test(dk) && dk < todayKey))
  ).sort((a, b) => a.localeCompare(b));

  const closedClosures = [];
  overdueDates.forEach((dk) => {
    const res = executeClosureInDb(db, {
      dateKey: dk,
      countedBreakdown: null,
      obs: 'Cierre automático por día atrasado (pendiente de arqueo)',
      isAutomatic: true,
      now
    });
    if (res.ok) closedClosures.push(res.closure);
  });

  return { closedCount: closedClosures.length, closedDates: overdueDates, closures: closedClosures };
}

/**
- Verifica cierre de días atrasados y hora programada de cierre automático.
 */
export function evaluateAutoClose(db, { now = new Date(), readStorage, writeStorage }) {
  const todayKey = getLocalDateKey(now);
  const overdue = closeOverdueDaysInDb(db, todayKey, now);

  if (!db.config.autoCloseEnabled || !/^\d{2}:\d{2}$/.test(db.config.autoCloseTime || '')) {
    return { action: 'none', overdue };
  }

  if (readStorage(AUTO_CLOSE_DATE_KEY) === todayKey) {
    return { action: 'none', overdue };
  }

  const currentMinutes = now.getHours() * 60 + now.getMinutes();
  const [targetH, targetM] = db.config.autoCloseTime.split(':').map(Number);
  const targetMinutes = targetH * 60 + targetM;
  const warnKey = `${AUTO_WARN_PREFIX}${todayKey}`;

  if (currentMinutes >= targetMinutes - 15 && currentMinutes < targetMinutes && !readStorage(warnKey)) {
    writeStorage(warnKey, '1');
    return { action: 'warn', time: db.config.autoCloseTime, overdue };
  }

  if (currentMinutes >= targetMinutes) {
    writeStorage(AUTO_CLOSE_DATE_KEY, todayKey);
    const hasTodayMovs = (db.movements || []).some((m) => m.dateKey === todayKey);
    if (!hasTodayMovs) {
      return { action: 'skipped_empty', overdue };
    }
    const res = executeClosureInDb(db, {
      dateKey: todayKey,
      countedBreakdown: null,
      obs: 'Cierre automático programado (pendiente de arqueo)',
      isAutomatic: true,
      now
    });
    return { action: 'auto_closed', closure: res.closure, overdue };
  }

  return { action: 'none', overdue };
}

export function getRetentionWarning(db) {
  const count = Array.isArray(db.closureHistory) ? db.closureHistory.length : 0;
  return {
    warn: count > MAX_CLOSURES_SOFT_LIMIT,
    count,
    limit: MAX_CLOSURES_SOFT_LIMIT
  };
}

export function buildClosureWhatsAppText(closure, cfg) {
  const s = closure.summary || {};
  const rate = closure.rateAtClose || cfg.rate || 1;
  const statusLine = closure.reconciled ? 'ARQUEO COMPLETADO' : 'PENDIENTE DE ARQUEO FÍSICO';

 const pmInLines = Array.isArray(s.pmInItems) && s.pmInItems.length > 0
    ? s.pmInItems.map((i) => `   + Ref ${i.ref}: ${formatBs(i.bs)} (#${i.receiptNo})`).join('\n')
    : '   • Sin ingresos';
  const pmOutLines = Array.isArray(s.pmOutItems) && s.pmOutItems.length > 0
    ? `\n*VUELTOS ENVIADOS POR PM:*\n${s.pmOutItems.map((i) => `   - Ref ${i.ref}: ${formatBs(i.bs)} (#${i.receiptNo})`).join('\n')}\n`
    : '';

  const diffText = closure.reconciled && closure.diffs
    ? `\n*DIFERENCIAS (CONTEO - SISTEMA):*\n` +
      `Divisas $: ${formatUsd(closure.diffs.efUsd)}\n` +
      `Efectivo Bs: ${formatBs(closure.diffs.efBs)}\n` +
      `Punto Bs: ${formatBs(closure.diffs.puntoBs)}\n` +
      `PM Neto Bs: ${formatBs(closure.diffs.pmBs)}\n`
    : '';

  const refTotalUsd = round2(
    (s.sysEfUsd || 0) + ((s.sysEfBs || 0) + (s.sysPuntoBs || 0) + (s.sysPmBs || 0)) / rate
  );

  return (
    `*CIERRE DE CAJA (${statusLine})*\n` +
    `*${cfg.bizName || 'Mi Negocio'}*\n` +
    `Día: ${closure.dateKey} | Responsable: ${closure.cashier}\n` +
    `Tasa ref.: ${rate.toFixed(2)} Bs/$\n\n` +
    `*ESPERADO POR MONEDA NATIVA:*\n` +
    `Efectivo Divisas: ${formatUsd(s.sysEfUsd)}\n` +
    `Efectivo Bs: ${formatBs(s.sysEfBs)}\n` +
    `Punto de Venta: ${formatBs(s.sysPuntoBs)}\n` +
    `PM Recibidos: ${formatBs(s.sysPmInBs || 0)}\n` +
    `${(s.sysPmOutBs || 0) > 0 ? `Vueltos PM: -${formatBs(s.sysPmOutBs)}\n` : ''}` +
    `PM Neto: ${formatBs(s.sysPmBs)}\n` +
    `Fiados otorgados: ${formatUsd(s.sysFiadoUsd)}\n` +
    `_(Ref. informativa a tasa ${rate.toFixed(2)}: ${formatUsd(refTotalUsd)})_\n\n` +
    `*INGRESOS PAGO MÓVIL:*\n${pmInLines}\n${pmOutLines}${diffText}` +
    `${closure.obs ? `\n*Obs:* ${closure.obs}\n` : ''}` +
    `\n_Generado con PagaYApp POS_`
  );
}

/* -------------------------------------------------------------------------- */
/* Controlador DOM / UI                                                       */
/* -------------------------------------------------------------------------- */

export function createClosureController(ctx) {
  let activeRankTab = 'gain';
  let activeReconcileId = null;
  let activeModalSummary = null;
  let activeModalDateKey = null;

  const getDb = () => ctx.getDb();

  function formatDiffHint(el, diff, isBs) {
    if (!el) return;
    const label = isBs ? formatBs(diff) : formatUsd(diff);
    el.classList.remove('text-success', 'text-warning', 'text-danger');
    if (isExactBalance(diff)) {
      el.textContent = `Dif: ${label} (Exacto)`;
      el.classList.add('text-success');
    } else if (diff > 0) {
      el.textContent = `Dif: +${label} (Sobrante)`;
      el.classList.add('text-warning');
    } else {
      el.textContent = `Dif: ${label} (Faltante)`;
      el.classList.add('text-danger');
    }
  }

  function renderPendingClosureBanners() {
    const db = getDb();
    const pending = (db.closureHistory || []).filter((c) => !c.reconciled);
    const retention = getRetentionWarning(db);

    const pruneBtn = document.getElementById('btnPruneClosures');
    if (pruneBtn) pruneBtn.classList.toggle('hidden', !retention.warn);

    const sellBanner = document.getElementById('pendingClosureBannerSell');
    const todayBanner = document.getElementById('pendingClosureBannerToday');

    if (pending.length === 0) {
      setAlertBanner(sellBanner, { text: '' });
      setAlertBanner(todayBanner, { text: '' });
      return;
    }

    const msg = `Tienes ${pending.length} cierre(s) automático(s) pendiente(s) de arqueo físico.`;
    setAlertBanner(sellBanner, { type: 'warning', icon: 'clock', text: msg, actionText: 'Completar', actionId: 'openHistory' });
    setAlertBanner(todayBanner, { type: 'warning', icon: 'clock', text: msg, actionText: 'Completar', actionId: 'openHistory' });
  }

  function renderRankings() {
    const wrap = document.getElementById('todayRankingList');
    if (!wrap) return;
    const db = getDb();
    const { byGainToday, byMarkupPct, excludedNoCostCount } = buildRankings(db, getLocalDateKey());

    if (activeRankTab === 'gain') {
      if (byGainToday.length === 0) {
        wrap.innerHTML = '<div class="text-muted" style="font-size:12.5px;">Aún no hay ventas hoy para calcular ganancias.</div>';
        return;
      }
  wrap.innerHTML = byGainToday.map((it, i) => `
        <div class="list-row" style="padding:8px 0;">
          <div class="list-main">
            <div class="fw-bold" style="font-size:13px;">${i + 1}. ${escapeHtml(it.name)}</div>
            <div class="text-muted" style="font-size:11px;">${formatQty(it.qty, it.unit)} vend. • Ingreso: ${formatUsd(it.totalUsd)}</div>
          </div>
          <div class="list-right">
            <strong class="text-success">+${formatUsd(it.profitUsd)}</strong>
          </div>
        </div>
      `).join('');
    } else {
      if (byMarkupPct.length === 0) {
        wrap.innerHTML = '<div class="text-muted" style="font-size:12.5px;">Agrega costo y precio a tus productos para ver su recargo % sobre costo.</div>';
        return;
      }
      const note = excludedNoCostCount > 0
        ? `<div class="text-muted mt-1" style="font-size:11px;">(${excludedNoCostCount} producto(s) excluidos por estar "Sin costo".)</div>`
        : '';
      wrap.innerHTML = byMarkupPct.map((it, i) => `
        <div class="list-row" style="padding:8px 0;">
          <div class="list-main">
            <div class="fw-bold" style="font-size:13px;">${i + 1}. ${escapeHtml(it.name)}</div>
            <div class="text-muted" style="font-size:11px;">Costo ${formatUsd(it.cost)} → Venta ${formatUsd(it.price)}</div>
          </div>
          <div class="list-right">
            <span class="badge ${it.pct < 0 ? 'badge-danger' : 'badge-neutral'}">${it.pct.toFixed(1)}%</span>
          </div>
        </div>
      `).join('') + note;
    }
  }

  function renderToday() {
    renderPendingClosureBanners();
    const db = getDb();
    const todayKey = getLocalDateKey();
    const dateLabel = document.getElementById('todayDateLabel');
    if (dateLabel) dateLabel.textContent = todayKey;

    const m = buildDayMetrics(db, todayKey);
    document.getElementById('todayCash').textContent = formatUsd(m.cashSalesUsd);
    document.getElementById('todayCashBs').textContent = formatBs(m.cashSalesBs);
    document.getElementById('todayFiado').textContent = formatUsd(m.fiadoSalesUsd);
    document.getElementById('todayFiadoBs').textContent = formatBs(m.fiadoSalesBs);
    document.getElementById('todayAbonos').textContent = formatUsd(m.abonosUsd);
    document.getElementById('todayProfit').textContent = formatUsd(m.profitUsd);

    renderRankings();

    const prodReport = document.getElementById('todayProductReport');
    if (prodReport) {
      if (m.productSummary.length === 0) {
        prodReport.innerHTML = '<div class="text-muted" style="font-size:12.5px;">Sin productos vendidos hoy.</div>';
      } else {
        prodReport.innerHTML = m.productSummary.map((pr) => `
          <div class="list-row" style="padding:8px 0;">
            <div class="list-main">
              <div class="fw-bold" style="font-size:13px;">${escapeHtml(pr.name)}</div>
              <div class="text-muted" style="font-size:11px;">${formatQty(pr.qty, pr.unit)}</div>
            </div>
            <div class="list-right">
              <strong class="text-accent">${formatUsd(pr.totalUsd)}</strong>
            </div>
          </div>
        `).join('');
      }
    }

    const movList = document.getElementById('todayMovementsList');
    if (movList) {
      if (m.dayMovs.length === 0) {
        movList.innerHTML = renderEmptyState({
          icon: 'cart',
          title: 'Sin movimientos hoy',
          message: 'Registra tu primera venta del día desde Vender.',
          actionText: 'Ir a Vender',
          actionName: 'goSell'
        });
      } else {
        movList.innerHTML = m.dayMovs.map((mov) => {
          const isVoid = mov.status === 'voided';
          const badgeClass = isVoid
            ? 'badge-voided'
            : mov.type === 'fiado'
              ? 'badge-warning'
              : mov.type === 'abono'
                ? 'badge-info'
                : 'badge-success';
          const badgeText = isVoid ? 'ANULADO' : mov.type.toUpperCase();
          return `
            <div class="list-row is-clickable ${isVoid ? 'voided' : ''}" data-open-mov-id="${escapeHtml(String(mov.id))}">
              <div class="list-main">
                <div class="fw-bold mov-title" style="font-size:13.5px;">${escapeHtml(getMovementPaymentLabel(mov))}</div>
                <div class="text-muted" style="font-size:11px;">#${escapeHtml(mov.receiptNo)} • ${escapeHtml(mov.time)} • ${escapeHtml(mov.customerName)}</div>
              </div>
              <div class="list-right">
                <div>
                  <div class="fw-extrabold text-accent">${formatUsd(getMovementTotalUsd(mov))}</div>
                  <span class="badge ${badgeClass}">${badgeText}</span>
                </div>
                ${uiIcon('receipt')}
              </div>
            </div>
          `;
        }).join('');
      }
    }
  }
  function updateLiveCierreDiffs() {
    if (!activeModalSummary) return;
    const readVal = (id) => {
      const n = parseLocaleNumber(document.getElementById(id)?.value);
      return Number.isFinite(n) ? n : 0;
    };
    const counted = {
      efUsd: readVal('cierreEfectivoUsd'),
      efBs: readVal('cierreEfectivoBs'),
      puntoBs: readVal('cierrePuntoBs'),
      pmBs: readVal('cierrePagoMovilBs')
    };
    const diffs = computeNativeDiffs(activeModalSummary, counted);
    formatDiffHint(document.getElementById('diffEfUsd'), diffs.efUsd, false);
    formatDiffHint(document.getElementById('diffEfBs'), diffs.efBs, true);
    formatDiffHint(document.getElementById('diffPuntoBs'), diffs.puntoBs, true);
    formatDiffHint(document.getElementById('diffPmBs'), diffs.pmBs, true);
  }

  function openCierreModal({ closureId = null } = {}) {
    const db = getDb();
    let rateRef = db.config.rate || 1;
    let prefillCount = null;
    let prefillObs = '';

    if (closureId) {
      const closure = (db.closureHistory || []).find((c) => String(c.id) === String(closureId));
      if (!closure) return;
      activeReconcileId = closure.id;
      activeModalDateKey = closure.dateKey;
      activeModalSummary = closure.summary; // summary CONGELADO (no toca db.movements)
      rateRef = closure.rateAtClose || rateRef;
      prefillCount = closure.countedBreakdown;
      prefillObs = closure.obs || '';
      document.getElementById('cierreModalTitle').innerHTML = `${uiIcon('lock')} Arqueo ${escapeHtml(closure.dateKey)}`;
      document.getElementById('cierreModeHint').textContent = 'Completa o ajusta el conteo físico usando el resumen congelado de este cierre.';
    } else {
      activeReconcileId = null;
      activeModalDateKey = getLocalDateKey();
      activeModalSummary = buildNativeClosureSummary(db.movements, activeModalDateKey);
      document.getElementById('cierreModalTitle').innerHTML = `${uiIcon('lock')} Cierre y Arqueo (${escapeHtml(activeModalDateKey)})`;
      document.getElementById('cierreModeHint').innerHTML = 'Comparación exacta <strong>por moneda nativa</strong>: USD contra USD y Bs contra Bs (sin distorsión por cambio de tasa).';
    }

    const s = activeModalSummary;
    document.getElementById('sysEfUsd').textContent = formatUsd(s.sysEfUsd);
    document.getElementById('sysEfBs').textContent = formatBs(s.sysEfBs);
    document.getElementById('sysPuntoBs').textContent = formatBs(s.sysPuntoBs);
    document.getElementById('sysPmBs').textContent = formatBs(s.sysPmBs);
    document.getElementById('sysPmBreakdown').textContent = s.sysPmOutBs > 0
      ? `Recibido ${formatBs(s.sysPmInBs)} − Vueltos ${formatBs(s.sysPmOutBs)}`
      : `Recibido ${formatBs(s.sysPmInBs)}`;
    document.getElementById('sysFiadoUsd').textContent = formatUsd(s.sysFiadoUsd);

    const refTotalUsd = round2(s.sysEfUsd + (s.sysEfBs + s.sysPuntoBs + s.sysPmBs) / rateRef);
    document.getElementById('cierreRefRate').textContent = rateRef.toFixed(2);
    document.getElementById('cierreRefTotalUsd').textContent = formatUsd(refTotalUsd);

    const pmWrap = document.getElementById('cierrePmList');
    const inItems = s.pmInItems || [];
    const outItems = s.pmOutItems || [];
    if (inItems.length === 0 && outItems.length === 0) {
      pmWrap.innerHTML = '<div class="text-muted">No se registraron pagos móviles en este período.</div>';
    } else {
      const renderPmItem = (it, isOut) => `
        <label class="check-row" style="margin-bottom:6px;">
          <input type="checkbox">
          <div style="flex:1; min-width:0;">
            <div class="fw-bold">${isOut ? 'Vuelto enviado' : 'Ingreso'} • Ref: ${escapeHtml(it.ref)}</div>
            <div class="text-muted" style="font-size:11px;">${escapeHtml(it.time)} • #${escapeHtml(it.receiptNo)} • ${escapeHtml(it.customer)}</div>
          </div>
          <strong class="${isOut ? 'text-danger' : 'text-success'}">${isOut ? '-' : '+'}${formatBs(it.bs)}</strong>
        </label>`;
      pmWrap.innerHTML = [
        ...inItems.map((i) => renderPmItem(i, false)),
        ...outItems.map((i) => renderPmItem(i, true))
      ].join('');
    }

    document.getElementById('cierreEfectivoUsd').value = prefillCount ? prefillCount.efUsd.toFixed(2) : '';
    document.getElementById('cierreEfectivoBs').value = prefillCount ? prefillCount.efBs.toFixed(2) : '';
    document.getElementById('cierrePuntoBs').value = prefillCount ? prefillCount.puntoBs.toFixed(2) : '';
    document.getElementById('cierrePagoMovilBs').value = prefillCount ? prefillCount.pmBs.toFixed(2) : '';
    document.getElementById('cierreObs').value = prefillObs;

    updateLiveCierreDiffs();
    openModal('cierreModal');
  }

  function handleAutoFillPhysical() {
    if (!activeModalSummary) return;
    document.getElementById('cierreEfectivoUsd').value = activeModalSummary.sysEfUsd.toFixed(2);
    document.getElementById('cierreEfectivoBs').value = activeModalSummary.sysEfBs.toFixed(2);
    document.getElementById('cierrePuntoBs').value = activeModalSummary.sysPuntoBs.toFixed(2);
    document.getElementById('cierrePagoMovilBs').value = activeModalSummary.sysPmBs.toFixed(2);
    document.querySelectorAll('#cierrePmList input[type="checkbox"]').forEach((cb) => { cb.checked = true; });
    updateLiveCierreDiffs();
  }

  function handleSaveCierre() {
    const readVal = (id) => {
      const s = String(document.getElementById(id)?.value ?? '').trim();
      if (!s) return 0;
      const n = parseLocaleNumber(s, { allowNegative: true });
      return Number.isFinite(n) ? n : NaN;
    };

    const efUsd = readVal('cierreEfectivoUsd');
    const efBs = readVal('cierreEfectivoBs');
    const puntoBs = readVal('cierrePuntoBs');
    const pmBs = readVal('cierrePagoMovilBs');
    if ([efUsd, efBs, puntoBs, pmBs].some((x) => Number.isNaN(x))) {
      showToast('Revisa que todos los montos contados sean números válidos.', 'warning');
      return;
    }

    const obs = document.getElementById('cierreObs').value;
    const db = getDb();
    let res;

    if (activeReconcileId) {
      res = reconcileClosureInDb(db, activeReconcileId, {
        countedBreakdown: { efUsd, efBs, puntoBs, pmBs },
        obs
      });
    } else {
      res = executeClosureInDb(db, {
        dateKey: activeModalDateKey || getLocalDateKey(),
        countedBreakdown: { efUsd, efBs, puntoBs, pmBs },
        obs,
        isAutomatic: false
      });
    }

    if (!res.ok) {
      showToast(res.error, 'danger');
      return;
    }

    ctx.saveAndNotify();
    closeModal('cierreModal');
    renderToday();
    if (document.getElementById('historyModal')?.classList.contains('active')) {
      renderHistoryList();
    }
    shareTextNativeOrCopy(buildClosureWhatsAppText(res.closure, db.config));
    showToast(activeReconcileId ? 'Arqueo actualizado' : 'Cierre guardado y listo para compartir', 'success');
    activeReconcileId = null;
  }

  function renderHistoryList() {
    const wrap = document.getElementById('closureHistoryList');
    if (!wrap) return;
    const history = getDb().closureHistory || [];
    if (history.length === 0) {
      wrap.innerHTML = renderEmptyState({
        icon: 'history',
        title: 'Sin cierres aún',
        message: 'Cuando ejecutes tu primer cierre diario aparecerá guardado aquí.'
      });
      return;
    }

    wrap.innerHTML = history.map((h) => {
      const s = h.summary || {};
      const badge = h.reconciled
        ? '<span class="badge badge-success">Arqueado</span>'
        : '<span class="badge badge-warning">Pendiente de arqueo</span>';
      const diffsRow = h.reconciled && h.diffs
        ? `<div class="text-muted mt-1" style="font-size:11px;">Dif: ${formatUsd(h.diffs.efUsd)} | ${formatBs(h.diffs.efBs)} | Pto ${formatBs(h.diffs.puntoBs)} | PM ${formatBs(h.diffs.pmBs)}</div>`
        : '';

      return `
        <div class="card-inner">
          <div class="btn-row mb-1" style="justify-content:space-between;">
            <strong style="font-size:13.5px;">${uiIcon('calendar', 'ui-icon-sm')} ${escapeHtml(h.dateKey)}</strong>
            ${badge}
          </div>
          <div class="text-muted mb-1" style="font-size:11.5px;">
            ${escapeHtml(h.cashier)} • Tasa ref: ${(h.rateAtClose || 1).toFixed(2)} Bs/$
          </div>
          <div style="font-size:12px;">
            Ef $: <strong>${formatUsd(s.sysEfUsd)}</strong> • Ef Bs: <strong>${formatBs(s.sysEfBs)}</strong> • Pto: <strong>${formatBs(s.sysPuntoBs)}</strong> • PM: <strong>${formatBs(s.sysPmBs)}</strong>
          </div>
          ${diffsRow}
          ${h.obs ? `<div class="text-muted mt-1" style="font-size:11px;">Obs: ${escapeHtml(h.obs)}</div>` : ''}
          <div class="btn-row mt-2">
            <button type="button" class="btn ${h.reconciled ? 'btn-outline' : 'btn-warning'} btn-sm" style="flex:1;" data-reconcile-closure="${escapeHtml(String(h.id))}" data-is-reconciled="${h.reconciled ? '1' : '0'}">
              ${h.reconciled ? 'Reabrir arqueo' : 'Completar arqueo'}
            </button>
            <button type="button" class="btn btn-outline btn-sm" data-share-closure="${escapeHtml(String(h.id))}">
              ${uiIcon('send')} Compartir
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  function openHistoryModal() {
    renderHistoryList();
    openModal('historyModal');
  }

  function runAutoCloseCheck() {
    const db = getDb();
    const res = evaluateAutoClose(db, {
      readStorage: ctx.readStorage,
      writeStorage: ctx.writeStorage
    });

    if (res.overdue && res.overdue.closedCount > 0) {
      ctx.saveAndNotify();
      renderToday();
      showToast(`Se cerraron automáticamente ${res.overdue.closedCount} día(s) atrasado(s) (pendiente de arqueo).`, 'warning', 4500);
    }

    if (res.action === 'warn') {
      document.getElementById('autoCloseAlertMsg').textContent =
        `Faltan 15 minutos para el cierre automático (${res.time}). ¿Deseas hacer el arqueo ahora o posponerlo?`;
      openModal('autoCloseAlertModal');
    } else if (res.action === 'auto_closed') {
      ctx.saveAndNotify();
      renderToday();
      showToast('Cierre automático guardado (pendiente de arqueo físico).', 'warning', 4000);
    } else if (res.action === 'skipped_empty') {
      // solo marcó la fecha como atendida
    }
  }

  function bindEvents() {
    document.getElementById('btnOpenCierre')?.addEventListener('click', () => openCierreModal());
    document.getElementById('btnOpenHistory')?.addEventListener('click', openHistoryModal);
    document.getElementById('btnAutoFillPhysical')?.addEventListener('click', handleAutoFillPhysical);
    document.getElementById('btnSaveAndShareCierre')?.addEventListener('click', handleSaveCierre);

    ['cierreEfectivoUsd', 'cierreEfectivoBs', 'cierrePuntoBs', 'cierrePagoMovilBs'].forEach((id) => {
      document.getElementById(id)?.addEventListener('input', updateLiveCierreDiffs);
    });

    document.getElementById('btnAutoCloseNow')?.addEventListener('click', () => {
      closeModal('autoCloseAlertModal');
      openCierreModal();
    });
    document.getElementById('btnAutoClosePostpone')?.addEventListener('click', () => {
      closeModal('autoCloseAlertModal');
      const db = getDb();
      if (/^\d{2}:\d{2}$/.test(db.config.autoCloseTime || '')) {
        let [h, m] = db.config.autoCloseTime.split(':').map(Number);
        m += 15;
        if (m >= 60) {
          h = (h + 1) % 24;
          m -= 60;
        }
        db.config.autoCloseTime = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
        ctx.removeStorage(`${AUTO_WARN_PREFIX}${getLocalDateKey()}`);
        ctx.saveAndNotify();
        showToast(`Cierre pospuesto a las ${db.config.autoCloseTime}`, 'info');
      }
    });

    document.addEventListener('click', async (e) => {
      const rankBtn = e.target.closest('[data-rank-tab]');
      if (rankBtn) {
        activeRankTab = rankBtn.getAttribute('data-rank-tab');
        document.querySelectorAll('[data-rank-tab]').forEach((b) => {
          b.classList.toggle('active', b === rankBtn);
        });
        renderRankings();
        return;
      }
      const movRow = e.target.closest('[data-open-mov-id]');
      if (movRow) {
        const mov = getDb().movements.find((m) => String(m.id) === String(movRow.getAttribute('data-open-mov-id')));
        if (mov && typeof ctx.onOpenReceipt === 'function') ctx.onOpenReceipt(mov);
        return;
      }
      const recBtn = e.target.closest('[data-reconcile-closure]');
      if (recBtn) {
        const cid = recBtn.getAttribute('data-reconcile-closure');
        const wasReconciled = recBtn.getAttribute('data-is-reconciled') === '1';
        if (wasReconciled) {
          const ok = await confirmDialog({
            title: 'Reabrir arqueo',
            message: 'Solo podrás editar el conteo físico y observaciones; el resumen del sistema permanece congelado.',
            confirmText: 'Reabrir',
            cancelText: 'Cancelar',
            variant: 'warning'
          });
          if (!ok) return;
        }
        closeModal('historyModal');
        openCierreModal({ closureId: cid });
        return;
      }
      const shareBtn = e.target.closest('[data-share-closure]');
      if (shareBtn) {
        const cid = shareBtn.getAttribute('data-share-closure');
        const c = (getDb().closureHistory || []).find((x) => String(x.id) === String(cid));
        if (c) shareTextNativeOrCopy(buildClosureWhatsAppText(c, getDb().config));
        return;
      }
      if (e.target.closest('[data-banner-action="openHistory"]')) {
        openHistoryModal();
        return;
      }
      const emptyBtn = e.target.closest('[data-empty-action="goSell"]');
      if (emptyBtn) {
        switchTab('vender');
      }
    });
  }

  bindEvents();

  return {
    renderToday,
    openCierreModal,
    openHistoryModal,
    runAutoCloseCheck
  };
}