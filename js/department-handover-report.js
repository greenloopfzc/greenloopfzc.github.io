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
  let mounted;

  function unmount() {
    window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
    mounted?.section.remove();
    mounted = null;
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

  function summaryRow(scope, name) {
    return `<tr><th scope="row">${name}</th><td>
      <button type="button" class="handover-card" data-route="${scope}" aria-pressed="false" disabled><strong>—</strong></button>
    </td></tr>`;
  }

  function transferCard([key, card]) {
    return `<section class="handover-direction" data-transfer-card="${key}">
      <h3 id="handover-route-${key}">${card.title}</h3>
      <table class="handover-summary" aria-labelledby="handover-route-${key}"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">${card.from ? "Destination" : "From"}</th><th scope="col">Transferred</th></tr></thead>
        <tbody>${card.rows.length
          ? card.rows.map(row => summaryRow(key + ":" + row, stage[row])).join("")
          : summaryRow(key, stage[card.to])}</tbody>
        ${card.rows.length ? `<tfoot>${summaryRow(key, "Total")}</tfoot>` : ""}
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
    return data?.version === "20261221-workflow-handovers-1" && data.scope === scope &&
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
      const count = number.format(totalFor(data.totals, route));
      button.querySelector("strong").textContent = count;
      button.setAttribute("aria-label", routeLabel(route) + " · Transferred · " + count);
      button.setAttribute("aria-pressed", String(state.view === "transfer" && route === data.scope));
      button.disabled = false;
    }
    if (!data.scope || state.view !== "transfer") {
      state.status.textContent = "";
      return;
    }
    state.results.hidden = false;
    state.heading.textContent = routeLabel(data.scope) + " · Transferred";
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
    state.status.textContent = data.total ? "" : "No transfers match this selection.";
  }

  async function load(state, scope = null, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const ticket = ++state.ticket;
    const current = () => mounted === state && ticket === state.ticket && allowed();
    const asOf = refresh ? null : state.asOf, snapshot = refresh ? null : state.snapshot;
    state.status.textContent = "Loading transfers…";
    state.status.classList.remove("is-error");
    state.results.hidden = true;
    state.body.replaceChildren();
    state.previous.disabled = state.next.disabled = true;
    if (refresh) state.transferButtons.forEach(button => {
      button.querySelector("strong").textContent = "—";
      button.disabled = true;
    });
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_workflow_handovers_v1", {
        ...state.filters, p_scope: scope, p_offset: offset, p_as_of: asOf, p_snapshot: snapshot
      });
      if (!current()) return;
      if (error) throw error;
      if (!validTransfers(data, scope, offset, asOf, snapshot)) throw Error("Transfer results could not be verified. Select Refresh.");
      renderTransfers(state, data);
    } catch (error) {
      if (!current()) return;
      state.asOf = state.snapshot = null;
      for (const button of state.transferButtons) {
        button.querySelector("strong").textContent = "—";
        button.setAttribute("aria-pressed", "false");
        button.disabled = true;
      }
      state.status.textContent = error.message || "Transfers could not load. Select Refresh.";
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
      ["exported", "Verified export"], ["reexported", "Re-exported"],
      ["export_recheck", "Returned for recheck"], ["stock_out", "Stock out"]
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

  function stockSection() {
    return `<section aria-labelledby="stock-movements-heading">
      <h3 id="stock-movements-heading">Stock Movements</h3>
      <div class="handover-cards">${stockCards.map(([title, rows]) => `
        <section class="handover-direction" aria-label="${title}">
          <h3>${title}</h3>
          <table class="handover-summary" aria-label="${title}" data-no-table-filters data-no-serial data-preserve-table-layout>
            <thead><tr><th scope="col">Movement</th><th scope="col">Phones</th></tr></thead>
            <tbody>${rows.map(([key, label]) => `
              <tr><th scope="row">${label}</th><td>
                <button type="button" class="handover-card" data-stock-button="${key}" aria-pressed="false" disabled>
                  <strong data-stock-value="${key}">—</strong>
                </button>
              </td></tr>`).join("")}</tbody>
          </table>
        </section>`).join("")}</div>
    </section>`;
  }

  function balanceCard() {
    return `<section class="handover-direction">
      <h3 id="department-balance-title">Department Balance</h3>
      <table class="handover-summary handover-balance" aria-labelledby="department-balance-title"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">Department</th>
          ${Object.values(balanceColumns).map(name => `<th scope="col">${name}</th>`).join("")}</tr></thead>
        <tbody>${Object.entries(balanceDepartments).map(([key, name]) => `
          <tr data-balance-row="${key}"><th scope="row">${name}</th>
            <td data-balance-value="opening">—</td>
            ${["in", "out", "closing"].map(metric => `<td>
              <button type="button" class="handover-card"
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
    if (data?.version !== "20261221-stock-movements-2" || Object.keys(summarySelection).some(key => data[key] !== selection[key]) ||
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
    balance.heading.textContent = stock ? stockLabels[stock] : balanceDepartments[department] + " · " +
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
    function putIdentifier(row, value) {
      const identifier = document.createElement("bdi");
      identifier.textContent = value || "Not recorded";
      if (value) identifier.setAttribute("data-gl-copy-identifier", "");
      put(row, "").append(identifier);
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

  async function loadBalance(state, selection = summarySelection, offset = 0, refresh = false, openDetails = false) {
    if (mounted !== state || !allowed()) return;
    const balance = state.balance, ticket = ++balance.ticket;
    const current = () => mounted === state && ticket === balance.ticket && allowed();
    const asOf = refresh ? null : balance.asOf, snapshot = refresh ? null : balance.snapshot;
    const {department, metric, reason, stock} = selection;
    balance.status.textContent = "Loading balances and stock movements…";
    balance.status.classList.remove("is-error");
    balance.previous.disabled = balance.next.disabled = true;
    balance.results.hidden = true;
    balance.body.replaceChildren();
    balance.breakdown.replaceChildren();
    if (refresh) clearBalanceCounts(balance);
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_stock_movements_v2", {
        ...state.filters, p_department: department, p_metric: metric, p_reason: reason,
        p_stock: stock, p_offset: offset, p_as_of: asOf, p_snapshot: snapshot
      });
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
          value.textContent = number.format(data.totals[row.dataset.balanceRow][value.dataset.balanceValue]);
      }
      for (const button of balance.buttons) {
        const key = button.dataset.department, field = button.dataset.metric, kind = button.dataset.stockButton;
        const label = kind ? stockLabels[kind] : balanceDepartments[key] + " · " + balanceColumns[field];
        const count = kind ? data.stock_totals[kind] : data.totals[key][field];
        if (kind) button.querySelector("strong").textContent = number.format(count);
        button.disabled = false;
        button.setAttribute("aria-label", label + " · " + number.format(count));
        button.setAttribute("aria-pressed", String(state.view === "balance" && (kind ? kind === stock : key === department && field === metric)));
      }
      renderBalanceDetails(state, data, selection);
      if (openDetails && !balance.results.hidden) balance.heading.focus();
    } catch (error) {
      if (!current()) return;
      balance.asOf = balance.snapshot = null;
      clearBalanceCounts(balance);
      balance.status.textContent = error.message || "Stock movements could not be loaded.";
      balance.status.classList.add("is-error");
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
            <button type="button" class="secondary-button" data-lab-breakdown aria-expanded="false">Laboratory technician breakdown</button>
          </div>
        </form>
        <div class="handover-cards">${Object.entries(cards).map(transferCard).join("")}${balanceCard()}</div>
        ${stockSection()}
        <p class="activity-log-status" data-transfer-status role="status" aria-live="polite"></p>
        <section data-handover-results hidden>
          <h3 data-handover-heading></h3>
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
          <h3 data-balance-heading tabindex="-1"></h3>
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
        <div data-lab-breakdown-host hidden></div>
      </section>`;
    const section = host.querySelector(".handover-report");
    const find = selector => section.querySelector(selector);
    const form = find("form");
    const state = mounted = {
      section, ticket: 0, filters: {}, transferButtons: [...section.querySelectorAll("[data-route]")],
      status: find("[data-transfer-status]"), results: find("[data-handover-results]"), body: find("[data-handover-results] tbody"),
      heading: find("[data-handover-heading]"), range: find("[data-handover-range]"),
      previous: find("[data-handover-prev]"), next: find("[data-handover-next]"),
      finalHeaders: [...section.querySelectorAll("[data-final-field]")], resultHeader: find("[data-qc-outcome]"),
      asOf: null, snapshot: null, route: null, offset: 0, view: null,
      balance: {
        ticket: 0, asOf: null, snapshot: null, selection: summarySelection, offset: 0,
        buttons: [...section.querySelectorAll("[data-department][data-metric], [data-stock-button]")],
        rows: [...section.querySelectorAll("[data-balance-row]")],
        values: [...section.querySelectorAll("[data-balance-value], [data-stock-value]")],
        headers: find("[data-balance-headers]"), breakdown: find("[data-balance-breakdown]"),
        status: find("[data-balance-status]"), results: find("[data-balance-results]"),
        body: find("[data-balance-results] tbody"), heading: find("[data-balance-heading]"),
        range: find("[data-balance-range]"), previous: find("[data-balance-prev]"), next: find("[data-balance-next]")
      }
    };
    const balance = state.balance;

    function refreshReports() {
      void load(state, state.view === "transfer" ? state.route : null, 0, true);
      void loadBalance(state, state.view === "balance" ? balance.selection : summarySelection, 0, true);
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
    find("[data-handover-refresh]").addEventListener("click", refreshReports);
    const breakdown = find("[data-lab-breakdown-host]");
    find("[data-lab-breakdown]").addEventListener("click", event => {
      breakdown.hidden = !breakdown.hidden;
      event.currentTarget.setAttribute("aria-expanded", String(!breakdown.hidden));
      if (breakdown.hidden) window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
      else window.GREENLOOP_LAB_QC_HANDOVER?.mount(breakdown, rowCount || document.createElement("span"));
    });
    state.previous.addEventListener("click", () => void load(state, state.route, state.offset - pageSize));
    state.next.addEventListener("click", () => void load(state, state.route, state.offset + pageSize));
    state.transferButtons.forEach(button => button.addEventListener("click", () => {
      state.view = "transfer";
      state.route = button.dataset.route;
      balance.results.hidden = true;
      balance.buttons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void load(state, state.route);
    }));
    balance.buttons.forEach(button => button.addEventListener("click", () => {
      state.view = "balance";
      balance.selection = {...summarySelection, department: button.dataset.department || null,
        metric: button.dataset.metric || null, stock: button.dataset.stockButton || null};
      state.results.hidden = true;
      state.body.replaceChildren();
      state.transferButtons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void loadBalance(state, balance.selection, 0, false, true);
    }));
    balance.previous.addEventListener("click", () => void loadBalance(state, balance.selection, balance.offset - pageSize));
    balance.next.addEventListener("click", () => void loadBalance(state, balance.selection, balance.offset + pageSize));
    balance.breakdown.addEventListener("click", event => {
      const button = event.target.closest("[data-balance-reason]");
      if (!button) return;
      balance.selection = {...balance.selection, reason: button.dataset.balanceReason || null};
      void loadBalance(state, balance.selection, 0, false, true);
    });
    today();
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_DEPARTMENT_HANDOVERS = { mount, unmount };
})();
