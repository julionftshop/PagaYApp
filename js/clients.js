/**
- PagaYApp POS — Clientes, Fiados, Ledger y Abonos USD/Bs (v3.1)
 *
- Reutiliza las funciones de cobro de js/pos.js:
- - getNativeCurrencyForMethod
- - validateSinglePayment
- - buildSinglePaymentBreakdown
 *
- Reglas:
- - Deudas ancladas en USD, abonos en USD o Bs con conversión en vivo.
- - Bloqueo duro de sobrepago (con botón "Usar saldo exacto").
- - No permite eliminar cliente con deuda > MONEY_EPS.
- - Cero handlers inline (data-* + delegación de eventos).
 */
import {
  MONEY_EPS,
  escapeHtml,
  formatBs,
  formatUsd,
  generateId,
  getLocalDateKey,
  getLocalTimeStr,
  normalizeText,
  parseLocaleNumber,
  round2
} from './utils.js';
import { getNextReceiptNumber } from './state.js';
import {
  buildSinglePaymentBreakdown,
  getNativeCurrencyForMethod,
  validateSinglePayment
} from './pos.js';
import {
  closeModal,
  confirmDialog,
  openModal,
  renderEmptyState,
  shareTextNativeOrCopy,
  showToast,
  uiIcon
} from './ui.js';
/* -------------------------------------------------------------------------- */
/* Lógica pura exportada (testeable sin DOM)                                  */
/* -------------------------------------------------------------------------- */
export function validateAndBuildClientInput({ name, phone }) {
  const trimmedName = String(name ?? '').trim();
  if (!trimmedName) {
    return { ok: false, error: 'Escribe el nombre del cliente.' };
  }
  return {
    ok: true,
    data: {
      name: trimmedName,
      phone: String(phone ?? '').trim()
    }
  };
}
export function canDeleteClient(client) {
  if (!client) return { ok: false, error: 'Cliente no encontrado.' };
  const debt = round2(Number(client.debt) || 0);
  if (debt > MONEY_EPS) {
    return {
      ok: false,
      error: `No puedes eliminar a "${client.name}" porque tiene un saldo pendiente de ${formatUsd(debt)}.`
    };
  }
  return { ok: true };
}
/**
- Registra un abono en USD o Bs reutilizando las utilidades de cobro de js/pos.js.
- Aplica bloqueo duro ante sobrepago (> debt + MONEY_EPS).
 */
