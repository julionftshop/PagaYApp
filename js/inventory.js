/**
- PagaYApp POS — Inventario, Categorías y Catálogo (v3.1)
 *
- Incluye:
- - Categorías reales con renombrado en cascada y eliminación moviendo productos a 'Otros' (protegida)
- - Asistente de Recargo % sobre costo (sin Infinity/NaN; 'Sin costo' si cost === 0)
- - Bloqueo total de productos agotados en Vender y Catálogo
- - Cero handlers inline (data-* + delegación de eventos)
 */

import {
  PROTECTED_CATEGORY,
  calcMarkupPct,
  calcPriceFromMarkup,
  escapeHtml,
  formatBs,
  formatQty,
  formatUsd,
  generateId,
  normalizeText,
  parseLocaleNumber,
  round2,
  round3
} from './utils.js';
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

export function getStockStatus(product, defaultThreshold = 3) {
  const stock = Number(product?.stock) || 0;
  const threshold = Number.isFinite(Number(product?.lowStockMin))
    ? Number(product.lowStockMin)
    : Number(defaultThreshold);
  if (stock <= 0) return { status: 'out', threshold, label: 'Agotado' };
  if (stock <= threshold) {
    return {
      status: 'low',
      threshold,
      label: `Stock bajo: ${formatQty(stock, product.unit)}`
    };
  }
  return {
    status: 'ok',
    threshold,
    label: `Stock: ${formatQty(stock, product.unit)}`
  };
}

/**
- Formatea el Recargo % sobre costo sin devolver nunca Infinity ni NaN.
 */
export function formatMarkupLabel(cost, price) {
  const c = Number(cost);
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) {
    return { text: '—', pct: null, tone: 'neutral' };
  }
  if (!Number.isFinite(c) || c <= 0) {
    return { text: 'Sin costo', pct: null, tone: 'neutral' };
  }
  const pct = calcMarkupPct(c, p);
  if (pct === null) {
    return { text: '—', pct: null, tone: 'neutral' };
  }
  if (pct < 0) {
    return { text: `${pct.toFixed(1)}% (Bajo costo)`, pct, tone: 'danger' };
  }
  return { text: `${pct.toFixed(1)}%`, pct, tone: 'success' };
}

export function filterProducts(products, { query = '', category = 'todas', unit = 'todas' } = {}) {
  const q = normalizeText(query);
  const list = Array.isArray(products) ? products : [];
  return list.filter((p) => {
    const matchQuery = !q || normalizeText(p.name).includes(q) || normalizeText(p.category).includes(q);
    const matchCat = category === 'todas' || normalizeText(p.category || PROTECTED_CATEGORY) === normalizeText(category);
    const matchUnit = unit === 'todas' || (p.unit || 'unidad') === unit;
    return matchQuery && matchCat && matchUnit;
  });
}

export function validateAndBuildProductInput({
  name,
  category,
  unit,
  costRaw,
  priceRaw,
  stockRaw,
  validCategories = [PROTECTED_CATEGORY]
}) {
  const trimmedName = String(name ?? '').trim();
  if (!trimmedName) {
    return { ok: false, error: 'Escribe el nombre del producto.' };
  }

  const price = parseLocaleNumber(priceRaw);
  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, error: 'Ingresa un precio de venta válido mayor a 0.' };
  }

  const costStr = String(costRaw ?? '').trim();
  let cost = 0;
  if (costStr !== '') {
    const parsedCost = parseLocaleNumber(costStr);
    if (!Number.isFinite(parsedCost) || parsedCost < 0) {
      return { ok: false, error: 'El costo debe ser un número válido mayor o igual a 0.' };
    }
    cost = round2(parsedCost);
  }

  const stockStr = String(stockRaw ?? '').trim();
  let stock = 0;
  if (stockStr !== '') {
    const parsedStock = parseLocaleNumber(stockStr);
    if (!Number.isFinite(parsedStock) || parsedStock < 0) {
      return { ok: false, error: 'La existencia debe ser un número válido mayor o igual a 0.' };
    }
    stock = round3(parsedStock);
  }

  const safeUnit = unit === 'kg' ? 'kg' : 'unidad';
  const matchedCat = validCategories.find((c) => normalizeText(c) === normalizeText(category));

  return {
    ok: true,
    data: {
      name: trimmedName,
      category: matchedCat || PROTECTED_CATEGORY,
      unit: safeUnit,
      cost,
      price: round2(price),
      stock
    }
  };
}

