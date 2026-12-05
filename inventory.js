(() => {
  "use strict";

  const view = new URLSearchParams(window.location.search).get("view");
  const entryView = view === "entry";
  const detailsView = view === "details";
  const can = (capability) => window.GREENLOOP_CAN(capability, "inventory");

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#inventory-app");
  if (entryView || detailsView) app.dataset.inventoryView = view;
  const permissionMessage = document.querySelector("#permission-message");
  const form = document.querySelector("#inventory-receipt-form");
  const invoice = document.querySelector("#receipt-invoice");
  const origin = document.querySelector("#receipt-origin");
  const partName = document.querySelector("#receipt-part-name");
  const partModel = document.querySelector("#receipt-part-model");
  const partColor = document.querySelector("#receipt-part-color");
  const batteryCapacity = document.querySelector("#receipt-battery-capacity");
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
  function dateTime(value, timeZone) { return value ? new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short", hour12: true }).format(new Date(value)) : "—"; }
  function setMessage(text = "", success = false) { message.textContent = text; message.classList.toggle("is-visible", Boolean(text)); message.classList.toggle("is-success", success); }
  function showToast(text) { window.clearTimeout(toastTimer); toast.textContent = text; toast.hidden = false; toast.classList.add("is-visible"); toastTimer = window.setTimeout(() => { toast.hidden = true; toast.classList.remove("is-visible"); }, 3600); }
  function setMenu(open) { sidebar.classList.toggle("is-open", open); backdrop.hidden = !open; document.body.classList.toggle("menu-open", open); }

  function updateUnitCost() {
    const receivedQuantity = quantity.valueAsNumber;
    const receivedTotal = totalCost.valueAsNumber;
    unitCost.textContent = receivedQuantity > 0 && Number.isFinite(receivedTotal) ? money(receivedTotal / receivedQuantity) : "—";
  }

  function missingInventoryFunction(error) {
    const text = String(error?.message || "").toLowerCase();
    return error?.code === "PGRST202" || (text.includes("could not find the function public.") && text.includes("part_inventory"));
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
    const rows = window.GREENLOOP_FILTERS.use('inventory-stock-filters', sourceRows, {before:stockList.closest('.inventory-table-wrap'),fields:[['part_name','Part'],['last_origin','Origin']],onChange:()=>renderStock(sourceRows),searchFields:['part_name','last_invoice_number','last_origin']});
    stockList.innerHTML = rows.length
      ? rows.map((row) => `<tr><td><strong>${escapeHtml(row.part_name)}</strong></td><td>${Number(row.total_received||0).toLocaleString()}</td><td>${Number(row.stock_quantity||0).toLocaleString()}</td><td>${Number(row.used_in_phones||0).toLocaleString()}</td><td>${Number(row.damaged_quantity||0).toLocaleString()}</td><td>${Number(row.faulty_quantity||0).toLocaleString()}</td><td>${Number(row.issued_pending||0).toLocaleString()}</td><td>${money(row.unit_cost)}</td><td>${money(row.stock_value)}</td><td>${escapeHtml(row.last_invoice_number||"—")}</td><td class="history-origin">${escapeHtml(row.last_origin||"—")}</td><td>${dateTime(row.last_received_at)}</td></tr>`).join("")
      : '<tr><td colspan="12" class="inventory-empty">No parts match these filters.</td></tr>';
    document.querySelector("#stat-part-types").textContent = rows.length.toLocaleString();
    document.querySelector("#stat-units").textContent = rows.reduce((total, row) => total + Number(row.stock_quantity || 0), 0).toLocaleString();
    document.querySelector("#stat-value").textContent = money(rows.reduce((total, row) => total + Number(row.stock_value || 0), 0));
    const latest = [...rows].sort((a, b) => new Date(b.last_received_at || 0) - new Date(a.last_received_at || 0))[0];
    document.querySelector("#stat-latest").textContent = latest ? `${latest.part_name} - ${dateTime(latest.last_received_at)}` : "—";
  }

  function renderReceipts(rows, offset) {
    if (!rows.length) {
      showReceiptTableMessage("No receipts match these filters.");
      return;
    }
    receiptList.innerHTML = rows.map((row, index) => `
      <tr>
        <td>${offset + index + 1}</td>
        <td class="receipt-part">${escapeHtml(row.part_name || "—")}</td>
        ${partAttributeCells(row)}
        <td>${escapeHtml(row.invoice_number || "—")}</td>
        <td class="history-origin">${escapeHtml(row.source_origin || "—")}</td>
        <td>${receiptNumber(row.quantity_received)}</td>
        <td>${receiptNumber(row.total_cost, 2)}</td>
        <td>${receiptNumber(row.unit_cost, 2)}</td>
        <td class="receipt-note">${escapeHtml(row.notes || "—")}</td>
        <td>${dateTime(row.received_at, "Asia/Dubai")}</td>
        <td>${escapeHtml(row.receipt_number || "—")}</td>
      </tr>
    `).join("");
  }

  function partAttributeCells(row) {
    return [row.part_model, row.part_color, row.battery_capacity]
      .map(value => `<td>${escapeHtml(value || "—")}</td>`).join("");
  }

  function receiptNumber(value, decimals = 0) {
    if (value == null || value === "") return "—";
    return Number(value).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  }

  function showReceiptTableMessage(message) {
    receiptList.innerHTML = `<tr><td colspan="13" class="inventory-empty">${escapeHtml(message)}</td></tr>`;
  }

  const refreshAvailableStock = document.querySelector("#refresh-available-parts");
  const availableList = document.querySelector("#inventory-available-list");
  const availableMessage = document.querySelector("#inventory-available-message");
  const availableTable = document.querySelector(".inventory-available-table-wrap");
  const availableFilters = document.querySelector(".inventory-available-filters");
  const availableSearch = document.querySelector("#inventory-available-search");
  const availableStatus = document.querySelector("#inventory-available-status");

  const availablePagination = document.querySelector("#inventory-available-pagination");
  const availablePrevious = document.querySelector("#inventory-available-prev");
  const availableNext = document.querySelector("#inventory-available-next");
  const availablePageSize = 50;
  let availableOffset = 0;
  let stockRequest = 0;

  function renderAvailablePage(rows, total) {
    availableList.innerHTML = rows.length
      ? rows.map((row, index) => `
        <tr>
          <td>${availableOffset + index + 1}</td>
          <td class="receipt-part">${escapeHtml(row.part_name || "Unknown part")}</td>
          ${partAttributeCells(row)}
          <td>${escapeHtml(row.invoice_number || "—")}</td>
          <td class="history-origin">${escapeHtml(row.source_origin || "—")}</td>
          <td>${receiptNumber(row.quantity_received)}</td>
          <td class="${row.stock_quantity > 0 ? "has-stock" : "no-stock"}">${receiptNumber(row.stock_quantity)}</td>
          <td>${receiptNumber(row.total_cost, 2)}</td>
          <td>${receiptNumber(row.unit_cost, 2)}</td>
          <td class="receipt-note">${escapeHtml(row.notes || "—")}</td>
        </tr>
      `).join("")
      : '<tr><td colspan="12" class="inventory-empty">No parts match the current view.</td></tr>';
    availableTable.hidden = false;
    availablePagination.hidden = !total;
    document.querySelector("#inventory-available-range").textContent =
      "Showing " + (availableOffset + 1) + "–" + (availableOffset + rows.length) + " of " + total;
    availablePrevious.disabled = availableOffset === 0;
    availableNext.disabled = availableOffset + rows.length >= total;
  }

  async function loadAvailableStock() {
    const request = ++stockRequest;
    refreshAvailableStock.disabled = availablePrevious.disabled = availableNext.disabled = true;
    availableMessage.hidden = false;
    availableMessage.textContent = "Loading available stock…";
    try {
      const { data, error } = await api().rpc("get_available_part_stock_v1", {
        p_search: can("search") ? availableSearch.value.trim() : "",
        p_status: can("search") ? availableStatus.value : "all",
        p_offset: availableOffset,
        p_limit: availablePageSize
      });
      if (request !== stockRequest) return;
      if (error?.code === "PGRST202") throw new Error("Install the Available Stock receipt update to load this table.");
      if (error) throw error;
      if (!Number.isSafeInteger(data?.total) || data.total < 0 || !Array.isArray(data.rows)
          || data.rows.length !== Math.min(availablePageSize, Math.max(0, data.total - availableOffset))) {
        throw new Error("Available stock could not be verified. Refresh to try again.");
      }
      if (availableOffset > 0 && availableOffset >= data.total) {
        availableOffset = Math.floor(Math.max(0, data.total - 1) / availablePageSize) * availablePageSize;
        return loadAvailableStock();
      }
      renderAvailablePage(data.rows, data.total);
      availableMessage.hidden = true;
    } catch (error) {
      if (request !== stockRequest) return;
      availableList.replaceChildren();
      availableTable.hidden = true;
      availablePagination.hidden = true;
      availableMessage.textContent = error.message || "Available stock could not be loaded.";
    } finally {
      if (request === stockRequest) refreshAvailableStock.disabled = false;
    }
  }

  const receiptFilters = entryView ? null : window.GREENLOOP_FILTERS.remote('inventory-receipt-filters', {
    client:()=>({rpc:(_name,args)=>api().rpc('get_part_inventory_receipt_details_v1',args)}),
    before:receiptList.closest('.inventory-table-wrap'),source:'inventory_receipts',dateKey:'received_at',dateLabel:'Received',placeholder:'Search part, invoice or notes',
    fields:[['part_name','Part'],['source_origin','Origin']],
    onResult:data=>{renderReceipts(data.rows,receiptFilters.offset);receiptFilters.bar.querySelector('.table-filter-status').textContent=`${data.total} receipts · ${data.totals.quantity} parts · AED ${Number(data.totals.total_cost).toFixed(2)}`;},
    onError:error=>showReceiptTableMessage(error.message || "Part receipts could not be loaded.")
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
      const { data, error } = await api().rpc("receive_part_inventory_with_invoice_v2", {
        p_part_name: partName.value,
        p_invoice_number: invoice.value.trim(),
        p_source_origin: origin.value,
        p_quantity_received: quantity.valueAsNumber,
        p_total_cost: totalCost.value === "" ? null : totalCost.valueAsNumber,
        p_notes: notes.value.trim() || null,
        p_part_model: partModel.value.trim() || null,
        p_part_color: partColor.value.trim() || null,
        p_battery_capacity: batteryCapacity.value || null
      });
      if (missingInventoryFunction(error)) throw new Error("Install the Parts Entry options update before receiving parts.");
      if (error) throw error;
      if (!data?.receipt_number) throw new Error("The receipt could not be verified. Check Receipt Details before retrying.");
      form.reset();
      updateUnitCost();
      const cost = data.average_unit_cost == null ? "" : " at " + money(data.average_unit_cost) + " average cost";
      setMessage(data.part_name + " received. " + data.stock_quantity + " units are now in stock" + cost + ".", true);
      showToast("Inventory receipt saved. Parts can now be issued to Laboratory jobs.");
      if (!entryView) {
        try { await loadData(); } catch (_) {
          setMessage("Inventory receipt saved. Use Refresh to update the stock table.", true);
        }
      }
    } finally {
      savingReceipt = false;
      button.disabled = false;
      button.textContent = "Receive parts";
    }
  }

  function initializeInventoryDetails() {
    const stockPanel = document.querySelector("#inventory-available-panel");
    const historyPanel = document.querySelector("#inventory-history-panel");
    const receiptButton = document.querySelector("#show-inventory-receipts");
    const stockButton = document.querySelector("#show-inventory-stock");
    document.querySelector("#inventory-details-views").hidden = false;
    availableFilters.hidden = !can("search");
    if (!can("search")) {
      receiptFilters.bar.querySelector(".table-filter-search").hidden = true;
      receiptFilters.bar.querySelector(".table-filter-actions").hidden = true;
    }
    let receiptsRequested = false;
    function selectStock(showStock) {
      stockPanel.hidden = !showStock;
      historyPanel.hidden = showStock;
      receiptButton.setAttribute("aria-pressed", String(!showStock));
      stockButton.setAttribute("aria-pressed", String(showStock));
      if (showStock) {
        if (availableTable.hidden && !refreshAvailableStock.disabled) return loadAvailableStock();
      } else if (!receiptsRequested) {
        receiptsRequested = true;
        return receiptFilters.load().catch(() => {});
      }
    }
    receiptButton.addEventListener("click", () => selectStock(false));
    stockButton.addEventListener("click", () => selectStock(true));
    return selectStock(true);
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
      app.hidden = false;
      if (detailsView) {
        await initializeInventoryDetails();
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
  document.querySelector("#refresh-inventory-receipts").addEventListener("click", () => receiptFilters?.load().catch(() => {}));
  refreshAvailableStock.addEventListener("click", loadAvailableStock);
  function applyAvailableFilters() {
    availableOffset = 0;
    loadAvailableStock();
  }
  if (detailsView) window.GREENLOOP_FILTERS.liveSearch(availableSearch, () => {
    if (availableSearch.getClientRects().length) applyAvailableFilters();
  });
  availableStatus.addEventListener("change", applyAvailableFilters);
  availablePrevious.addEventListener("click", () => { availableOffset -= availablePageSize; loadAvailableStock(); });
  availableNext.addEventListener("click", () => { availableOffset += availablePageSize; loadAvailableStock(); });
  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  initialize().catch((error) => { permissionMessage.textContent = error.message || "Inventory could not be loaded."; permissionMessage.hidden = false; });
})();
