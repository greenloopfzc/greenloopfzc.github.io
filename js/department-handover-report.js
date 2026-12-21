(() => {
  "use strict";

  const pageSize = 50;
  const stage = {
    initial_qc: "Initial QC", issuance: "Issuance", laboratory: "Laboratory",
    b_dept: "B-DEPT", final_qc: "Last QC", ready_stock: "Ready Stock"
  };
  const cards = {
    initial: {title: "Initial QC → Next Stage", rows: ["issuance", "laboratory", "b_dept", "ready_stock"], from: "initial_qc"},
    issuance: {title: "Issuance → Next Stage", rows: ["laboratory", "b_dept", "ready_stock"], from: "issuance"},
    to_qc: {title: "Laboratory & B-DEPT → Last QC", rows: ["laboratory", "b_dept"], to: "final_qc"},
    from_qc: {title: "Last QC → Laboratory & B-DEPT", rows: ["laboratory", "b_dept"], from: "final_qc"},
    qc_ready: {title: "Last QC → Ready Stock", rows: [], from: "final_qc", to: "ready_stock"},
    rework: {title: "Ready Stock → Rework", rows: ["initial_qc", "issuance", "final_qc", "laboratory", "b_dept"], from: "ready_stock"}
  };
  const storedRoutes = new Set(Object.entries(cards).flatMap(([key, card]) =>
    card.rows.length ? card.rows.map(row => key + ":" + row) : [key]));
  const balanceDepartments = {
    initial_qc: "Initial QC", issuance: "Issuance", laboratory: "Laboratory",
    b_dept: "B-DEPT", last_qc: "Last QC", ready_stock: "Ready Stock"
  };
  const balanceColumns = { opening: "Opening", in: "In", out: "Out", closing: "Closing" };
  const formatDate = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", dateStyle: "medium", timeStyle: "medium"
  });
  const formatField = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dubai", year: "numeric", month: "2-digit", day: "2-digit"
  });
  const number = new Intl.NumberFormat("en-GB");
  const allowed = () => window.GREENLOOP_CAN?.("view", "reports") &&
    window.GREENLOOP_CAN?.("report_lab_qc_handover", "reports");
  const canFilter = () => window.GREENLOOP_CAN?.("report_lab_qc_handover_search", "reports");
  const canViewExports = () => window.GREENLOOP_CAN?.("view", "stock_exported");
  const currentExportLabel = "Currently Exported · Unique Phones";
  const canViewIntake = () => window.GREENLOOP_CAN?.("view", "stock_received") &&
    window.GREENLOOP_CAN?.("view", "imei_entry");
  const reconciliationLabels = {
    returns: {
      actual: "Actual Supplier Returns", archived: "Archived Return History", other_return: "Other Saved Handovers"
    },
    intake: {
      stock_received: "Original Stock Received", new_intake: "New Stock with IMEI Intake",
      pending: "Pending IMEI Entry", difference: "Intake Difference · By Batch",
      returned_before_imei: "Returned Before IMEI Entry", rma: "RMA Excluded from New Stock",
      outside_intake: "IMEI Entered Outside New-stock Intake",
      reserved_before_imei: "Pending Supplier Return Before IMEI Entry", other_stock: "Other Receipt or Intake Differences"
    }
  };
  const summaryOnly = new Set(["stock_received", "new_intake"]);
  const showWhenNonzero = new Set(["other_return", "reserved_before_imei", "other_stock"]);
  let mounted;

  function unmount() {
    window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
    const state = mounted;
    mounted = null;
    if (!state) return;
    state.request?.abort();
    state.balance.request?.abort();
    state.exports.request?.abort();
    for (const section of Object.values(state.reconciliation)) section.request?.abort();
    if (state.dialog.open) state.dialog.close();
    state.section.remove();
  }

  function hideDetailResults(state) {
    state.results.hidden = state.balance.results.hidden = state.exports.results.hidden =
      state.reconciliationDetails.results.hidden = state.breakdown.hidden = true;
  }

  function openDetails(state, view, title, trigger) {
    state.view = view;
    state.trigger = trigger;
    state.dialogTitle.textContent = title;
    state.dialogStatus.textContent = "";
    state.dialogStatus.classList.remove("is-error");
    state.dialogRefresh.hidden = true;
    hideDetailResults(state);
    if (!state.dialog.open) state.dialog.showModal();
    state.dialogTitle.focus({preventScroll: true});
  }

  function clearDetails(state) {
    if (state.dialog.open) return;
    if (state.view === "transfer") {
      ++state.ticket;
      state.request?.abort();
    } else if (state.view === "balance") {
      ++state.balance.ticket;
      state.balance.request?.abort();
    } else if (state.view === "exports") {
      state.exports.request?.abort();
    } else if (state.view === "reconciliation") {
      const details = state.reconciliationDetails;
      state.reconciliation[details.scope].request?.abort();
      details.body.replaceChildren();
      state.trigger?.setAttribute("aria-pressed", "false");
    } else if (state.view === "technicians") {
      window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
    }
    state.view = null;
    hideDetailResults(state);
    state.exports.body.replaceChildren();
    state.exports.button?.setAttribute("aria-pressed", "false");
    state.body.replaceChildren();
    state.balance.body.replaceChildren();
    state.balance.breakdown.replaceChildren();
    state.dialogStatus.textContent = "";
    for (const button of [...state.transferButtons, ...state.balance.buttons]) button.setAttribute("aria-pressed", "false");
    if (mounted === state && state.trigger?.isConnected && !state.trigger.disabled)
      state.trigger.focus({preventScroll: true});
    state.trigger = null;
  }

  function reportError(error, fallback) {
    return error?.code === "57014" || /statement timeout/i.test(error?.message || "")
      ? "The selected UAE date range took too long to load. Select Refresh to try again."
      : error?.message || fallback;
  }

  function detailError(state, message) {
    state.dialogStatus.textContent = message;
    state.dialogStatus.classList.add("is-error");
    state.dialogRefresh.hidden = false;
  }

  function paintNumber(button, count) {
    button.querySelector("strong").textContent = number.format(count);
    button.classList.toggle("is-zero", count === 0);
  }

  function routeNames(scope) {
    const [key, row] = scope.split(":");
    const card = cards[key];
    return [stage[card.from || row], stage[card.to || row]];
  }

  function routeLabel(scope) {
    return scope.includes(":") ? routeNames(scope).join(" → ") : cards[scope].title;
  }

  function put(row, value, secondary = "") {
    const cell = row.insertCell();
    cell.textContent = value;
    if (secondary) {
      const detail = document.createElement("small");
      detail.textContent = secondary;
      cell.append(detail);
    }
    return cell;
  }

  function putIdentifier(row, value) {
    const identifier = document.createElement("bdi");
    identifier.textContent = value || "Not recorded";
    if (value) identifier.setAttribute("data-gl-copy-identifier", "");
    put(row, "").append(identifier);
  }

  function transferNumber(scope) {
    return `<button type="button" class="handover-number" aria-haspopup="dialog" data-route="${scope}" aria-pressed="false" disabled><strong>—</strong></button>`;
  }

  function transferTable() {
    return `<section class="handover-panel" aria-labelledby="workflow-transfers-title">
      <h3 id="workflow-transfers-title">Workflow Transfers</h3>
      <p class="activity-log-status" data-transfer-status role="status" aria-live="polite"></p>
      <table class="handover-compact-table" aria-labelledby="workflow-transfers-title"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">From</th><th scope="col">To</th><th scope="col">Transferred</th></tr></thead>
        ${Object.entries(cards).map(([key, card]) => {
          if (!card.rows.length) return `<tbody><tr>
            <th scope="row">${stage[card.from]}</th><td>${stage[card.to]}</td><td>${transferNumber(key)}</td>
          </tr></tbody>`;
          return `<tbody>
            <tr class="handover-group"><th scope="rowgroup" colspan="2">${card.title}</th><td>${transferNumber(key)}</td></tr>
            ${card.rows.map(row => {
              const route = key + ":" + row, [from, to] = routeNames(route);
              return `<tr><th scope="row">${from}</th><td>${to}</td><td>${transferNumber(route)}</td></tr>`;
            }).join("")}
          </tbody>`;
        }).join("")}
      </table>
    </section>`;
  }

  function matchesScope(route, scope) {
    return Boolean(scope && (route === scope || route.startsWith(scope + ":")));
  }

  function totalFor(totals, scope) {
    return Object.entries(totals).reduce((sum, [route, count]) => sum + (matchesScope(route, scope) ? count : 0), 0);
  }

  function validTransfers(data, scope, offset, asOf, snapshot) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    return data?.version === "20261221-workflow-handovers-2" && data.scope === scope &&
      Number.isFinite(Date.parse(data.as_of)) && (!asOf || data.as_of === asOf) &&
      /^[a-f0-9]{32}$/.test(data.snapshot || "") && (!snapshot || data.snapshot === snapshot) &&
      data.offset === offset && count(data.total) &&
      data.totals && typeof data.totals === "object" && !Array.isArray(data.totals) &&
      [...storedRoutes].every(key => Object.hasOwn(data.totals, key)) &&
      Object.entries(data.totals).every(([route, value]) => storedRoutes.has(route) && count(value)) &&
      data.total === totalFor(data.totals, scope) &&
      Array.isArray(data.rows) && data.rows.length === Math.max(0, Math.min(pageSize, data.total - offset)) &&
      data.rows.every(row => row?.id && storedRoutes.has(row.route) && matchesScope(row.route, scope) &&
        Number.isFinite(Date.parse(row.sent_at)) && typeof row.final_battery_health_unavailable === "boolean" &&
        (row.final_battery_health === null || Number.isInteger(row.final_battery_health) &&
          row.final_battery_health >= 0 && row.final_battery_health <= 100) &&
        !(row.final_battery_health_unavailable && row.final_battery_health !== null)) &&
      new Set(data.rows.map(row => row.id)).size === data.rows.length;
  }

  function renderTransfers(state, data) {
    state.asOf = data.as_of;
    state.snapshot = data.snapshot;
    state.offset = data.offset;
    for (const button of state.transferButtons) {
      const route = button.dataset.route;
      const count = totalFor(data.totals, route);
      paintNumber(button, count);
      button.setAttribute("aria-label", routeLabel(route) + " · Transferred · " + number.format(count));
      button.setAttribute("aria-pressed", String(state.view === "transfer" && route === data.scope));
      button.disabled = false;
    }
    if (!data.scope || state.view !== "transfer") {
      state.status.textContent = "";
      return;
    }
    state.results.hidden = false;
    state.dialogTitle.textContent = routeLabel(data.scope) + " · Transferred";
    const isReady = data.scope === "qc_ready";
    const isQcHandover = matchesScope(data.scope, "from_qc") || matchesScope(data.scope, "to_qc");
    state.finalHeaders.forEach(header => { header.hidden = !isReady; });
    state.resultHeader.hidden = !isQcHandover;
    for (const [index, item] of data.rows.entries()) {
      const row = state.body.insertRow();
      put(row, data.offset + index + 1);
      const identifier = document.createElement("bdi");
      identifier.textContent = item.imei || item.serial_number || "Not recorded";
      if (item.imei || item.serial_number) identifier.setAttribute("data-gl-copy-identifier", "");
      put(row, "").append(identifier);
      put(row, item.model || "Not recorded", item.storage_gb != null ? item.storage_gb + " GB" : "");
      const [from, to] = routeNames(item.route);
      put(row, from);
      put(row, to);
      if (isReady) {
        put(row, item.final_grade || "Not recorded");
        put(row, item.final_battery_health_unavailable ? "Not available"
          : item.final_battery_health === null ? "Not recorded" : item.final_battery_health + "%");
      }
      if (isQcHandover) {
        const outcome = { pass: "Pass", fail: "Fail" }[item.qc_result];
        const departmentLabel = value => window.GREENLOOP_B_DEPT_LABEL?.(value) || value;
        put(row, outcome || departmentLabel(item.movement_reason) || "—", outcome ? departmentLabel(item.failure_reason) : "");
      }
      put(row, item.sent_by || item.sent_by_id || "User not recorded", formatDate.format(new Date(item.sent_at)));
    }
    state.range.textContent = data.rows.length
      ? (data.offset + 1) + "–" + (data.offset + data.rows.length) + " of " + number.format(data.total)
      : "0 transfers";
    state.previous.disabled = data.offset === 0;
    state.next.disabled = data.offset + pageSize >= data.total;
    state.dialogStatus.textContent = data.total ? "" : "No transfers match this selection.";
  }

  async function load(state, scope = null, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    state.request?.abort();
    const controller = state.request = new AbortController();
    const ticket = ++state.ticket;
    const current = () => mounted === state && ticket === state.ticket && allowed();
    const asOf = refresh ? null : state.asOf, snapshot = refresh ? null : state.snapshot;
    const status = scope ? state.dialogStatus : state.status;
    status.textContent = "Loading transfers…";
    status.classList.remove("is-error");
    if (scope) state.dialogRefresh.hidden = true;
    state.results.hidden = true;
    state.body.replaceChildren();
    state.previous.disabled = state.next.disabled = true;
    if (refresh) state.transferButtons.forEach(button => {
      button.querySelector("strong").textContent = "—";
      button.disabled = true;
    });
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_workflow_handovers_v2", {
        ...state.filters, p_scope: scope, p_offset: offset, p_as_of: asOf, p_snapshot: snapshot
      }, {signal: controller.signal});
      if (!current()) return;
      if (error) throw error;
      if (!validTransfers(data, scope, offset, asOf, snapshot)) throw Error("Transfer results could not be verified. Select Refresh.");
      renderTransfers(state, data);
    } catch (error) {
      if (!current()) return;
      if (scope) {
        detailError(state, reportError(error, "Transfers could not load. Select Refresh."));
        return;
      }
      state.asOf = state.snapshot = null;
      for (const button of state.transferButtons) {
        button.querySelector("strong").textContent = "—";
        button.setAttribute("aria-pressed", "false");
        button.disabled = true;
      }
      state.status.textContent = reportError(error, "Transfers could not load. Select Refresh.");
      state.status.classList.add("is-error");
    }
  }

  const stockCards = [
    ["Chaman Transfers", [
      ["chaman_sent", "Sent to Chaman"], ["chaman_shop_received", "Received by Chaman"],
      ["chaman_out_pending", "Chaman receiving pending"], ["chaman_return_sent", "Return sent to GreenLoop"],
      ["chaman_received", "Received back by GreenLoop"], ["chaman_return_pending", "GreenLoop receiving pending"]
    ]],
    ["Exports", [
      ["exported", "First Export"], ["reexported", "Re-export"],
      ["export_recheck", "Sent Back for Recheck"], ["stock_out", "Stock out"]
    ]],
    ["Supplier Returns", [
      ["return_requested", "Return requested"], ["return_pending", "Pending handover"],
      ["return_handed_over", "Handed over"], ["return_cancelled", "Cancelled / rejected"]
    ]],
    ["Replacements", [["replacement_received", "Replacement received"]]],
    ["New Stock → Initial QC", [["new_stock_initial", "New phones received"]]],
    ["Pending for Parts / Issued Back", [
      ["parts_hold", "Received into Pending for Parts"],
      ["parts_released", "Issued Back to Laboratory"]
    ]]
  ];
  const stockLabels = Object.fromEntries(stockCards.flatMap(([, rows]) => rows));
  const reasonLabels = {
    ...stockLabels, chaman_receive_undone: "GreenLoop receiving undone",
    chaman_removed: "Chaman dispatch removed", rework: "Ready Stock rework",
    transfer: "Stage transfer", other: "Other recorded movement", multiple_changes: "Multiple changes at the same time"
  };
  const movementStages = {
    ...balanceDepartments, chaman: "Chaman Shop", exported: "Exported",
    supplier_return: "Supplier Return", company_receiving: "GreenLoop receiving",
    new_stock: "New Stock", pending_for_parts: "Pending for Parts"
  };
  const summarySelection = { department: null, metric: null, reason: null, stock: null };
  const stageName = key => Object.hasOwn(movementStages, key) ? movementStages[key] : "Not recorded";

  function exportHeadings() {
    return (canViewExports() ? `
      <tr class="handover-current-export">
        <th scope="row">${currentExportLabel}</th>
        <td><button type="button" class="handover-number" aria-haspopup="dialog" aria-pressed="false"
          data-current-export-count disabled><strong>—</strong></button></td>
      </tr>
      <tr data-current-export-notice hidden><td colspan="2" role="status"></td></tr>` : "") + `
      <tr class="handover-period-heading"><th scope="row" colspan="2">Selected Period · Export Activity</th></tr>`;
  }

  function reconciliationRows(scope) {
    const title = scope === "returns" ? "Handovers in Selected Period" : "Intake Reconciliation · All History";
    return `
      <tr class="handover-period-heading"><th scope="row" colspan="2">${title}</th></tr>
      ${Object.entries(reconciliationLabels[scope]).map(([key, label]) => `
        <tr data-reconciliation-row="${key}" ${showWhenNonzero.has(key) ? "hidden" : ""}>
          <th scope="row">${label}</th><td>${summaryOnly.has(key) ? `<strong data-reconciliation-value="${key}">—</strong>` : `
            <button type="button" class="handover-number" aria-haspopup="dialog" aria-pressed="false" data-reconciliation-button="${key}"
              disabled><strong data-reconciliation-value="${key}">—</strong></button>`}</td>
        </tr>`).join("")}
      <tr data-reconciliation-notice="${scope}" hidden><td colspan="2" role="status"></td></tr>`;
  }

  function stockSection() {
    return `<section class="handover-panel" aria-labelledby="stock-movements-heading">
      <h3 id="stock-movements-heading">Stock Movements</h3>
      <table class="handover-compact-table" aria-labelledby="stock-movements-heading"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">Movement</th><th scope="col">Phones</th></tr></thead>
        ${stockCards.map(([title, rows]) => `<tbody>
          <tr class="handover-group"><th scope="rowgroup" colspan="2">${title}</th></tr>
          ${title === "Exports" ? exportHeadings() : ""}
          ${rows.filter(([key]) => key !== "return_handed_over").map(([key, label]) => `
            <tr><th scope="row">${key === "new_stock_initial" ? "New Phones Received · Selected Period" : label}</th><td>
              <button type="button" class="handover-number" aria-haspopup="dialog" data-stock-button="${key}" aria-pressed="false" disabled>
                <strong data-stock-value="${key}">—</strong>
              </button>
            </td></tr>`).join("")}
          ${title === "Supplier Returns" ? reconciliationRows("returns") : ""}
          ${title === "New Stock → Initial QC" && canViewIntake() ? reconciliationRows("intake") : ""}
        </tbody>`).join("")}
      </table>
    </section>`;
  }

  function balanceCard() {
    return `<section class="handover-panel handover-balance-panel">
      <h3 id="department-balance-title">Department Balance</h3>
      <table class="handover-compact-table handover-compact-balance" aria-labelledby="department-balance-title"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">Department</th>
          ${Object.values(balanceColumns).map(name => `<th scope="col" class="${name === "Closing" ? "handover-closing" : ""}">${name}</th>`).join("")}</tr></thead>
        <tbody>${Object.entries(balanceDepartments).map(([key, name]) => `
          <tr data-balance-row="${key}"><th scope="row">${name}</th>
            <td data-balance-value="opening">—</td>
            ${["in", "out", "closing"].map(metric => `<td class="${metric === "closing" ? "handover-closing" : ""}">
              <button type="button" class="handover-number" aria-haspopup="dialog"
                ${metric === "closing" ? `data-balance-department="${key}"` : `data-balance-activity="${key}"`}
                data-department="${key}" data-metric="${metric}" aria-pressed="false" disabled>
                <strong data-balance-value="${metric}">—</strong>
              </button></td>`).join("")}
          </tr>`).join("")}</tbody>
      </table>
      <p class="activity-log-status" data-balance-status role="status"></p>
    </section>`;
  }

  function validBalance(data, selection, offset, asOf, snapshot) {
    const {department, metric, reason, stock} = selection;
    const count = n => Number.isSafeInteger(n) && n >= 0;
    if (data?.version !== "20261221-stock-movements-3" || Object.keys(summarySelection).some(key => data[key] !== selection[key]) ||
      data.offset !== offset || !Number.isFinite(Date.parse(data.as_of)) || (asOf && data.as_of !== asOf) ||
      !/^[a-f0-9]{32}$/.test(data.snapshot || "") || (snapshot && data.snapshot !== snapshot) ||
      !Number.isFinite(Date.parse(data.opening_at)) || !Number.isFinite(Date.parse(data.closing_at)) ||
      Date.parse(data.opening_at) > Date.parse(data.closing_at) || data.ambiguous !== 0 || !count(data.total) ||
      !Object.keys(stockLabels).every(key => count(data.stock_totals?.[key])) ||
      !Object.keys(balanceDepartments).every(key => {
        const row = data.totals?.[key];
        return row && Object.keys(balanceColumns).every(field => count(row[field])) &&
          row.opening + row.in - row.out === row.closing;
      })) return false;
    if (!data.breakdown || typeof data.breakdown !== "object" || Array.isArray(data.breakdown)) return false;
    const reasons = Object.entries(data.breakdown);
    if (reasons.some(([key, n]) => !Object.hasOwn(reasonLabels, key) || !count(n))) return false;
    const flow = metric === "in" || metric === "out";
    const total = stock ? data.stock_totals[stock] : department ? data.totals[department][metric || "closing"] : 0;
    if (reasons.reduce((sum, [, n]) => sum + n, 0) !== (flow ? total : 0)) return false;
    return data.total === (reason ? data.breakdown[reason] || 0 : total) &&
      Array.isArray(data.rows) && data.rows.length === Math.max(0, Math.min(pageSize, data.total - offset)) &&
      data.rows.every(row => row?.id && Number.isFinite(Date.parse(row.entered_at)) &&
        (stock ? row.kind === stock : flow ? Object.hasOwn(reasonLabels, row.kind) && (!reason || row.kind === reason) : row.kind === null)) &&
      new Set(data.rows.map(row => row.id)).size === data.rows.length;
  }

  function renderBalanceDetails(state, data, selection) {
    const balance = state.balance, {department, metric, reason, stock} = selection;
    balance.results.hidden = state.view !== "balance" || !(department || stock);
    if (balance.results.hidden) return;
    const closing = metric === "closing";
    const paired = stock === "replacement_received";
    const referenceHeader = stock === "new_stock_initial" ? "Batch / Original Qty" : "Reference";
    state.dialogTitle.textContent = stock ? stockLabels[stock] : balanceDepartments[department] + " · " +
      (closing ? "Closing Balance" : balanceColumns[metric] + (reason ? " · " + reasonLabels[reason] : ""));
    const headers = ["S.No", paired ? "New IMEI" : "IMEI / Serial", "Model", "GB"];
    if (paired) headers.splice(1, 0, "Returned IMEI / Serial");
    headers.push(...(closing ? ["Color", "In department since · UAE"] : ["Movement", "From", "To", referenceHeader, "User · UAE"]));
    balance.headers.replaceChildren(...headers.map(name => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = name;
      return th;
    }));
    const reasons = Object.entries(data.breakdown);
    if (reasons.length) {
      for (const [key, count] of [["", Object.values(data.breakdown).reduce((a, b) => a + b, 0)], ...reasons]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.dataset.balanceReason = key;
        button.textContent = (reasonLabels[key] || "All movements") + " · " + number.format(count);
        button.setAttribute("aria-pressed", String((reason || "") === key));
        balance.breakdown.append(button);
      }
    }
    data.rows.forEach((item, index) => {
      const row = balance.body.insertRow();
      put(row, data.offset + index + 1);
      if (paired) putIdentifier(row, item.prior_imei);
      putIdentifier(row, item.imei || item.serial_number);
      put(row, item.model || "—");
      put(row, item.storage_gb != null ? item.storage_gb + " GB" : "—");
      const at = formatDate.format(new Date(item.entered_at));
      if (closing) {
        put(row, item.color || "—");
        put(row, at);
      } else {
        put(row, reasonLabels[item.kind]);
        put(row, stageName(item.from_stage));
        put(row, stageName(item.to_stage));
        put(row, item.reference || "—");
        put(row, item.actor || "User not recorded", at);
      }
    });
    balance.range.textContent = data.rows.length
      ? (data.offset + 1) + "–" + (data.offset + data.rows.length) + " of " + number.format(data.total)
      : closing ? "0 phones" : "0 movements";
    balance.previous.disabled = data.offset === 0;
    balance.next.disabled = data.offset + pageSize >= data.total;
  }

  async function loadBalance(state, selection = summarySelection, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const balance = state.balance, ticket = ++balance.ticket;
    balance.request?.abort();
    const controller = balance.request = new AbortController();
    const current = () => mounted === state && ticket === balance.ticket && allowed();
    const asOf = refresh ? null : balance.asOf, snapshot = refresh ? null : balance.snapshot;
    const {department, metric, reason, stock} = selection;
    const details = Boolean(department || stock);
    const status = details ? state.dialogStatus : balance.status;
    status.textContent = "Loading balances and stock movements…";
    status.classList.remove("is-error");
    if (details) state.dialogRefresh.hidden = true;
    balance.previous.disabled = balance.next.disabled = true;
    balance.results.hidden = true;
    balance.body.replaceChildren();
    balance.breakdown.replaceChildren();
    if (refresh) clearBalanceCounts(balance);
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_stock_movements_v3", {
        ...state.filters, p_department: department, p_metric: metric, p_reason: reason,
        p_stock: stock, p_offset: offset, p_as_of: asOf, p_snapshot: snapshot
      }, {signal: controller.signal});
      if (!current()) return;
      if (error) throw error;
      if (Number.isSafeInteger(data?.ambiguous) && data.ambiguous > 0)
        throw Error("Some saved movements disagree at the same time. Department balances could not be verified.");
      if (!validBalance(data, selection, offset, asOf, snapshot)) throw Error("Stock movements could not be verified. Select Refresh.");
      balance.asOf = data.as_of;
      balance.snapshot = data.snapshot;
      balance.offset = offset;
      balance.status.textContent = "Closing at " + formatDate.format(new Date(data.closing_at)) + " UAE";
      for (const row of balance.rows) {
        for (const value of row.querySelectorAll("[data-balance-value]"))
          if (value.dataset.balanceValue === "opening") value.textContent = number.format(data.totals[row.dataset.balanceRow].opening);
      }
      for (const button of balance.buttons) {
        const key = button.dataset.department, field = button.dataset.metric, kind = button.dataset.stockButton;
        const label = kind ? stockLabels[kind] : balanceDepartments[key] + " · " + balanceColumns[field];
        const count = kind ? data.stock_totals[kind] : data.totals[key][field];
        paintNumber(button, count);
        button.disabled = false;
        button.setAttribute("aria-label", label + " · " + number.format(count));
        button.setAttribute("aria-pressed", String(state.view === "balance" && (kind ? kind === stock : key === department && field === metric)));
      }
      renderBalanceDetails(state, data, selection);
      if (details) state.dialogStatus.textContent = "";
    } catch (error) {
      if (!current()) return;
      if (details) {
        detailError(state, reportError(error, "Stock movements could not be loaded."));
        return;
      }
      balance.asOf = balance.snapshot = null;
      clearBalanceCounts(balance);
      balance.status.textContent = reportError(error, "Stock movements could not be loaded.");
      balance.status.classList.add("is-error");
    }
  }

  function validCurrentExports(data, offset, summary) {
    if (!data || !Number.isSafeInteger(data.total) || data.total < 0 ||
        typeof data.snapshot !== "string" || !/^[a-f0-9]{32}$/.test(data.snapshot) ||
        data.offset !== offset || !Array.isArray(data.rows)) return false;
    if (offset === null) return data.rows.length === 0;
    return data.total === summary.total && data.snapshot === summary.snapshot &&
      data.rows.length === Math.min(pageSize, data.total - offset) &&
      data.rows.every(item => item && ["imei", "serial_number", "model", "color"]
        .every(key => item[key] === null || typeof item[key] === "string") &&
        (item.storage_gb === null || Number.isSafeInteger(item.storage_gb)));
  }

  async function loadCurrentExports(state, offset = null) {
    const currentExports = state.exports;
    if (!currentExports.button || !canViewExports()) return;
    const details = offset !== null;
    const summary = currentExports.summary;
    if (details && !summary) return;
    currentExports.request?.abort();
    const controller = currentExports.request = new AbortController();
    if (details) {
      currentExports.previous.disabled = currentExports.next.disabled = true;
      currentExports.results.hidden = true;
      currentExports.body.replaceChildren();
      state.dialogStatus.textContent = "Loading exported phones…";
    } else {
      currentExports.button.disabled = true;
      currentExports.button.removeAttribute("aria-label");
      currentExports.button.querySelector("strong").textContent = "—";
      currentExports.summary = null;
      currentExports.notice.hidden = true;
      currentExports.status.textContent = "";
    }
    const isCurrent = () => mounted === state && !controller.signal.aborted && canViewExports() &&
      (!details || (state.dialog.open && state.view === "exports"));
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_handover_current_exports_v1", {
        p_offset: offset, p_snapshot: details ? summary.snapshot : null
      }, {signal: controller.signal});
      if (!isCurrent()) return;
      if (error) throw error;
      if (!validCurrentExports(data, offset, summary)) throw Error("Currently Exported data could not be verified. Select Refresh.");
      if (!details) {
        currentExports.summary = {total: data.total, snapshot: data.snapshot};
        paintNumber(currentExports.button, data.total);
        currentExports.button.setAttribute("aria-label", currentExportLabel + " · " + number.format(data.total));
        currentExports.button.disabled = false;
        return;
      }

      data.rows.forEach((item, index) => {
        const row = currentExports.body.insertRow();
        put(row, offset + index + 1);
        putIdentifier(row, item.imei || item.serial_number);
        put(row, item.model || "—");
        put(row, item.storage_gb === null ? "—" : item.storage_gb + " GB");
        put(row, item.color || "—");
      });
      currentExports.offset = offset;
      currentExports.range.textContent = data.rows.length
        ? (offset + 1) + "–" + (offset + data.rows.length) + " of " + number.format(data.total) : "0 phones";
      currentExports.previous.disabled = offset === 0;
      currentExports.next.disabled = offset + pageSize >= data.total;
      currentExports.results.hidden = false;
      state.dialogStatus.textContent = "";
    } catch (error) {
      if (!isCurrent()) return;
      if (details) detailError(state, error?.message || "Exported phones could not load. Select Refresh report.");
      else {
        currentExports.status.textContent = "Currently Exported could not load. Select Refresh to try again.";
        currentExports.notice.hidden = false;
      }
    }
  }

  function validReconciliation(data, scope, key, offset, previous) {
    if (!data || data.offset !== offset || typeof data.snapshot !== "string" || !/^[a-f0-9]{32}$/.test(data.snapshot) ||
      !Array.isArray(data.rows) || !Object.keys(reconciliationLabels[scope]).every(field => {
        const value = data.counts?.[field];
        return Number.isSafeInteger(value) && (value >= 0 || ["difference", "other_stock"].includes(field));
      })) return false;
    if (!key) return data.rows.length === 0;
    const total = scope === "intake" ? data.row_count : data.counts[key];
    if (!Number.isSafeInteger(total) || total < offset || data.snapshot !== previous.snapshot ||
        data.rows.length !== Math.min(pageSize, total - offset) ||
        !Object.keys(data.counts).every(field => data.counts[field] === previous.counts[field])) return false;
    return data.rows.every(row => row && (row.batch === null || typeof row.batch === "string") &&
      (scope === "intake" ? Object.keys(reconciliationLabels.intake).every(field => Number.isSafeInteger(row[field])) :
        [row.return_number, row.imei].every(value => value === null || typeof value === "string") &&
        Number.isFinite(Date.parse(row.handed_over_at)) &&
        (row.archived_at === null || Number.isFinite(Date.parse(row.archived_at)))));
  }

  function renderReconciliationDetails(state, scope, data, key, offset) {
    const details = state.reconciliationDetails;
    const columns = scope === "returns" ? ["S.No", "Return Reference", "IMEI / Serial", "Batch", "Handed Over · UAE", "Archived · UAE"] :
      ["S.No", "Batch", "Original Stock", "New Intake", "Pending IMEI", "Difference",
        ...(key === "difference" ? ["Returned Before IMEI", "RMA", "Outside New Intake", "Reserved", "Other"] : key === "pending" ? [] : [reconciliationLabels.intake[key]])];
    details.headers.replaceChildren(...columns.map(label => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      return th;
    }));
    for (const [index, item] of data.rows.entries()) {
      const row = details.body.insertRow();
      put(row, offset + index + 1);
      if (scope === "returns") {
        put(row, item.return_number || "Not recorded");
        putIdentifier(row, item.imei);
        putIdentifier(row, item.batch);
        put(row, formatDate.format(new Date(item.handed_over_at)));
        put(row, item.archived_at ? formatDate.format(new Date(item.archived_at)) : "—");
      } else {
        putIdentifier(row, item.batch);
        const measures = ["stock_received", "new_intake", "pending", "difference"];
        if (key === "difference") measures.push("returned_before_imei", "rma", "outside_intake", "reserved_before_imei", "other_stock");
        else if (key !== "pending") measures.push(key);
        for (const field of measures) put(row, number.format(item[field]));
      }
    }
    const total = scope === "intake" ? data.row_count : data.counts[key];
    details.offset = offset;
    details.range.textContent = data.rows.length
      ? (offset + 1) + "–" + (offset + data.rows.length) + " of " + number.format(total)
      : scope === "intake" ? "0 batches" : "0 returns";
    details.previous.disabled = offset === 0;
    details.next.disabled = offset + pageSize >= total;
    details.results.hidden = false;
    state.dialogStatus.textContent = "";
  }

  async function loadReconciliation(state, scope, key = null, offset = null) {
    const section = state.reconciliation[scope];
    const details = state.reconciliationDetails;
    if (!section.notice || (scope === "intake" && !canViewIntake())) return;
    const previous = section.summary;
    if (key && !previous) return;
    section.request?.abort();
    const controller = section.request = new AbortController();
    if (key) {
      details.results.hidden = true;
      details.body.replaceChildren();
      details.previous.disabled = details.next.disabled = true;
      state.dialogStatus.textContent = "Loading breakdown…";
    } else {
      section.summary = null;
      section.notice.hidden = true;
      section.values.forEach(node => { node.textContent = "—"; });
      section.buttons.forEach(button => { button.disabled = true; });
    }
    const isCurrent = () => mounted === state && !controller.signal.aborted &&
      (scope !== "intake" || canViewIntake()) && (!key || (state.dialog.open && state.view === "reconciliation"));
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_handover_returns_intake_v1", {
        ...(scope === "returns" ? state.filters : {}), p_scope: scope, p_metric: key,
        p_offset: offset, p_snapshot: key ? previous.snapshot : null
      }, {signal: controller.signal});
      if (!isCurrent()) return;
      if (error) throw error;
      if (!validReconciliation(data, scope, key, offset, previous)) throw Error("Breakdown could not be verified. Select Refresh.");
      if (key) {
        renderReconciliationDetails(state, scope, data, key, offset);
      } else {
        section.summary = {snapshot: data.snapshot, counts: data.counts};
        for (const value of section.values) {
          const field = value.dataset.reconciliationValue;
          const total = data.counts[field];
          value.textContent = number.format(total);
          if (showWhenNonzero.has(field)) value.closest("tr").hidden = total === 0;
        }
        for (const button of section.buttons) {
          const field = button.dataset.reconciliationButton;
          button.setAttribute("aria-label", reconciliationLabels[scope][field] + " · " + number.format(data.counts[field]));
          button.disabled = false;
        }
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (key) detailError(state, reportError(error, "Breakdown could not load. Select Refresh report."));
      else {
        section.notice.querySelector("td").textContent = reportError(error, "Breakdown could not load. Select Refresh.");
        section.notice.hidden = false;
      }
    }
  }

  function clearBalanceCounts(balance) {
    balance.values.forEach(value => { value.textContent = "—"; });
    balance.buttons.forEach(button => {
      button.disabled = true;
      button.setAttribute("aria-pressed", "false");
    });
  }

  function mount(host, rowCount) {
    unmount();
    if (!host || !allowed()) return;
    if (rowCount) rowCount.textContent = "UAE time";
    host.innerHTML = `
      <section class="handover-report" data-department-handovers aria-label="Handover Reports" data-capability="report_lab_qc_handover" data-capability-page="reports">
        <form class="activity-log-filters">
          <label data-date-filter>From (UAE)<input name="p_from" type="datetime-local" required></label>
          <label data-date-filter>To (UAE)<input name="p_to" type="datetime-local" required></label>
          <div class="activity-log-actions">
            <button type="submit" class="primary-button" data-date-filter>View report</button>
            <button type="button" class="secondary-button" data-handover-today>Today</button>
            <button type="button" class="secondary-button" data-handover-refresh>Refresh</button>
            <button type="button" class="secondary-button" data-lab-breakdown aria-haspopup="dialog">Laboratory technician breakdown</button>
          </div>
        </form>
        <div class="handover-compact">
          ${balanceCard()}
          <div class="handover-compact-grid">${transferTable()}${stockSection()}</div>
        </div>
        <dialog class="handover-dialog" data-handover-dialog aria-labelledby="handover-dialog-title">
          <div class="handover-dialog-bar">
            <h3 id="handover-dialog-title" data-dialog-title tabindex="-1"></h3>
            <button type="button" class="secondary-button" data-dialog-close>Close</button>
          </div>
          <p class="activity-log-status" data-dialog-status role="status" aria-live="polite"></p>
          <button type="button" class="secondary-button" data-dialog-refresh hidden>Refresh report</button>
        <section data-handover-results hidden>
          <div class="handover-table" role="region" aria-label="Handover phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout><thead><tr><th>S.No</th><th>IMEI / Serial</th><th>Model / GB</th><th>From</th><th>To</th>
              <th data-final-field hidden>Final Grade</th><th data-final-field hidden>Final BH</th>
              <th data-qc-outcome hidden>Reason</th><th>Transferred by · UAE</th></tr></thead><tbody></tbody></table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-handover-prev disabled>Previous</button>
            <span data-handover-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-handover-next disabled>Next</button>
          </div>
        </section>
        <section data-balance-results hidden>
          <div class="activity-log-actions" data-balance-breakdown aria-label="Breakdown by movement"></div>
          <div class="handover-table" role="region" aria-label="Stock movement phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr data-balance-headers></tr></thead>
              <tbody></tbody>
            </table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-balance-prev disabled>Previous</button>
            <span data-balance-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-balance-next disabled>Next</button>
          </div>
        </section>
        <section data-current-export-results hidden>
          <div class="handover-table" role="region" aria-label="Currently exported phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr><th scope="col">S.No</th><th scope="col">IMEI / Serial</th><th scope="col">Model</th>
                <th scope="col">GB</th><th scope="col">Color</th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-current-export-prev disabled>Previous</button>
            <span data-current-export-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-current-export-next disabled>Next</button>
          </div>
        </section>
        <section data-reconciliation-results hidden>
          <div class="handover-table" role="region" aria-label="Handover reconciliation details" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr></tr></thead><tbody></tbody>
            </table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-reconciliation-prev disabled>Previous</button>
            <span data-reconciliation-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-reconciliation-next disabled>Next</button>
          </div>
        </section>
        <div data-lab-breakdown-host hidden></div>
        </dialog>
      </section>`;
    const section = host.querySelector(".handover-report");
    const find = selector => section.querySelector(selector);
    const form = find("form");
    const state = mounted = {
      section, dialog: find("[data-handover-dialog]"), dialogTitle: find("[data-dialog-title]"),
      dialogStatus: find("[data-dialog-status]"), dialogRefresh: find("[data-dialog-refresh]"),
      breakdown: find("[data-lab-breakdown-host]"),
      ticket: 0, filters: {}, transferButtons: [...section.querySelectorAll("[data-route]")],
      status: find("[data-transfer-status]"), results: find("[data-handover-results]"), body: find("[data-handover-results] tbody"),
      range: find("[data-handover-range]"),
      previous: find("[data-handover-prev]"), next: find("[data-handover-next]"),
      finalHeaders: [...section.querySelectorAll("[data-final-field]")], resultHeader: find("[data-qc-outcome]"),
      asOf: null, snapshot: null, route: null, offset: 0, view: null,
      reconciliation: Object.fromEntries(Object.keys(reconciliationLabels).map(scope => {
        const keys = Object.keys(reconciliationLabels[scope]);
        const select = attribute => keys.map(key => find("[" + attribute + '="' + key + '"]')).filter(Boolean);
        return [scope, {notice: find('[data-reconciliation-notice="' + scope + '"]'),
          values: select("data-reconciliation-value"), buttons: select("data-reconciliation-button")}];
      })),
      reconciliationDetails: {
        results: find("[data-reconciliation-results]"), headers: find("[data-reconciliation-results] thead tr"),
        body: find("[data-reconciliation-results] tbody"), range: find("[data-reconciliation-range]"),
        previous: find("[data-reconciliation-prev]"), next: find("[data-reconciliation-next]")
      },
      exports: {
        button: find("[data-current-export-count]"), notice: find("[data-current-export-notice]"),
        status: find("[data-current-export-notice] td"), results: find("[data-current-export-results]"),
        body: find("[data-current-export-results] tbody"), range: find("[data-current-export-range]"),
        previous: find("[data-current-export-prev]"), next: find("[data-current-export-next]")
      },
      balance: {
        ticket: 0, asOf: null, snapshot: null, selection: summarySelection, offset: 0,
        buttons: [...section.querySelectorAll("[data-department][data-metric], [data-stock-button]")],
        rows: [...section.querySelectorAll("[data-balance-row]")],
        values: [...section.querySelectorAll("[data-balance-value], [data-stock-value]")],
        headers: find("[data-balance-headers]"), breakdown: find("[data-balance-breakdown]"),
        status: find("[data-balance-status]"), results: find("[data-balance-results]"),
        body: find("[data-balance-results] tbody"),
        range: find("[data-balance-range]"), previous: find("[data-balance-prev]"), next: find("[data-balance-next]")
      }
    };
    const balance = state.balance;

    function refreshReports(refreshExports = false) {
      if (refreshExports) {
        void loadCurrentExports(state);
        void loadReconciliation(state, "intake");
      }
      void loadReconciliation(state, "returns");
      void load(state, null, 0, true);
      void loadBalance(state, summarySelection, 0, true);
    }

    function today() {
      const fields = Object.fromEntries(formatField.formatToParts(new Date()).map(part => [part.type, part.value]));
      const day = [fields.year, fields.month, fields.day].join("-");
      form.elements.p_from.value = day + "T00:00";
      form.elements.p_to.value = day + "T23:59";
      state.filters = {};
      state.view = null;
      refreshReports();
    }

    for (const control of section.querySelectorAll("[data-date-filter]")) control.hidden = !canFilter();
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!canFilter()) return;
      state.filters = { p_from: form.elements.p_from.value, p_to: form.elements.p_to.value };
      refreshReports();
    });
    find("[data-handover-today]").addEventListener("click", today);
    find("[data-handover-refresh]").addEventListener("click", () => refreshReports(true));
    find("[data-dialog-close]").addEventListener("click", () => state.dialog.close());
    state.dialog.addEventListener("close", () => {
      clearDetails(state);
      if (state.refreshOnClose && mounted === state) {
        state.refreshOnClose = false;
        refreshReports(true);
      }
    });
    state.dialogRefresh.addEventListener("click", () => {
      state.refreshOnClose = true;
      state.dialog.close();
    });
    find("[data-lab-breakdown]").addEventListener("click", event => {
      openDetails(state, "technicians", "Laboratory technician breakdown", event.currentTarget);
      state.breakdown.hidden = false;
      window.GREENLOOP_LAB_QC_HANDOVER?.mount(state.breakdown, document.createElement("span"), state.filters);
    });
    state.previous.addEventListener("click", () => void load(state, state.route, state.offset - pageSize));
    state.next.addEventListener("click", () => void load(state, state.route, state.offset + pageSize));
    state.transferButtons.forEach(button => button.addEventListener("click", () => {
      state.route = button.dataset.route;
      openDetails(state, "transfer", routeLabel(state.route) + " · Transferred", button);
      balance.results.hidden = true;
      balance.buttons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void load(state, state.route);
    }));
    balance.buttons.forEach(button => button.addEventListener("click", () => {
      balance.selection = {...summarySelection, department: button.dataset.department || null,
        metric: button.dataset.metric || null, stock: button.dataset.stockButton || null};
      const {department, metric, stock} = balance.selection;
      openDetails(state, "balance", stock ? stockLabels[stock]
        : balanceDepartments[department] + " · " + balanceColumns[metric], button);
      state.results.hidden = true;
      state.body.replaceChildren();
      state.transferButtons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void loadBalance(state, balance.selection);
    }));
    balance.previous.addEventListener("click", () => void loadBalance(state, balance.selection, balance.offset - pageSize));
    balance.next.addEventListener("click", () => void loadBalance(state, balance.selection, balance.offset + pageSize));
    balance.breakdown.addEventListener("click", event => {
      const button = event.target.closest("[data-balance-reason]");
      if (!button) return;
      balance.selection = {...balance.selection, reason: button.dataset.balanceReason || null};
      void loadBalance(state, balance.selection);
    });
    const currentExports = state.exports;
    currentExports.button?.addEventListener("click", () => {
      openDetails(state, "exports", currentExportLabel, currentExports.button);
      currentExports.button.setAttribute("aria-pressed", "true");
      void loadCurrentExports(state, 0);
    });
    currentExports.previous.addEventListener("click", () => void loadCurrentExports(state, currentExports.offset - pageSize));
    currentExports.next.addEventListener("click", () => void loadCurrentExports(state, currentExports.offset + pageSize));
    const details = state.reconciliationDetails;
    for (const [scope, section] of Object.entries(state.reconciliation)) {
      for (const button of section.buttons) button.addEventListener("click", () => {
        details.scope = scope;
        details.key = button.dataset.reconciliationButton;
        openDetails(state, "reconciliation", reconciliationLabels[scope][details.key], button);
        button.setAttribute("aria-pressed", "true");
        void loadReconciliation(state, scope, details.key, 0);
      });
    }
    details.previous.addEventListener("click", () => void loadReconciliation(state, details.scope, details.key, details.offset - pageSize));
    details.next.addEventListener("click", () => void loadReconciliation(state, details.scope, details.key, details.offset + pageSize));
    today();
    void loadCurrentExports(state);
    void loadReconciliation(state, "intake");
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_DEPARTMENT_HANDOVERS = { mount, unmount };
})();