export function addCategoryToDb(db, rawName) {
  const label = String(rawName ?? '').trim();
  if (!label) return { ok: false, error: 'Escribe un nombre para la categoría.' };

  const cats = db.config.categories || [];
  const norm = normalizeText(label);
  if (cats.some((c) => normalizeText(c) === norm)) {
    return { ok: false, error: `La categoría "${label}" ya existe.` };
  }

  // Insertar antes de 'Otros' para mantener 'Otros' siempre al final
  const otrosIdx = cats.findIndex((c) => normalizeText(c) === normalizeText(PROTECTED_CATEGORY));
  if (otrosIdx >= 0) {
    cats.splice(otrosIdx, 0, label);
  } else {
    cats.push(label, PROTECTED_CATEGORY);
  }
  db.config.categories = cats;
  return { ok: true, category: label };
}

export function renameCategoryInDb(db, oldName, rawNewName) {
  const oldLabel = String(oldName ?? '').trim();
  const newLabel = String(rawNewName ?? '').trim();

  if (normalizeText(oldLabel) === normalizeText(PROTECTED_CATEGORY)) {
    return { ok: false, error: `La categoría "${PROTECTED_CATEGORY}" está protegida y no se puede renombrar.` };
  }
  if (!newLabel) {
    return { ok: false, error: 'El nuevo nombre de categoría no puede estar vacío.' };
  }

  const cats = db.config.categories || [];
  const idx = cats.findIndex((c) => normalizeText(c) === normalizeText(oldLabel));
  if (idx === -1) {
    return { ok: false, error: 'Categoría no encontrada.' };
  }

  const duplicateIdx = cats.findIndex((c, i) => i !== idx && normalizeText(c) === normalizeText(newLabel));
  if (duplicateIdx !== -1) {
    return { ok: false, error: `Ya existe otra categoría llamada "${cats[duplicateIdx]}".` };
  }

  const previousExact = cats[idx];
  cats[idx] = newLabel;
  db.config.categories = cats;

  // Renombrado en cascada sobre todos los productos existentes
  let updatedCount = 0;
  (db.products || []).forEach((p) => {
    if (normalizeText(p.category) === normalizeText(previousExact)) {
      p.category = newLabel;
      updatedCount += 1;
    }
  });

  return { ok: true, oldName: previousExact, newName: newLabel, updatedCount };
}

export function deleteCategoryInDb(db, categoryName) {
  const label = String(categoryName ?? '').trim();
  if (normalizeText(label) === normalizeText(PROTECTED_CATEGORY)) {
    return { ok: false, error: `La categoría "${PROTECTED_CATEGORY}" está protegida y no se puede eliminar.` };
  }

  const cats = db.config.categories || [];
  const idx = cats.findIndex((c) => normalizeText(c) === normalizeText(label));
  if (idx === -1) {
    return { ok: false, error: 'Categoría no encontrada.' };
  }

  const removedExact = cats[idx];
  cats.splice(idx, 1);
  if (!cats.some((c) => normalizeText(c) === normalizeText(PROTECTED_CATEGORY))) {
    cats.push(PROTECTED_CATEGORY);
  }
  db.config.categories = cats;

  let movedCount = 0;
  (db.products || []).forEach((p) => {
    if (normalizeText(p.category) === normalizeText(removedExact)) {
      p.category = PROTECTED_CATEGORY;
      movedCount += 1;
    }
  });

  return { ok: true, removedName: removedExact, movedCount };
}

/* -------------------------------------------------------------------------- */
/* Controlador DOM / UI del módulo                                            */
/* -------------------------------------------------------------------------- */

