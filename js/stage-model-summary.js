(() => {
  "use strict";

  const launchers = [...document.querySelectorAll("[data-stage-model-summary]")];
  if (!launchers.length) return;

  const pageSize = 50;
  const technicianColumns = [0, 1, 6];
  const stageNames = {
    initial_qc: "Initial QC",
    qc_issuance: "Lab & Glass Issuance",
    lab_glass: "Lab & Glass",
    lab_technician_stock: "Lab & Glass Technician Stock",
    frame_department: "B-DEPT",
    final_qc: "Final QC"
  };
  const amount = value => value.toLocaleString("en-US");
  const isTechnicianStock = stage => stage === "lab_technician_stock";
  const canView = stage => window.GREENLOOP_CAN?.("view", isTechnicianStock(stage) ? "lab_glass" : stage) === true;

  const dialog = document.createElement("dialog");
  dialog.className = "stage-model-dialog";
  dialog.setAttribute("aria-labelledby", "stage-model-title");
  dialog.innerHTML = `
    <header class="stage-model-heading">
      <h2 id="stage-model-title"></h2>
      <div class="stage-model-actions">
        <button type="button" class="secondary-button" data-model-suppliers data-capability="view" data-search-read-only aria-controls="stage-model-results" hidden>Show Supplier Breakdown</button>
        <button type="button" class="secondary-button" data-model-refresh data-search-read-only>Refresh</button>
        <button type="button" class="secondary-button" data-model-close data-search-read-only autofocus>Close</button>
      </div>
    </header>
    <p class="stage-model-status" role="status" hidden></p>
    <div id="stage-model-results" class="stage-model-scroll" role="region" aria-label="Pending phones by model and storage" tabindex="0" hidden>
      <table data-no-table-filters data-preserve-table-layout data-no-serial>
        <thead><tr></tr></thead>
        <tbody></tbody>
        <tfoot><tr><th scope="row">Total</th><td></td></tr></tfoot>
      </table>
    </div>
    <nav class="stage-model-pages" aria-label="Model summary pages" hidden>
      <button type="button" class="secondary-button" data-model-previous data-search-read-only>Previous</button>
      <span aria-live="polite"></span>
      <button type="button" class="secondary-button" data-model-next data-search-read-only>Next</button>
    </nav>`;
  document.body.append(dialog);

  const title = dialog.querySelector("h2");
  const status = dialog.querySelector(".stage-model-status");
  const scroll = dialog.querySelector(".stage-model-scroll");
  const table = scroll.querySelector("table");
  const body = table.tBodies[0];
  const totalCell = dialog.querySelector("tfoot td");
  const pager = dialog.querySelector(".stage-model-pages");
  const range = pager.querySelector("span");
  const previous = pager.querySelector("[data-model-previous]");
  const next = pager.querySelector("[data-model-next]");
  const refresh = dialog.querySelector("[data-model-refresh]");
  const supplierToggle = dialog.querySelector("[data-model-suppliers]");
  let stage = "", readVersion = 0, summary = null;
  let showSuppliers = false;
  let pageStarts = [], pageIndex = 0;
  let technicianGroup = null, loading = false;

  function message(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  function clear() {
    summary = null;
    technicianGroup = null;
    loading = false;
    pageStarts = [];
    pageIndex = 0;
    body.replaceChildren();
    totalCell.textContent = "";
    range.textContent = "";
    scroll.hidden = true;
    scroll.scrollTop = 0;
    scroll.removeAttribute("aria-busy");
    pager.hidden = true;
  }

  function showPage(index) {
    const { offset, group_count: groupCount, rows } = summary;
    pageIndex = index;
    const start = pageStarts[index];
    const end = pageStarts[index + 1] ?? rows.length;
    for (let i = 0; i < body.rows.length; i++) body.rows[i].hidden = i < start || i >= end;
    scroll.scrollTop = 0;
    pager.hidden = offset === 0 && start === 0 && end === groupCount;
    range.textContent = (offset + start + 1) + "–" + (offset + end) + " of " + groupCount + " groups";
    previous.disabled = offset === 0 && start === 0;
    next.disabled = offset + end >= groupCount;
  }

  function fitRows(visibleRow = pageStarts[pageIndex] ?? 0) {
    if (!dialog.open || !summary?.rows.length) return;
    if (isTechnicianStock(stage)) {
      loadMoreWhenNearEnd();
      return;
    }
    for (const row of body.rows) row.hidden = false;
    const longestRange = summary.group_count;
    range.textContent = longestRange + "–" + longestRange + " of " + longestRange + " groups";
    pager.hidden = summary.offset === 0 && summary.rows.length === summary.group_count;
    pageStarts = [0];
    if (table.offsetHeight > scroll.clientHeight) {
      pager.hidden = false;
      const available = scroll.clientHeight - table.tHead.getBoundingClientRect().height
        - table.tFoot.getBoundingClientRect().height - 4;
      let used = 0;
      for (let i = 0; i < body.rows.length; i++) {
        const height = body.rows[i].getBoundingClientRect().height;
        if (used > 0 && used + height > available) {
          pageStarts.push(i);
          used = 0;
        }
        used += height;
      }
    }
    showPage(pageStarts.findLastIndex(start => start <= visibleRow));
  }

  function renderModelSummary(lastPage) {
    body.replaceChildren();
    const { offset, rows } = summary;
    rows.forEach(({model, storage_gb, quantity, supplier_code, supplier_name, received_quantity, batch_number}, index) => {
      const line = body.insertRow();
      if (showSuppliers) line.insertCell().textContent = offset + index + 1;
      const modelCell = line.insertCell();
      modelCell.className = "stage-model-name";
      modelCell.textContent = model || "Not recorded";
      line.insertCell().textContent = storage_gb == null ? "Not recorded" : amount(storage_gb) + " GB";
      if (showSuppliers) {
        const supplier = line.insertCell();
        supplier.className = "stage-model-supplier";
        supplier.textContent = window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(supplier_code, received_quantity, supplier_name, "Not recorded");
        if (batch_number) {
          const stock = document.createElement("small");
          stock.textContent = window.GREENLOOP_BATCH_LABEL?.(batch_number, {
            batch_number, receipt_quantity: received_quantity
          }) ?? batch_number;
          supplier.append(stock);
        }
      }
      line.insertCell().textContent = amount(quantity);
    });
    totalCell.textContent = amount(summary.total);
    scroll.hidden = false;
    fitRows(lastPage ? rows.length - 1 : 0);
  }

  function renderGrades(breakdown) {
    const list = document.createElement("span");
    list.className = "stage-model-grade-list";
    for (const {grade, quantity} of breakdown) {
      const item = document.createElement("span");
      item.className = "stage-model-grade";
      item.textContent = (grade ?? "Not recorded") + " " + amount(quantity);
      list.append(item);
    }
    return list;
  }

  function validBreakdown(breakdown, quantity) {
    if (!Array.isArray(breakdown) || !breakdown.length) return false;
    const seen = new Set();
    let total = 0;
    for (const entry of breakdown) {
      if (!entry || (entry.grade !== null && (typeof entry.grade !== "string" || !entry.grade.trim())) ||
          seen.has(entry.grade) || !Number.isSafeInteger(entry.quantity) || entry.quantity <= 0) return false;
      seen.add(entry.grade);
      total += entry.quantity;
    }
    return total === quantity;
  }

  function appendTechnicianStock(rows) {
    for (const record of rows) {
      const line = body.insertRow();
      const firstForTechnician = technicianGroup?.id !== record.technician_id;
      if (firstForTechnician) {
        const serial = (technicianGroup?.serial ?? 0) + 1;
        technicianGroup = { id: record.technician_id, serial, line };
        line.insertCell().textContent = serial;
        const technician = line.insertCell();
        technician.className = "stage-model-technician";
        technician.textContent = record.technician;
      }
      const model = line.insertCell();
      model.className = "stage-model-name";
      model.textContent = record.model || "Not recorded";
      line.insertCell().textContent = record.storage_gb == null ? "Not recorded" : amount(record.storage_gb) + " GB";
      const grades = line.insertCell();
      grades.className = "stage-model-grades";
      grades.append(renderGrades(record.grade_breakdown));
      line.insertCell().textContent = amount(record.quantity);
      if (firstForTechnician) {
        const total = line.insertCell();
        total.className = "stage-model-tech-total";
        const count = document.createElement("div");
        count.textContent = amount(record.technician_total);
        total.append(count, renderGrades(record.technician_grade_breakdown));
      } else {
        // A technician can continue across a request boundary.
        for (const column of technicianColumns) technicianGroup.line.cells[column].rowSpan++;
      }
    }
    scroll.hidden = false;
  }

  function loadMoreWhenNearEnd() {
    if (!isTechnicianStock(stage) || !dialog.open || !summary || loading || !status.hidden || scroll.hidden) return;
    const nextOffset = summary.offset + pageSize;
    if (nextOffset < summary.group_count && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 96) {
      void load(nextOffset);
    }
  }

  function validSupplier(row) {
    return [row.supplier_code, row.supplier_name, row.batch_number].every(value =>
      value === null || typeof value === "string") &&
      (row.received_quantity === null || (Number.isSafeInteger(row.received_quantity) && row.received_quantity >= 0));
  }

  function isValid(data, expectedStage, offset, suppliers) {
    return data?.stage === expectedStage && data.offset === offset &&
      Number.isSafeInteger(data.group_count) && data.group_count >= 0 &&
      Number.isSafeInteger(data.total) && data.total >= data.group_count && Array.isArray(data.rows) &&
      (isTechnicianStock(expectedStage)
        ? typeof data.snapshot === "string" && /^[a-f0-9]{32}$/.test(data.snapshot)
        : !suppliers || data.version === "20261207-model-summary-suppliers-1") &&
      data.rows.length === Math.min(pageSize, Math.max(0, data.group_count - offset)) &&
      data.rows.every(row => row && (row.model === null || typeof row.model === "string") &&
        (row.storage_gb === null || (Number.isSafeInteger(row.storage_gb) && row.storage_gb >= 0)) &&
        Number.isSafeInteger(row.quantity) && row.quantity > 0 &&
        (isTechnicianStock(expectedStage) ?
          (typeof row.technician_id === "string" && row.technician_id &&
            typeof row.technician === "string" && row.technician.trim() &&
            Number.isSafeInteger(row.technician_total) && row.technician_total >= row.quantity &&
            row.technician_total <= data.total &&
            validBreakdown(row.grade_breakdown, row.quantity) &&
            validBreakdown(row.technician_grade_breakdown, row.technician_total)) : !suppliers || validSupplier(row))) &&
      (data.group_count <= pageSize && offset === 0
        ? data.rows.reduce((sum, row) => sum + row.quantity, 0) === data.total
        : data.rows.reduce((sum, row) => sum + row.quantity, 0) <= data.total);
  }

  async function load(offset = 0, lastPage = false) {
    const activeStage = stage;
    const technicianStock = isTechnicianStock(activeStage);
    const suppliers = showSuppliers;
    const append = technicianStock && offset > 0;
    const version = ++readVersion;
    const current = () => dialog.open && version === readVersion && canView(activeStage);
    if (!append) clear();
    if (!current()) return;
    loading = true;
    refresh.disabled = !append;
    if (append) scroll.setAttribute("aria-busy", "true");
    else message("Loading pending phones…");
    try {
      const client = window.GREENLOOP_GET_CLIENT();
      const result = technicianStock
        ? await client.rpc("get_lab_technician_stock_summary_v1", { p_offset: offset })
        : await client.rpc(suppliers ? "get_pending_model_summary_v2" : "get_pending_model_summary_v1", {
          p_stage: activeStage, p_offset: offset
        });
      if (!current()) return;
      if (result.error || !isValid(result.data, activeStage, offset, suppliers)) throw new Error("Pending model summary could not be verified.");
      if (append && (result.data.group_count !== summary.group_count || result.data.total !== summary.total ||
          result.data.snapshot !== summary.snapshot)) {
        message("Technician stock changed. Select Refresh to see the current list.");
        return;
      }
      summary = result.data;
      if (!summary.rows.length) {
        message(summary.group_count ? "This page changed. Select Refresh to see the current summary." : "No pending phones. Total 0.");
        return;
      }
      message("");
      if (technicianStock) appendTechnicianStock(summary.rows);
      else renderModelSummary(lastPage);
    } catch {
      if (current()) message(technicianStock
        ? "Technician stock could not be loaded. Select Refresh to try again."
        : "Model summary could not be loaded. Select Refresh to try again.");
    } finally {
      if (current()) {
        loading = false;
        refresh.disabled = false;
        scroll.removeAttribute("aria-busy");
        loadMoreWhenNearEnd();
      }
    }
  }

  function setView() {
    const technicianStock = isTechnicianStock(stage);
    const headings = technicianStock
      ? ["S.No", "Technician", "Model", "GB", "Grade Breakdown", "Quantity", "Tech Total"]
      : showSuppliers ? ["S.No", "Model", "GB", "Supplier", "Qty"] : ["Model", "GB", "Qty"];
    dialog.toggleAttribute("data-technician-stock", technicianStock);
    dialog.toggleAttribute("data-supplier-breakdown", showSuppliers);
    supplierToggle.hidden = technicianStock;
    supplierToggle.textContent = showSuppliers ? "Back to Model Summary" : "Show Supplier Breakdown";
    scroll.setAttribute("aria-label", technicianStock
      ? "Pending phones by technician, model, storage and GL grade"
      : showSuppliers ? "Pending phones by model, storage and supplier" : "Pending phones by model and storage");
    table.tHead.rows[0].replaceChildren(...headings.map(label => {
      const column = document.createElement("th");
      column.scope = "col";
      column.textContent = label;
      return column;
    }));
    table.tFoot.rows[0].cells[0].colSpan = headings.length - 1;
    table.tFoot.hidden = technicianStock;
  }

  for (const button of launchers) {
    button.addEventListener("click", () => {
      const target = button.dataset.stageModelSummary;
      if (dialog.open || !Object.hasOwn(stageNames, target) || !canView(target)) return;
      stage = target;
      showSuppliers = false;
      const technicianStock = isTechnicianStock(target);
      title.textContent = technicianStock ? stageNames[target] : stageNames[target] + " Model Summary";
      setView();
      dialog.showModal();
      void load();
    });
  }

  supplierToggle.addEventListener("click", () => {
    if (!dialog.open || isTechnicianStock(stage) || !canView(stage)) return;
    showSuppliers = !showSuppliers;
    setView();
    void load();
  });
  refresh.addEventListener("click", () => void load());
  scroll.addEventListener("scroll", loadMoreWhenNearEnd, { passive: true });
  previous.addEventListener("click", () => {
    if (pageIndex > 0) showPage(pageIndex - 1);
    else if (summary?.offset > 0) void load(summary.offset - pageSize, true);
  });
  next.addEventListener("click", () => {
    if (pageIndex + 1 < pageStarts.length) showPage(pageIndex + 1);
    else if (summary && summary.offset + pageSize < summary.group_count) {
      void load(summary.offset + pageSize);
    }
  });
  window.addEventListener("resize", () => fitRows());
  window.visualViewport?.addEventListener("resize", () => fitRows());
  document.fonts?.ready.then(() => fitRows());
  dialog.querySelector("[data-model-close]").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    ++readVersion;
    stage = "";
    clear();
    message("");
  });
  for (const name of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(name, () => {
      ++readVersion;
      clear();
      message("");
      if (dialog.open) dialog.close();
    });
  }
})();