export function registerAbonoInDb(db, {
  clientId,
  method = 'efectivo_usd',
  amountRaw = '',
  inputCurrency = null,
  refRaw = '',
  now = new Date()
}) {
  const client = (db.clients || []).find((c) => String(c.id) === String(clientId));
  if (!client) {
    return { ok: false, error: 'Cliente no encontrado.' };
  }
  const currentDebt = round2(Math.max(0, Number(client.debt) || 0));
  if (currentDebt <= MONEY_EPS) {
    return { ok: false, error: 'Este cliente no tiene saldo pendiente por abonar.' };
  }
  const rate = Number(db.config.rate) > 0 ? Number(db.config.rate) : 1;
  const effectiveCurrency = inputCurrency === 'BS' || inputCurrency === 'USD'
    ? inputCurrency
    : getNativeCurrencyForMethod(method);
  const payment = validateSinglePayment({
    method,
    amountRaw,
    inputCurrency: effectiveCurrency,
    refRaw,
    rate,
    required: true
  });
  if (!payment.ok) return payment;
  // Bloqueo duro de sobrepago (no se permiten saldos negativos / a favor en v3.1)
  if (payment.amountUsd > currentDebt + MONEY_EPS) {
    const debtBs = round2(currentDebt * rate);
    return {
      ok: false,
      overpaid: true,
      error: `El abono (${formatUsd(payment.amountUsd)}) supera el saldo pendiente de ${formatUsd(currentDebt)} (${formatBs(debtBs)}).`
    };
  }
  // Absorbe polvo de redondeo <= MONEY_EPS para dejar el saldo exactamente en $0.00
  const appliedUsd = Math.abs(payment.amountUsd - currentDebt) <= MONEY_EPS
    ? currentDebt
    : round2(payment.amountUsd);
  const newDebt = round2(Math.max(0, currentDebt - appliedUsd));
  // Breakdown en moneda nativa usando helper reutilizable de pos.js
  const breakdown = buildSinglePaymentBreakdown({
    ...payment,
    amountUsd: appliedUsd,
    amountBs: payment.inputCurrency === 'BS' ? payment.nativeAmount : round2(appliedUsd * rate)
  });
  breakdown.clientBalanceAfter = newDebt;
  const movId = generateId('MOV');
  const receiptNo = getNextReceiptNumber(db);
  const dateKey = getLocalDateKey(now);
  const time = getLocalTimeStr(now);

 const movement = {
    id: movId,
    receiptNo,
    dateKey,
    time,
    status: 'active',
    type: 'abono',
    method: payment.method,
    customerName: client.name,
    customerPhone: client.phone || '',
    clientId: client.id,
    refNum: payment.refNum,
    rate,
    items: [],
    baseAmountUsd: appliedUsd,
    breakdown,
    note: `Abono de ${client.name}${payment.refNum ? ` (Ref #${payment.refNum})` : ''}`
  };
  client.debt = newDebt;
  if (!Array.isArray(client.ledger)) client.ledger = [];
  client.ledger.unshift({
    id: generateId('LDG'),
    movementId: movId,
    dateKey,
    time,
    type: 'abono',
    amountUsd: appliedUsd,
    nativeCurrency: payment.inputCurrency,
    nativeAmount: payment.nativeAmount,
    rate,
    method: payment.method,
    refNum: payment.refNum,
    balanceAfter: newDebt,
    note: `Abono #${receiptNo}${payment.refNum ? ` (Ref #${payment.refNum})` : ''}`
  });
  db.movements.unshift(movement);
  return { ok: true, movement, client, appliedUsd };
}
export function buildClientStatementText(client, cfg) {
  const rate = Number(cfg.rate) > 0 ? Number(cfg.rate) : 1;
  const debtUsd = round2(Number(client.debt) || 0);
  const debtBs = round2(debtUsd * rate);
  const ledger = Array.isArray(client.ledger) ? client.ledger.slice(0, 10) : [];
  const historyLines = ledger.length > 0
    ? ledger
        .map((e) => {
          const sign = e.type === 'fiado' ? '+' : e.type === 'abono' ? '-' : '•';
          const tag = e.type === 'fiado' ? 'Fiado' : e.type === 'abono' ? 'Abono' : 'Anulación';
          return `• ${e.dateKey} | ${tag}: ${sign}${formatUsd(e.amountUsd)} (Saldo: ${formatUsd(e.balanceAfter)})`;
        })
        .join('\n')
    : '• Sin movimientos registrados.';
  return (
    `*ESTADO DE CUENTA - ${cfg.bizName || 'Mi Negocio'}*\n` +
    `Cliente: *${client.name}*\n` +
    `Saldo actual: *${formatUsd(debtUsd)}* (${formatBs(debtBs)} a tasa ${rate.toFixed(2)})\n\n` +
    `*Últimos movimientos:*\n${historyLines}\n\n` +
    `_Gracias por tu preferencia_`
  );
}
/* -------------------------------------------------------------------------- */
/* Controlador DOM / UI                                                       */
/* -------------------------------------------------------------------------- */
export function createClientsController(ctx) {
  let activeClientId = null;
  let creatingFromCart = false;
  let abonoInputCurrency = 'USD';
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
  function renderClients() {
    const db = getDb();
    const rate = db.config.rate || 1;
    const totalDebt = round2(db.clients.reduce((acc, c) => acc + (Number(c.debt) || 0), 0));
    const totalEl = document.getElementById('totalDebtDisplay');
    const totalBsEl = document.getElementById('totalDebtBs');
    if (totalEl) totalEl.textContent = formatUsd(totalDebt);
    if (totalBsEl) totalBsEl.textContent = formatBs(round2(totalDebt * rate));
    const list = document.getElementById('clientsList');
    if (!list) return;
    if (db.clients.length === 0) {
      list.innerHTML = renderEmptyState({
        icon: 'users',
        title: 'Sin clientes registrados',
        message: 'Registra a tus clientes habituales para llevar el control de fiados y abonos en USD.',
        actionText: 'Registrar primer cliente',
        actionName: 'newClient'
      });
      return;
    }
    const q = normalizeText((document.getElementById('searchClient') || {}).value || '');
    const filtered = db.clients.filter((c) => !q || normalizeText(c.name).includes(q) || normalizeText(c.phone).includes(q));
    if (filtered.length === 0) {
      list.innerHTML = renderEmptyState({
        icon: 'search',
        title: 'Sin coincidencias',
        message: 'No encontramos clientes con esa búsqueda.',
        actionText: 'Limpiar búsqueda',
        actionName: 'clearClientSearch'
      });
      return;
    }

  list.innerHTML = filtered.map((c) => {
      const debt = round2(Number(c.debt) || 0);
      const hasDebt = debt > MONEY_EPS;
      return `
        <div class="list-row is-clickable" data-open-client-id="${escapeHtml(String(c.id))}">
          <div class="list-main">
            <div class="fw-bold" style="font-size:14px;">${escapeHtml(c.name)}</div>
            <div class="text-muted" style="font-size:12px;">${escapeHtml(c.phone || 'Sin teléfono')}</div>
          </div>
          <div class="list-right">
            <div>
              <div class="fw-extrabold ${hasDebt ? 'text-warning' : 'text-success'}">${formatUsd(debt)}</div>
              <div class="text-muted" style="font-size:11px;">${formatBs(round2(debt * rate))}</div>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }
  function openClientModal(clientId = null, { fromCart = false } = {}) {
    creatingFromCart = fromCart;
    showInlineError('clientError', '');
    if (clientId != null) {
      const c = getDb().clients.find((x) => String(x.id) === String(clientId));
      if (!c) return;
      document.getElementById('clientModalTitle').textContent = 'Editar Cliente';
      document.getElementById('editClientId').value = String(c.id);
      document.getElementById('clientName').value = c.name;
      document.getElementById('clientPhone').value = c.phone || '';
      document.getElementById('deleteClientBtn').classList.remove('hidden');
    } else {
      document.getElementById('clientModalTitle').textContent = 'Registrar Cliente';
      document.getElementById('editClientId').value = '';
      document.getElementById('clientName').value = '';
      document.getElementById('clientPhone').value = '';
      document.getElementById('deleteClientBtn').classList.add('hidden');
    }
    openModal('clientModal');
  }
  function handleSaveClient() {
    const db = getDb();
    const editId = document.getElementById('editClientId').value;
    const res = validateAndBuildClientInput({
      name: document.getElementById('clientName').value,
      phone: document.getElementById('clientPhone').value
    });
    if (!res.ok) {
      showInlineError('clientError', res.error);
      return;
    }
    if (editId) {
      const c = db.clients.find((x) => String(x.id) === String(editId));
      if (c) Object.assign(c, res.data);
      showToast('Cliente actualizado', 'success');
    } else {
      const newClient = {
        id: generateId('CLI'),
        ...res.data,
        debt: 0,
        ledger: []
      };
      db.clients.push(newClient);
      showToast('Cliente guardado', 'success');
      if (creatingFromCart) {
        creatingFromCart = false;
        if (typeof ctx.onClientCreatedFromCart === 'function') {
          ctx.onClientCreatedFromCart(newClient.id);
        }
      }
    }
    ctx.saveAndNotify();
    renderClients();
    closeModal('clientModal');
  }
  async function handleDeleteClient() {
    const editId = document.getElementById('editClientId').value;
    if (!editId) return;
    const db = getDb();
    const c = db.clients.find((x) => String(x.id) === String(editId));
    const check = canDeleteClient(c);
    if (!check.ok) {
      showInlineError('clientError', check.error);
      return;
    }
    const accepted = await confirmDialog({
      title: 'Eliminar cliente',
      message: `¿Eliminar a "${c.name}" y su historial de fiados?`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      variant: 'danger'
    });
    if (!accepted) return;
    db.clients = db.clients.filter((x) => String(x.id) !== String(editId));
    ctx.saveAndNotify();
    renderClients();
    closeModal('clientModal');
    showToast('Cliente eliminado', 'info');
  }
  function renderLedger(client) {
    const list = document.getElementById('clientLedgerList');
    if (!list) return;
    const ledger = Array.isArray(client.ledger) ? client.ledger : [];
    if (ledger.length === 0) {
      list.innerHTML = '<div class="text-muted" style="font-size:12.5px; padding:8px 0;">Sin movimientos registrados para este cliente.</div>';
      return;
    }
    list.innerHTML = ledger.map((entry) => {
      const badgeClass = entry.type === 'fiado'
        ? 'badge-warning'
        : entry.type === 'abono'
          ? 'badge-success'
          : 'badge-danger';
      const typeLabel = entry.type === 'fiado'
        ? 'FIADO'
        : entry.type === 'abono'
          ? 'ABONO'
          : 'ANULACIÓN';
      const nativeExtra = entry.nativeCurrency === 'BS'
        ? ` (${formatBs(entry.nativeAmount)} @ ${Number(entry.rate || 1).toFixed(2)})`
        : '';

    return `
        <div class="list-row">
          <div class="list-main">
            <div class="prod-tags mb-1">
              <span class="badge ${badgeClass}">${typeLabel}</span>
              <span class="text-muted" style="font-size:11px;">${escapeHtml(entry.dateKey)} • ${escapeHtml(entry.time)}</span>
            </div>
            <div style="font-size:12.5px; font-weight:600;">${escapeHtml(entry.note || typeLabel)}</div>
            <div class="text-muted" style="font-size:11px;">Saldo tras mov: <strong>${formatUsd(entry.balanceAfter)}</strong>${escapeHtml(nativeExtra)}</div>
          </div>
          <div class="list-right">
            <strong class="${entry.type === 'abono' ? 'text-success' : entry.type === 'fiado' ? 'text-warning' : 'text-danger'}">
              ${entry.type === 'abono' ? '-' : ''}${formatUsd(entry.amountUsd)}
            </strong>
          </div>
        </div>
      `;
    }).join('');
  }
  function syncAbonoCurrencyUI() {
    const method = document.getElementById('abonoMethod').value;
    const isUsdOnly = method === 'efectivo_usd';
    const toggleWrap = document.getElementById('abonoCurrencyToggleWrap');
    toggleWrap.classList.toggle('hidden', isUsdOnly);
    if (isUsdOnly) {
      abonoInputCurrency = 'USD';
    } else {
      toggleWrap.querySelectorAll('[data-abono-currency]').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-abono-currency') === abonoInputCurrency);
      });
    }
    document.getElementById('abonoRefArea').classList.toggle('hidden', method !== 'pagomovil');
    document.getElementById('abonoAmountLabel').textContent =
      abonoInputCurrency === 'BS' ? 'Monto del abono (Bs)' : 'Monto del abono ($ USD)';
    updateAbonoPreview();
  }
  function updateAbonoPreview() {
    const hint = document.getElementById('abonoEquivalentHint');
    if (!hint) return;
    const db = getDb();
    const rate = db.config.rate || 1;
    const raw = document.getElementById('abonoAmount').value;
    if (!raw.trim()) {
      hint.textContent = 'Equivalente: —';
      return;
    }
    const val = parseLocaleNumber(raw);
    if (!Number.isFinite(val) || val < 0) {
      hint.textContent = 'Monto inválido.';
      return;
    }
    if (abonoInputCurrency === 'BS') {
      hint.textContent = `Equivalente a descontar: ${formatUsd(round2(val / rate))} (tasa ${rate.toFixed(2)})`;
    } else {
      hint.textContent = `Equivalente en Bs: ${formatBs(round2(val * rate))} (tasa ${rate.toFixed(2)})`;
    }
  }
  function openClientDetail(clientId) {
    const db = getDb();
    const c = db.clients.find((x) => String(x.id) === String(clientId));
    if (!c) return;
    activeClientId = c.id;
    const rate = db.config.rate || 1;
    document.getElementById('detailClientName').textContent = c.name;
    document.getElementById('detailClientDebt').textContent = formatUsd(c.debt);
    document.getElementById('detailClientDebtBs').textContent = formatBs(round2(c.debt * rate));
    document.getElementById('abonoMethod').value = 'efectivo_usd';
    abonoInputCurrency = 'USD';
    document.getElementById('abonoAmount').value = '';
    document.getElementById('abonoRefNum').value = '';
    showInlineError('abonoError', '');
    syncAbonoCurrencyUI();
    renderLedger(c);
    openModal('clientDetailModal');
  }
  function handleUseExactBalance() {
    const db = getDb();
    const c = db.clients.find((x) => String(x.id) === String(activeClientId));
    if (!c) return;
    const rate = db.config.rate || 1;
    const val = abonoInputCurrency === 'BS' ? round2(c.debt * rate) : round2(c.debt);
    document.getElementById('abonoAmount').value = val.toFixed(2);
    showInlineError('abonoError', '');
    updateAbonoPreview();
  }
  function handleRegisterAbono() {
    const db = getDb();
    const res = registerAbonoInDb(db, {
      clientId: activeClientId,
      method: document.getElementById('abonoMethod').value,
      amountRaw: document.getElementById('abonoAmount').value,
      inputCurrency: abonoInputCurrency,
      refRaw: document.getElementById('abonoRefNum').value
    });
    if (!res.ok) {
      showInlineError('abonoError', res.error);
      return;
    }
    ctx.saveAndNotify();
    renderClients();
    closeModal('clientDetailModal');
    showToast(`Abono registrado (${formatUsd(res.appliedUsd)})`, 'success');
    if (typeof ctx.onAbonoRegistered === 'function') ctx.onAbonoRegistered(res.movement);
  }
  function bindEvents() {
    document.getElementById('searchClient')?.addEventListener('input', renderClients);
    document.getElementById('btnNewClient')?.addEventListener('click', () => openClientModal(null));
    document.getElementById('btnSaveClient')?.addEventListener('click', handleSaveClient);
    document.getElementById('deleteClientBtn')?.addEventListener('click', handleDeleteClient);
    document.getElementById('btnEditActiveClient')?.addEventListener('click', () => {
      closeModal('clientDetailModal');
      openClientModal(activeClientId);
    });
    document.getElementById('abonoMethod')?.addEventListener('change', () => {
      const m = document.getElementById('abonoMethod').value;
      abonoInputCurrency = getNativeCurrencyForMethod(m);
      showInlineError('abonoError', '');
      syncAbonoCurrencyUI();
    });
    document.getElementById('abonoAmount')?.addEventListener('input', () => {
      showInlineError('abonoError', '');
      updateAbonoPreview();
    });
    document.getElementById('btnUseExactBalance')?.addEventListener('click', handleUseExactBalance);
    document.getElementById('btnRegisterAbono')?.addEventListener('click', handleRegisterAbono);
    document.getElementById('btnShareDebtWhatsApp')?.addEventListener('click', () => {
      const c = getDb().clients.find((x) => String(x.id) === String(activeClientId));
      if (c) shareTextNativeOrCopy(buildClientStatementText(c, getDb().config));
    });

   document.addEventListener('click', (e) => {
      const openRow = e.target.closest('[data-open-client-id]');
      if (openRow) {
        openClientDetail(openRow.getAttribute('data-open-client-id'));
        return;
      }
      const curBtn = e.target.closest('[data-abono-currency]');
      if (curBtn) {
        abonoInputCurrency = curBtn.getAttribute('data-abono-currency');
        showInlineError('abonoError', '');
        syncAbonoCurrencyUI();
        return;
      }
      const emptyBtn = e.target.closest('[data-empty-action]');
      if (emptyBtn) {
        const action = emptyBtn.getAttribute('data-empty-action');
        if (action === 'newClient') openClientModal(null);
        else if (action === 'clearClientSearch') {
          const inp = document.getElementById('searchClient');
          if (inp) inp.value = '';
          renderClients();
        }
      }
    });
  }
  bindEvents();
  return {
    renderClients,
    openClientModal,
    openClientDetail
  };
}