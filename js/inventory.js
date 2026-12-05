(() => {
  "use strict";

  const view = new URLSearchParams(window.location.search).get("view");
  const entryView = view === "entry";
  const detailsView = view === "details";
  const can = (capability) => window.GREENLOOP_CAN(capability, "inventory");

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#inventory-app");
  const permissionMessage = document.querySelector("#permission-message");
  const form = document.querySelector("#inventory-receipt-form");
  const invoice = document.querySelector("#receipt-invoice");
  const origin = document.querySelector("#receipt-origin");
  const sku = document.querySelector("#receipt-sku");
  const partName = document.querySelector("#receipt-part-name");
  const quantity = document.querySelector("#receipt-quantity");
  const totalCost = document.querySelector("#receipt-total-cost");
  const unitCost = document.querySelector("#receipt-unit-cost");
  const notes = document.querySelector("#receipt-notes");
  const message = document.querySelector("#receipt-message");
  const stockList = document.querySelector("#inventory-stock-list");
  const receiptList = document.querySelector("#inventory-receipt-list");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  const toast = document.querySelector("#toast");
  let client;
  let toastTimer;
  let savingReceipt = false;

  function api() { return (client ||= window.GREENLOOP_GET_CLIENT()); }
  function escapeHtml(value) { return String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function money(value) { return `AED ${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; }
  function dateTime(value) { return value ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", hour12: true }).format(new Date(value)) : "—"; }
  function setMessage(text = "", success = false) { message.textContent = text; message.classList.toggle("is-visible", Boolean(text)); message.classList.toggle("is-success", success); }
  function showToast(text) { window.clearTimeout(toastTimer); toast.textContent = text; toast.hidden = false; toast.classList.add("is-visible"); toastTimer = window.setTimeout(() => { toast.hidden = true; toast.classList.remove("is-visible"); }, 3600); }
  function setMenu(open) { sidebar.classList.toggle("is-open", open); backdrop.hidden = !open; document.body.classList.toggle("menu-open", open); }

  function updateUnitCost() {
    const receivedQuantity = Number(quantity.value || 0);
    const receivedTotal = Number(totalCost.value || 0);
    unitCost.textContent = receivedQuantity > 0 ? money(receivedTotal / receivedQuantity) : "AED 0.00";
  }

  function automaticSku() {
    const safePart = partName.value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const safeInvoice = invoice.value.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return `PART-${safePart}-${safeInvoice}`;
  }

  function missingInventoryFunction(error) {
    const text = String(error?.message || "").toLowerCase();
    return error?.code === "PGRST202" || (text.includes("could not find the function public.") && text.includes("part_inventory"));
  }

  function legacyReceiptDetails(row) {
    const notesText = String(row.notes || "");
    const invoiceMatch = notesText.match(/\[Inventory invoice:\s*([^|\]]+)/i);
    const originMatch = notesText.match(/\|\s*Origin:\s*([^\]]+)/i);
    return {
      invoice: invoiceMatch?.[1]?.trim() || "--",
      origin: originMatch?.[1]?.trim() || "--"
    };
  }

  async function loadPartNames(selected = partName.value) {
    const { data, error } = await api().rpc("get_entry_options", { p_option_group: "part_name" });
    if (error) throw error;
    partName.replaceChildren(new Option("Select part name", ""));
    (data || []).forEach((item) => {
      const option = new Option(item.option_value, item.option_value);
      option.dataset.optionId = item.id;
      partName.add(option);
    });
    if ([...partName.options].some((option) => option.value === selected)) partName.value = selected;
  }

  async function addPartName() {
    const value = window.prompt("Enter the new part name:");
    if (!value?.trim()) return;
    const { data, error } = await api().rpc("add_entry_option", { p_option_group: "part_name", p_option_value: value.trim() });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    await loadPartNames(row?.saved_value || value.trim());
    showToast("Part name saved.");
  }

  async function removePartName() {
    const optionId = partName.selectedOptions[0]?.dataset.optionId;
    if (!optionId) { setMessage("Select a part name before removing it."); return; }
    const code = window.prompt("Enter deletion code to remove this part name:");
    if (code === null) return;
    const { error } = await api().rpc("delete_entry_option", { p_option_id: optionId, p_deletion_code: code });
    if (error) throw error;
    await loadPartNames();
    showToast("Part name removed.");
  }

  function renderStock(sourceRows) {
    const rows = window.GREENLOOP_FILTERS.use('inventory-stock-filters', sourceRows, {before:stockList.closest('.inventory-table-wrap'),fields:[['part_name','Part'],['last_origin','Origin']],onChange:()=>renderStock(sourceRows),searchFields:['sku','part_name','last_invoice_number','last_origin']});
    stockList.innerHTML = rows.length
      ? rows.map((row) => `<tr><td>${escapeHtml(row.sku)}</td><td><strong>${escapeHtml(row.part_name)}</strong></td><td>${Number(row.total_received||0).toLocaleString()}</td><td>${Number(row.stock_quantity||0).toLocaleString()}</td><td>${Number(row.used_in_phones||0).toLocaleString()}</td><td>${Number(row.damaged_quantity||0).toLocaleString()}</td><td>${Number(row.faulty_quantity||0).toLocaleString()}</td><td>${Number(row.issued_pending||0).toLocaleString()}</td><td>${money(row.unit_cost)}</td><td>${money(row.stock_value)}</td><td>${escapeHtml(row.last_invoice_number||"—")}</td><td class="history-origin">${escapeHtml(row.last_origin||"—")}</td><td>${dateTime(row.last_received_at)}</td></tr>`).join("")
      : '<tr><td colspan="13" class="inventory-empty">No parts match these filters.</td></tr>';
    document.querySelector("#stat-part-types").textContent = rows.length.toLocaleString();
    document.querySelector("#stat-units").textContent = rows.reduce((total, row) => total + Number(row.stock_quantity || 0), 0).toLocaleString();
    document.querySelector("#stat-value").textContent = money(rows.reduce((total, row) => total + Number(row.stock_value || 0), 0));
    const latest = [...rows].sort((a, b) => new Date(b.last_received_at || 0) - new Date(a.last_received_at || 0))[0];
    document.querySelector("#stat-latest").textContent = latest ? `${latest.part_name} - ${dateTime(latest.last_received_at)}` : "—";
  }

  function renderReceipts(rows) {
    receiptList.innerHTML = rows.length
      ? rows.map((row) => `<tr><td>${dateTime(row.received_at)}</td><td>${escapeHtml(row.receipt_number)}</td><td>${escapeHtml(row.invoice_number)}</td><td>${escapeHtml(row.sku)}</td><td>${escapeHtml(row.part_name)}</td><td class="history-origin">${escapeHtml(row.source_origin)}</td><td>${Number(row.quantity_received).toLocaleString()}</td><td>${money(row.total_cost)}</td><td>${money(row.unit_cost)}</td></tr>`).join("")
      : '<tr><td colspan="9" class="inventory-empty">No receipts match these filters.</td></tr>';
  }

  const availableList = document.querySelector("#inventory-available-list");
  const availableMessage = document.querySelector("#inventory-available-message");

  const availablePagination = document.querySelector("#inventory-available-pagination");
  const availablePrevious = document.querySelector("#inventory-available-prev");
  const availableNext = document.querySelector("#inventory-available-next");
  const availablePageSize = 50;
  let availableParts = [];
  let availableOffset = 0;

  function renderAvailablePage() {
    const end = Math.min(availableOffset + availablePageSize, availableParts.length);
    availableList.innerHTML = availableParts.length
      ? availableParts.slice(availableOffset, end).map(({ name, quantity }) =>
        "<tr><th scope=\"row\">" + escapeHtml(name) + "</th><td>" + quantity.toLocaleString() + "</td></tr>"
      ).join("")
      : '<tr><td colspan="2" class="inventory-empty">No inventory parts recorded.</td></tr>';
    availablePagination.hidden = !availableParts.length;
    document.querySelector("#inventory-available-range").textContent =
      "Showing " + (availableOffset + 1) + "–" + end + " of " + availableParts.length;
    availablePrevious.disabled = availableOffset === 0;
    availableNext.disabled = end === availableParts.length;
  }

  async function loadAvailableStock() {
    const refresh = document.querySelector("#refresh-available-parts");
    refresh.disabled = true;
    availableMessage.hidden = false;
    availableMessage.textContent = "Loading available stock…";
    try {
      const stock = await getStock();
      const quantities = new Map();
      for (const row of stock) {
        const name = row.part_name?.trim() || row.sku || "Unknown part";
        const key = name.toLowerCase();
        if (!quantities.has(key)) quantities.set(key, { name, quantity: 0 });
        quantities.get(key).quantity += Number(row.stock_quantity || 0);
      }
      availableParts = Array.from(quantities.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      availableOffset = Math.min(availableOffset, Math.floor(Math.max(0, availableParts.length - 1) / availablePageSize) * availablePageSize);
      renderAvailablePage();
      availableMessage.hidden = true;
    } catch (error) {
      availableList.replaceChildren();
      availablePagination.hidden = true;
      availableMessage.textContent = error.message || "Available stock could not be loaded.";
    } finally {
      refresh.disabled = false;
    }
  }

  const receiptFilters = entryView || detailsView ? null : window.GREENLOOP_FILTERS.remote('inventory-receipt-filters', {
    before:receiptList.closest('.inventory-table-wrap'),source:'inventory_receipts',dateKey:'received_at',dateLabel:'Received',
    fields:[['part_name','Part'],['source_origin','Origin']],
    onResult:data=>{renderReceipts(data.rows);receiptFilters.bar.querySelector('.table-filter-status').textContent=`${data.total} receipts · ${data.totals.quantity} parts · AED ${Number(data.totals.total_cost).toFixed(2)}`;},
    onError:()=>renderReceipts([])
  });
  async function getStock() {
    const { data, error } = await api().rpc("get_part_inventory_breakdown");
    if (missingInventoryFunction(error)) throw new Error("Run the latest Greenloop database update to load inventory totals.");
    if (error) throw error;
    return data || [];
  }

  async function loadData() {
    renderStock(await getStock());
    await receiptFilters.load();
  }

  async function saveThroughExistingParts() {
    const safeSku = (sku.value.trim() || automaticSku()).toUpperCase();
    const receivedQuantity = Number(quantity.value);
    const receivedTotal = Number(totalCost.value);
    const { data: currentRows, error: currentError } = await api()
      .from("part_inventory")
      .select("stock_quantity, unit_cost")
      .eq("sku", safeSku)
      .limit(1);
    if (currentError) throw currentError;
    const current = currentRows?.[0];
    const averageUnitCost = current
      ? ((Number(current.stock_quantity || 0) * Number(current.unit_cost || 0)) + receivedTotal) / (Number(current.stock_quantity || 0) + receivedQuantity)
      : receivedTotal / receivedQuantity;
    const noteText = `[Inventory invoice: ${invoice.value.trim()} | Origin: ${origin.value}]${notes.value.trim() ? ` ${notes.value.trim()}` : ""}`;
    const { error } = await api().rpc("add_part_inventory", {
      p_sku: safeSku,
      p_part_name: partName.value,
      p_stock_quantity: receivedQuantity,
      p_unit_cost: averageUnitCost,
      p_notes: noteText
    });
    if (error) throw error;
    return { part_name: partName.value, stock_quantity: Number(current?.stock_quantity || 0) + receivedQuantity, average_unit_cost: averageUnitCost };
  }

  async function saveReceipt(event) {
    event.preventDefault();
    if (savingReceipt) return;
    setMessage();
    if (!form.checkValidity()) { form.reportValidity(); return; }
    const button = document.querySelector("#save-receipt");
    button.disabled = true;
    button.textContent = "Receiving...";
    savingReceipt = true;
    try {
    let data;
    let error;
    ({ data, error } = await api().rpc("receive_part_inventory_with_invoice", {
      p_sku: sku.value.trim() || automaticSku(),
      p_part_name: partName.value,
      p_invoice_number: invoice.value.trim(),
      p_source_origin: origin.value,
      p_quantity_received: Number(quantity.value),
      p_total_cost: Number(totalCost.value),
      p_notes: notes.value.trim() || null
    }));
    if (missingInventoryFunction(error)) error = new Error("Run the latest Greenloop database update before receiving parts.");
    if (error) { setMessage(error.message || "Inventory receipt could not be saved."); return; }
    const result = Array.isArray(data) ? data[0] : data;
    form.reset();
    origin.value = "local";
    updateUnitCost();
    setMessage(`${result?.part_name || "Part"} received. ${result?.stock_quantity || 0} units are now in stock at ${money(result?.average_unit_cost)} average cost.`, true);
    showToast("Inventory receipt saved. Parts can now be issued to Laboratory jobs.");
    if (entryView) return;
    try { await loadData(); } catch (_) { setMessage("Inventory receipt saved. The stock table could not refresh; use Refresh before continuing.", true); }
    } finally {
      savingReceipt = false;
      button.disabled = false;
      button.textContent = "Receive parts";
    }
  }

  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) throw new Error("Supabase authentication is not configured.");
    const { data: session } = await api().auth.getSession();
    if (!session.session) { window.location.replace("index.html"); return; }
    const { data: allowed, error } = await api().rpc("has_role", { required_roles: ["super_admin", "owner", "manager", "parts"] });
    if (error) throw error;
    if (!allowed) throw new Error("Your account does not have Inventory permission.");
    if (entryView || detailsView) {
      await window.GREENLOOP_ACCESS_READY;
      if (!can("view") || (entryView && !can("entry"))) throw new Error("Your account does not have access to this inventory view.");
      const title = entryView ? "Parts Entry" : "Inventory Details";
      document.title = title + " | Greenloop";
      document.querySelector("#inventory-title").textContent = title;
      document.querySelector("#inventory-intro").hidden = true;
      const back = document.querySelector("#inventory-back");
      back.href = "parts.html?view=inventory";
      back.className = "secondary-button";
      back.textContent = "← Parts Inventory";
      document.querySelector(".inventory-stats").hidden = true;
      document.querySelector(".inventory-stock-panel").hidden = true;
      document.querySelector(".inventory-history-panel").hidden = true;
      document.querySelector(".inventory-receipt-panel").hidden = !entryView;
      document.querySelector("#inventory-available-panel").hidden = !detailsView;
      app.hidden = false;
      if (detailsView) {
        await loadAvailableStock();
      } else {
        await loadPartNames();
        updateUnitCost();
      }
      return;
    }
    app.hidden = false;
    await Promise.all([loadPartNames(), loadData()]);
    updateUnitCost();
  }

  quantity.addEventListener("input", updateUnitCost);
  totalCost.addEventListener("input", updateUnitCost);
  form.addEventListener("submit", (event) => saveReceipt(event).catch((error) => setMessage(error.message || "Inventory receipt could not be saved.")));
  document.querySelector("#add-inventory-part-name").addEventListener("click", () => addPartName().catch((error) => setMessage(error.message || "Part name could not be added.")));
  document.querySelector("#remove-inventory-part-name").addEventListener("click", () => removePartName().catch((error) => setMessage(error.message || "Part name could not be removed.")));
  document.querySelector("#refresh-inventory").addEventListener("click", () => loadData().catch((error) => setMessage(error.message || "Inventory could not be refreshed.")));
  document.querySelector("#refresh-available-parts").addEventListener("click", loadAvailableStock);
  availablePrevious.addEventListener("click", () => { availableOffset -= availablePageSize; renderAvailablePage(); });
  availableNext.addEventListener("click", () => { availableOffset += availablePageSize; renderAvailablePage(); });
  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  initialize().catch((error) => { permissionMessage.textContent = error.message || "Inventory could not be loaded."; permissionMessage.hidden = false; });
})();