export function createInventoryController(ctx) {
  const filters = {
    sell: { category: 'todas', unit: 'todas' },
    catalog: { category: 'todas', unit: 'todas' },
    inventory: { category: 'todas', unit: 'todas' }
  };

  let editingCategoryName = null;
  let markupSyncLock = false;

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

  function renderFilterPills(containerId, scope) {
    const wrap = document.getElementById(containerId);
    if (!wrap) return;
    const db = getDb();
    const state = filters[scope];
    const cats = db.config.categories || [PROTECTED_CATEGORY];

    const parts = [];
    const allActive = state.category === 'todas' && state.unit === 'todas';
    parts.push(`<button type="button" class="cat-pill ${allActive ? 'active' : ''}" data-filter-scope="${scope}" data-filter-type="all">Todas</button>`);
    parts.push(`<button type="button" class="cat-pill ${state.unit === 'unidad' ? 'active' : ''}" data-filter-scope="${scope}" data-filter-type="unit" data-filter-val="unidad">Unidad</button>`);
    parts.push(`<button type="button" class="cat-pill ${state.unit === 'kg' ? 'active' : ''}" data-filter-scope="${scope}" data-filter-type="unit" data-filter-val="kg">Por Kilo</button>`);

    cats.forEach((cat) => {
      const active = normalizeText(state.category) === normalizeText(cat);
      parts.push(`<button type="button" class="cat-pill ${active ? 'active' : ''}" data-filter-scope="${scope}" data-filter-type="category" data-filter-val="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`);
    });

    wrap.innerHTML = parts.join('');
  }

  function renderLowStockBanner() {
    const banner = document.getElementById('lowStockBanner');
    if (!banner) return;
    const db = getDb();
    const threshold = db.config.lowStockThreshold ?? 3;
    let outCount = 0;
    let lowCount = 0;
    db.products.forEach((p) => {
      const st = getStockStatus(p, threshold);
      if (st.status === 'out') outCount += 1;
      else if (st.status === 'low') lowCount += 1;
    });

    if (outCount === 0 && lowCount === 0) {
      setAlertBanner(banner, { text: '' });
      return;
    }

    const parts = [];
    if (lowCount > 0) parts.push(`${lowCount} con stock bajo`);
    if (outCount > 0) parts.push(`${outCount} agotado(s)`);
    setAlertBanner(banner, {
      type: outCount > 0 ? 'danger' : 'warning',
      icon: 'alert',
      text: `Inventario: ${parts.join(' y ')}.`,
      actionText: 'Revisar',
      actionId: 'goInventory'
    });
  }

  function renderProductCardHtml(p, rate, threshold, { context = 'sell' } = {}) {
    const isKg = p.unit === 'kg';
    const st = getStockStatus(p, threshold);
    const out = st.status === 'out';
    const bs = round2(p.price * rate);
    const stockClass = out ? 'stock-out' : st.status === 'low' ? 'stock-low' : '';
    const actionAttr = context === 'catalog' ? 'data-catalog-product-id' : 'data-sell-product-id';
    const cardTag = out ? 'div' : 'button';
    const btnTypeAttr = out ? 'aria-disabled="true"' : 'type="button"';

    return `
      <${cardTag} ${btnTypeAttr} class="product-card ${out ? 'out-of-stock' : ''}" ${out ? '' : `${actionAttr}="${escapeHtml(String(p.id))}"`} style="text-align:left; font-family:inherit; width:100%;">
        <div>
          <div class="prod-tags">
            <span class="prod-unit-tag">${isKg ? `${uiIcon('scale', 'ui-icon-sm')} Kg` : `${uiIcon('box', 'ui-icon-sm')} Unid`}</span>
            <span class="prod-unit-tag">${escapeHtml(p.category || PROTECTED_CATEGORY)}</span>
          </div>
          <div class="prod-name">${escapeHtml(p.name)}</div>
        </div>
        <div>
          <div class="prod-price-usd">${formatUsd(p.price)}${isKg ? ' <small style="font-size:11px; font-weight:600;">/Kg</small>' : ''}</div>
          <div class="prod-price-bs">${formatBs(bs)}</div>
        </div>
        <div class="prod-stock ${stockClass}">${escapeHtml(st.label)}</div>
      </${cardTag}>
    `;
  }

  function renderSellProducts() {
    renderLowStockBanner();
    renderFilterPills('sellCategoryPills', 'sell');

    const grid = document.getElementById('sellProductGrid');
    if (!grid) return;
    const db = getDb();
    const query = (document.getElementById('searchSell') || {}).value || '';

    if (db.products.length === 0) {
      grid.innerHTML = renderEmptyState({
        icon: 'box',
        title: 'Tu inventario está vacío',
        message: 'Agrega tus primeros productos para empezar a cobrar rápido en USD y Bs.',
        actionText: 'Agregar primer producto',
        actionName: 'newProduct'
      });
      return;
    }

    const items = filterProducts(db.products, { query, ...filters.sell });
    if (items.length === 0) {
      grid.innerHTML = renderEmptyState({
        icon: 'search',
        title: 'Sin resultados',
        message: 'No hay productos que coincidan con tu búsqueda o filtro.',
        actionText: 'Limpiar filtros',
        actionName: 'clearSellFilters'
      });
      return;
    }

    const rate = db.config.rate || 1;
    const threshold = db.config.lowStockThreshold ?? 3;
    grid.innerHTML = items.map((p) => renderProductCardHtml(p, rate, threshold, { context: 'sell' })).join('');
  }

  function renderCatalog() {
    renderFilterPills('catalogCategoryPills', 'catalog');

    const grid = document.getElementById('catalogGrid');
    if (!grid) return;
    const db = getDb();
    const query = (document.getElementById('searchCatalog') || {}).value || '';

    if (db.products.length === 0) {
      grid.innerHTML = renderEmptyState({
        icon: 'receipt',
        title: 'Catálogo vacío',
        message: 'Carga productos en Inventario para mostrarlos y compartir precios.',
        actionText: 'Agregar primer producto',
        actionName: 'newProduct'
      });
      return;
    }

    const items = filterProducts(db.products, { query, ...filters.catalog });
    if (items.length === 0) {
      grid.innerHTML = renderEmptyState({
        icon: 'search',
        title: 'Sin coincidencias',
        message: 'No encontramos productos en esta categoría.',
        actionText: 'Limpiar filtros',
        actionName: 'clearCatalogFilters'
      });
      return;
    }

    const rate = db.config.rate || 1;
    const threshold = db.config.lowStockThreshold ?? 3;
    grid.innerHTML = items.map((p) => renderProductCardHtml(p, rate, threshold, { context: 'catalog' })).join('');
  }

  function renderInventory() {
    renderFilterPills('inventoryCategoryPills', 'inventory');

    const list = document.getElementById('inventoryList');
    if (!list) return;
    const db = getDb();
    const query = (document.getElementById('searchProd') || {}).value || '';

    if (db.products.length === 0) {
      list.innerHTML = renderEmptyState({
        icon: 'box',
        title: 'Aún no tienes productos',
        message: 'Crea tu primer producto con costo, recargo % y existencia inicial.',
        actionText: 'Crear primer producto',
        actionName: 'newProduct',
        secondaryText: 'Restaurar respaldo JSON',
        secondaryName: 'importBackup'
      });
      return;
    }

    const items = filterProducts(db.products, { query, ...filters.inventory });
    if (items.length === 0) {
      list.innerHTML = renderEmptyState({
        icon: 'search',
        title: 'Sin resultados en inventario',
        message: 'Prueba con otro nombre o limpia los filtros activos.',
        actionText: 'Limpiar filtros',
        actionName: 'clearInventoryFilters'
      });
      return;
    }

    const threshold = db.config.lowStockThreshold ?? 3;
    list.innerHTML = items.map((p) => {
      const st = getStockStatus(p, threshold);
      const markup = formatMarkupLabel(p.cost, p.price);
      const stockBadge = st.status === 'out'
        ? 'badge-danger'
        : st.status === 'low'
          ? 'badge-warning'
          : 'badge-success';
      const markupBadge = markup.tone === 'danger'
        ? 'badge-danger'
        : markup.tone === 'success'
          ? 'badge-neutral'
          : 'badge-info';

      return `
        <div class="list-row">
          <div class="list-main">
            <div class="fw-bold" style="font-size:14px;">${escapeHtml(p.name)}</div>
            <div class="text-muted" style="font-size:11.5px;">
              ${escapeHtml(p.category || PROTECTED_CATEGORY)} • ${p.unit === 'kg' ? 'Kg' : 'Unid'} • Costo: ${formatUsd(p.cost)} • Venta: <strong class="text-accent">${formatUsd(p.price)}</strong>
            </div>
            <div class="prod-tags mt-1">
              <span class="badge ${stockBadge}">${escapeHtml(st.label)}</span>
              <span class="badge ${markupBadge}">Recargo: ${escapeHtml(markup.text)}</span>
            </div>
          </div>
          <div class="list-right">
            <button type="button" class="btn btn-outline btn-icon" data-edit-product-id="${escapeHtml(String(p.id))}" aria-label="Editar ${escapeHtml(p.name)}">
              ${uiIcon('edit')}
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  function populateCategorySelect(selected = PROTECTED_CATEGORY) {
    const sel = document.getElementById('prodCategory');
    if (!sel) return;
    const db = getDb();
    const cats = db.config.categories || [PROTECTED_CATEGORY];
    sel.innerHTML = cats
      .map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
      .join('');
    const matched = cats.find((c) => normalizeText(c) === normalizeText(selected)) || PROTECTED_CATEGORY;
    sel.value = matched;
  }

  function updateProductPricePreview() {
    const preview = document.getElementById('prodPricePreview');
    if (!preview) return;
    const db = getDb();
    const cost = parseLocaleNumber(document.getElementById('prodCost')?.value);
    const price = parseLocaleNumber(document.getElementById('prodPrice')?.value);
    const safePrice = Number.isFinite(price) && price > 0 ? price : 0;
    const safeCost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
    const bs = round2(safePrice * (db.config.rate || 1));
    const markup = formatMarkupLabel(safeCost, safePrice);
    preview.textContent = `Equivalente: ${formatBs(bs)} • Recargo sobre costo: ${markup.text}`;
    preview.className = `field-hint ${markup.tone === 'danger' ? 'text-danger' : ''}`;
  }

  function syncPriceFromMarkup() {
    if (markupSyncLock) return;
    markupSyncLock = true;
    const cost = parseLocaleNumber(document.getElementById('prodCost')?.value);
    const markup = parseLocaleNumber(document.getElementById('prodMarkup')?.value, { allowNegative: true });
    const priceEl = document.getElementById('prodPrice');
    if (priceEl && Number.isFinite(cost) && cost > 0 && Number.isFinite(markup)) {
      priceEl.value = calcPriceFromMarkup(cost, markup).toFixed(2);
    }
    updateProductPricePreview();
    markupSyncLock = false;
  }

  function syncMarkupFromPrice() {
    if (markupSyncLock) return;
    markupSyncLock = true;
    const cost = parseLocaleNumber(document.getElementById('prodCost')?.value);
    const price = parseLocaleNumber(document.getElementById('prodPrice')?.value);
    const markupEl = document.getElementById('prodMarkup');
    if (markupEl) {
      if (Number.isFinite(cost) && cost > 0 && Number.isFinite(price) && price > 0) {
        const pct = calcMarkupPct(cost, price);
        markupEl.value = pct !== null ? pct.toFixed(1) : '';
      } else {
        markupEl.value = '';
      }
    }
    updateProductPricePreview();
    markupSyncLock = false;
  }

  function openProductModal(productId = null) {
    const db = getDb();
    showInlineError('prodError', '');

    if (productId != null) {
      const p = db.products.find((x) => String(x.id) === String(productId));
      if (!p) return;
      document.getElementById('prodModalTitle').textContent = 'Editar Producto';
      document.getElementById('editProdId').value = String(p.id);
      document.getElementById('prodName').value = p.name;
      populateCategorySelect(p.category || PROTECTED_CATEGORY);
      document.getElementById('prodUnit').value = p.unit === 'kg' ? 'kg' : 'unidad';
      document.getElementById('prodCost').value = p.cost > 0 ? p.cost.toFixed(2) : '';
      document.getElementById('prodPrice').value = p.price > 0 ? p.price.toFixed(2) : '';
      document.getElementById('prodStock').value = p.unit === 'kg' ? round3(p.stock).toFixed(3) : String(p.stock);
      const markupEl = document.getElementById('prodMarkup');
      const pct = calcMarkupPct(p.cost, p.price);
      markupEl.value = pct !== null ? pct.toFixed(1) : '';
      document.getElementById('deleteProdBtn').classList.remove('hidden');
    } else {
      document.getElementById('prodModalTitle').textContent = 'Nuevo Producto';
      document.getElementById('editProdId').value = '';
      document.getElementById('prodName').value = '';
      populateCategorySelect(PROTECTED_CATEGORY);
      document.getElementById('prodUnit').value = 'unidad';
      document.getElementById('prodCost').value = '';
      document.getElementById('prodMarkup').value = '';
      document.getElementById('prodPrice').value = '';
      document.getElementById('prodStock').value = '';
      document.getElementById('deleteProdBtn').classList.add('hidden');
    }

    updateProductPricePreview();
    openModal('productModal');
  }

  function handleSaveProduct() {
    const db = getDb();
    const editId = document.getElementById('editProdId').value;
    const res = validateAndBuildProductInput({
      name: document.getElementById('prodName').value,
      category: document.getElementById('prodCategory').value,
      unit: document.getElementById('prodUnit').value,
      costRaw: document.getElementById('prodCost').value,
      priceRaw: document.getElementById('prodPrice').value,
      stockRaw: document.getElementById('prodStock').value,
      validCategories: db.config.categories
    });

    if (!res.ok) {
      showInlineError('prodError', res.error);
      return;
    }

    if (editId) {
      const existing = db.products.find((p) => String(p.id) === String(editId));
      if (!existing) {
        showInlineError('prodError', 'No se encontró el producto a editar.');
        return;
      }
      Object.assign(existing, res.data);
      showToast('Producto actualizado', 'success');
    } else {
      db.products.push({
        id: generateId('PRD'),
        ...res.data
      });
      showToast('Producto agregado', 'success');
    }

    ctx.saveAndNotify();
    renderAll();
    closeModal('productModal');
    if (typeof ctx.onInventoryChanged === 'function') ctx.onInventoryChanged();
  }

  async function handleDeleteProduct() {
    const editId = document.getElementById('editProdId').value;
    if (!editId) return;
    const db = getDb();
    const prod = db.products.find((p) => String(p.id) === String(editId));
    if (!prod) return;

    const accepted = await confirmDialog({
      title: 'Eliminar producto',
      message: `¿Eliminar "${prod.name}" del inventario? Si estaba en la cuenta actual, también se quitará del carrito.`,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      variant: 'danger'
    });
    if (!accepted) return;

    db.products = db.products.filter((p) => String(p.id) !== String(editId));
    if (typeof ctx.onProductDeleted === 'function') ctx.onProductDeleted(prod.id);
    ctx.saveAndNotify();
    renderAll();
    closeModal('productModal');
    showToast('Producto eliminado', 'info');
  }

  /* ---- Categorías ---- */

  function renderCategoriesList() {
    const wrap = document.getElementById('categoriesList');
    if (!wrap) return;
    const db = getDb();
    const cats = db.config.categories || [PROTECTED_CATEGORY];

    wrap.innerHTML = cats.map((cat) => {
      const count = db.products.filter((p) => normalizeText(p.category) === normalizeText(cat)).length;
      const isProtected = normalizeText(cat) === normalizeText(PROTECTED_CATEGORY);
      const isEditing = editingCategoryName && normalizeText(editingCategoryName) === normalizeText(cat);

      if (isEditing) {
        return `
          <div class="card-inner">
            <div class="input-with-btn" style="margin-bottom:6px;">
              <input type="text" id="renameCategoryInput" value="${escapeHtml(cat)}" placeholder="Nuevo nombre">
              <button type="button" class="btn btn-primary btn-sm" data-cat-save-rename="${escapeHtml(cat)}">Guardar</button>
            </div>
            <button type="button" class="btn btn-outline btn-sm" style="width:100%;" data-cat-cancel-rename="1">Cancelar</button>
          </div>
        `;
      }

      return `
        <div class="list-row">
          <div class="list-main">
            <div class="fw-bold" style="font-size:14px;">${escapeHtml(cat)}</div>
            <div class="text-muted" style="font-size:11.5px;">${count} producto(s)</div>
          </div>
          <div class="list-right">
            ${isProtected
              ? '<span class="badge badge-info">Protegida</span>'
              : `
                <button type="button" class="btn btn-outline btn-icon" data-cat-edit="${escapeHtml(cat)}" aria-label="Renombrar ${escapeHtml(cat)}">${uiIcon('edit')}</button>
                <button type="button" class="btn btn-danger-outline btn-icon" data-cat-delete="${escapeHtml(cat)}" aria-label="Eliminar ${escapeHtml(cat)}">${uiIcon('trash')}</button>
              `
            }
          </div>
        </div>
      `;
    }).join('');
  }

  function openCategoriesModal() {
    editingCategoryName = null;
    showInlineError('categoryError', '');
    const inp = document.getElementById('newCategoryInput');
    if (inp) inp.value = '';
    renderCategoriesList();
    openModal('categoriesModal');
  }

  function handleAddCategory() {
    const inp = document.getElementById('newCategoryInput');
    if (!inp) return;
    const res = addCategoryToDb(getDb(), inp.value);
    if (!res.ok) {
      showInlineError('categoryError', res.error);
      return;
    }
    showInlineError('categoryError', '');
    inp.value = '';
    ctx.saveAndNotify();
    renderCategoriesList();
    populateCategorySelect(res.category);
    renderAll();
    showToast(`Categoría "${res.category}" añadida`, 'success');
  }

  function handleRenameCategory(oldName) {
    const inp = document.getElementById('renameCategoryInput');
    if (!inp) return;
    const res = renameCategoryInDb(getDb(), oldName, inp.value);
    if (!res.ok) {
      showInlineError('categoryError', res.error);
      return;
    }
    showInlineError('categoryError', '');
    editingCategoryName = null;

    // Actualiza filtro activo si apuntaba al nombre anterior
    Object.values(filters).forEach((f) => {
      if (normalizeText(f.category) === normalizeText(res.oldName)) {
        f.category = res.newName;
      }
    });

    ctx.saveAndNotify();
    renderCategoriesList();
    renderAll();
    showToast(`Renombrada (${res.updatedCount} producto(s) actualizados)`, 'success');
  }

  async function handleDeleteCategory(catName) {
    const db = getDb();
    const count = db.products.filter((p) => normalizeText(p.category) === normalizeText(catName)).length;
    const msg = count > 0
      ? `¿Eliminar la categoría "${catName}"? ${count} producto(s) se moverán automáticamente a "${PROTECTED_CATEGORY}".`
      : `¿Eliminar la categoría "${catName}"?`;

    const accepted = await confirmDialog({
      title: 'Eliminar categoría',
      message: msg,
      confirmText: 'Eliminar',
      cancelText: 'Cancelar',
      variant: 'danger'
    });
    if (!accepted) return;

    const res = deleteCategoryInDb(db, catName);
    if (!res.ok) {
      showInlineError('categoryError', res.error);
      return;
    }

    Object.values(filters).forEach((f) => {
      if (normalizeText(f.category) === normalizeText(res.removedName)) {
        f.category = 'todas';
      }
    });

    ctx.saveAndNotify();
    renderCategoriesList();
    renderAll();
    showToast(
      res.movedCount > 0
        ? `Eliminada. ${res.movedCount} producto(s) movidos a ${PROTECTED_CATEGORY}`
        : `Categoría "${res.removedName}" eliminada`,
      'info'
    );
  }

  function clearFilterScope(scope) {
    filters[scope] = { category: 'todas', unit: 'todas' };
    if (scope === 'sell') {
      const inp = document.getElementById('searchSell');
      if (inp) inp.value = '';
      renderSellProducts();
    } else if (scope === 'catalog') {
      const inp = document.getElementById('searchCatalog');
      if (inp) inp.value = '';
      renderCatalog();
    } else {
      const inp = document.getElementById('searchProd');
      if (inp) inp.value = '';
      renderInventory();
    }
  }

  function shareCatalogWhatsApp() {
    const db = getDb();
    const available = db.products.filter((p) => p.stock > 0);
    if (available.length === 0) {
      showToast('No hay productos disponibles para compartir.', 'warning');
      return;
    }
    const rate = db.config.rate || 1;
    const lines = available
      .map((p) => `• ${p.name}: ${formatUsd(p.price)} (${formatBs(round2(p.price * rate))})${p.unit === 'kg' ? '/Kg' : ''}`)
      .join('\n');
    shareTextNativeOrCopy(
      `*CATÁLOGO - ${db.config.bizName}*\nTasa: ${rate.toFixed(2)} Bs/$\n\n${lines}\n\n_Escríbenos para hacer tu pedido_`
    );
  }

  function renderAll() {
    renderSellProducts();
    renderCatalog();
    renderInventory();
  }

  function bindEvents() {
    // Búsquedas
    document.getElementById('searchSell')?.addEventListener('input', renderSellProducts);
    document.getElementById('searchCatalog')?.addEventListener('input', renderCatalog);
    document.getElementById('searchProd')?.addEventListener('input', renderInventory);

    // Botones principales
    document.getElementById('btnNewProduct')?.addEventListener('click', () => openProductModal(null));
    document.getElementById('btnOpenCategories')?.addEventListener('click', openCategoriesModal);
    document.getElementById('btnSaveProduct')?.addEventListener('click', handleSaveProduct);
    document.getElementById('deleteProdBtn')?.addEventListener('click', handleDeleteProduct);
    document.getElementById('btnAddCategory')?.addEventListener('click', handleAddCategory);
    document.getElementById('btnShareCatalog')?.addEventListener('click', shareCatalogWhatsApp);
    document.getElementById('btnCatalogBack')?.addEventListener('click', () => {
      switchTab('vender');
      renderSellProducts();
    });

    // Asistente de recargo % sobre costo
    document.getElementById('prodCost')?.addEventListener('input', () => {
      const markupVal = document.getElementById('prodMarkup')?.value || '';
      if (markupVal.trim() !== '') syncPriceFromMarkup();
      else syncMarkupFromPrice();
    });
    document.getElementById('prodMarkup')?.addEventListener('input', syncPriceFromMarkup);
    document.getElementById('prodPrice')?.addEventListener('input', syncMarkupFromPrice);

    // Delegación de eventos (cero inline handlers)
    document.addEventListener('click', (e) => {
      // Filtros pills
      const pill = e.target.closest('[data-filter-scope]');
      if (pill) {
        const scope = pill.getAttribute('data-filter-scope');
        const type = pill.getAttribute('data-filter-type');
        const val = pill.getAttribute('data-filter-val');
        if (filters[scope]) {
          if (type === 'all') {
            filters[scope] = { category: 'todas', unit: 'todas' };
          } else if (type === 'unit') {
            filters[scope].unit = filters[scope].unit === val ? 'todas' : val;
          } else if (type === 'category') {
            filters[scope].category = normalizeText(filters[scope].category) === normalizeText(val) ? 'todas' : val;
          }
          if (scope === 'sell') renderSellProducts();
          else if (scope === 'catalog') renderCatalog();
          else renderInventory();
        }
        return;
      }

      // Clic en producto desde Vender
      const sellCard = e.target.closest('[data-sell-product-id]');
      if (sellCard) {
        const id = sellCard.getAttribute('data-sell-product-id');
        const prod = getDb().products.find((p) => String(p.id) === String(id));
        if (!prod || prod.stock <= 0) return; // bloqueo extra
        if (typeof ctx.onProductSelected === 'function') ctx.onProductSelected(prod);
        return;
      }

      // Clic en producto desde Catálogo
      const catalogCard = e.target.closest('[data-catalog-product-id]');
      if (catalogCard) {
        const id = catalogCard.getAttribute('data-catalog-product-id');
        const prod = getDb().products.find((p) => String(p.id) === String(id));
        if (!prod || prod.stock <= 0) return; // bloqueo total de agotados en Catálogo
        if (typeof ctx.onProductSelected === 'function') ctx.onProductSelected(prod);
        if (prod.unit !== 'kg') {
          switchTab('vender');
          renderSellProducts();
        }
        return;
      }

      // Editar producto en Inventario
      const editBtn = e.target.closest('[data-edit-product-id]');
      if (editBtn) {
        openProductModal(editBtn.getAttribute('data-edit-product-id'));
        return;
      }

      // Acciones de categorías
      const catEdit = e.target.closest('[data-cat-edit]');
      if (catEdit) {
        editingCategoryName = catEdit.getAttribute('data-cat-edit');
        showInlineError('categoryError', '');
        renderCategoriesList();
        return;
      }
      const catSave = e.target.closest('[data-cat-save-rename]');
      if (catSave) {
        handleRenameCategory(catSave.getAttribute('data-cat-save-rename'));
        return;
      }
      if (e.target.closest('[data-cat-cancel-rename]')) {
        editingCategoryName = null;
        showInlineError('categoryError', '');
        renderCategoriesList();
        return;
      }
      const catDel = e.target.closest('[data-cat-delete]');
      if (catDel) {
        handleDeleteCategory(catDel.getAttribute('data-cat-delete'));
        return;
      }

      // Acción banner stock bajo
      const bannerBtn = e.target.closest('[data-banner-action="goInventory"]');
      if (bannerBtn) {
        switchTab('productos');
        renderInventory();
        return;
      }

      // Empty states
      const emptyBtn = e.target.closest('[data-empty-action]');
      if (emptyBtn) {
        const action = emptyBtn.getAttribute('data-empty-action');
        if (action === 'newProduct') openProductModal(null);
        else if (action === 'clearSellFilters') clearFilterScope('sell');
        else if (action === 'clearCatalogFilters') clearFilterScope('catalog');
        else if (action === 'clearInventoryFilters') clearFilterScope('inventory');
        else if (action === 'importBackup') document.getElementById('inputImportBackup')?.click();
      }
    });
  }

  bindEvents();

  return {
    renderSellProducts,
    renderCatalog,
    renderInventory,
    renderAll,
    openProductModal,
    openCategoriesModal
  };
}