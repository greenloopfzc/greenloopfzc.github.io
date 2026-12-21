(() => {
  "use strict";

  const pageSize = 50;
  const directions = {
    to_qc: "Laboratory & B-DEPT → Last QC",
    from_qc: "Last QC → Laboratory & B-DEPT",
    issuance: "Issuance To Lab → Laboratory & B-DEPT"
  };
  const departments = { laboratory: "Laboratory", b_dept: "B-DEPT" };
  const balanceDepartments = { ...departments, last_qc: "Last QC" };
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

  function routeLabel(scope) {
    const [direction, department] = scope.split(":");
    if (!department) return directions[direction];
    const name = departments[department];
    if (direction === "to_qc") return name + " → Last QC";
    return (direction === "from_qc" ? "Last QC" : "Issuance To Lab") + " → " + name;
  }

  function label(code) {
    if (code === "FINAL-QC") return "Last QC";
    if (code === "FRAME") return "B-DEPT";
    return "Laboratory";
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

  function render(state, data) {
    state.snapshot = data.as_of;
    state.offset = data.offset;
    for (const button of state.transferButtons) {
      const { route } = button.dataset;
      const count = data.totals[route].sent;
      button.querySelector("strong").textContent = number.format(count);
      button.setAttribute("aria-label", routeLabel(route) + " · Transferred · " + number.format(count));
      button.setAttribute("aria-pressed", String(state.view === "transfer" && route === data.route));
    }

    state.results.hidden = !data.route || state.view !== "transfer";
    state.body.replaceChildren();
    if (!data.route) return;
    state.heading.textContent = routeLabel(data.route) + " · Transferred";
    data.rows.forEach((item, index) => {
      const row = state.body.insertRow();
      put(row, data.offset + index + 1);
      const identifier = document.createElement("bdi");
      identifier.textContent = item.imei || item.serial_number || "Not recorded";
      if (item.imei || item.serial_number) identifier.setAttribute("data-gl-copy-identifier", "");
      put(row, "", [item.model, item.storage_gb && item.storage_gb + " GB"].filter(Boolean).join(" · ")).prepend(identifier);
      put(row, item.route === "issuance" ? "Issuance To Lab" : label(item.from_code));
      put(row, label(item.to_code));
      put(row, item.sent_by || item.sent_by_id || "User not recorded", formatDate.format(new Date(item.sent_at)));
      const outcome = { pass: "Pass", fail: "Fail" }[item.qc_result];
      put(row, outcome || item.movement_reason || "—", outcome ? item.failure_reason : "");
    });
    state.range.textContent = data.total
      ? (data.offset + 1) + "–" + (data.offset + data.rows.length) + " of " + number.format(data.total)
      : "0 handovers";
    state.previous.disabled = data.offset === 0;
    state.next.disabled = data.offset + pageSize >= data.total;
  }

  function isValid(data, route, offset) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    const [direction, department] = route?.split(":") || [];
    return data?.version === "20261217-department-handovers-1" && Number.isFinite(Date.parse(data.as_of)) &&
      data.route === route && data.metric === (route ? "sent" : null) && data.offset === offset && count(data.total) &&
      Object.keys(directions).every(key => {
        const combined = data.totals?.[key]?.sent;
        const breakdown = Object.keys(departments).map(desk => data.totals?.[key + ":" + desk]?.sent);
        return count(combined) && breakdown.every(count) && combined === breakdown[0] + breakdown[1];
      }) &&
      data.total === (route ? data.totals[route].sent : 0) &&
      Array.isArray(data.rows) && data.rows.length === Math.max(0, Math.min(pageSize, data.total - offset)) &&
      data.rows.every(row => row.route === direction && Object.hasOwn(departments, row.department) &&
        (!department || row.department === department) &&
        Number.isFinite(Date.parse(row.sent_at)));
  }

  async function load(state, route = null, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const ticket = ++state.ticket;
    state.status.textContent = "Loading handovers…";
    state.status.classList.remove("is-error");
    state.previous.disabled = state.next.disabled = true;
    try {
      const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc("get_department_handovers_v1", {
        ...state.filters, p_route: route, p_metric: route ? "sent" : null, p_offset: offset,
        p_as_of: refresh ? null : state.snapshot
      });
      if (mounted !== state || ticket !== state.ticket || !allowed()) return;
      if (error) throw error;
      if (!isValid(data, route, offset)) throw Error("Handover results could not be verified.");
      state.route = route;
      render(state, data);
      state.status.textContent = route && !data.total ? "No handovers match this selection." : "";
    } catch (error) {
      if (mounted !== state || ticket !== state.ticket || !allowed()) return;
      state.results.hidden = true;
      state.body.replaceChildren();
      state.transferButtons.forEach(button => {
        button.querySelector("strong").textContent = "—";
        button.disabled = true;
      });
      state.status.textContent = error.message || "Handover report could not load. Select Refresh.";
      state.status.classList.add("is-error");
    } finally {
      if (mounted === state && ticket === state.ticket && !state.status.classList.contains("is-error")) {
        state.transferButtons.forEach(button => { button.disabled = false; });
      }
    }
  }

  function readyCard() {
    return `<section class="handover-direction" data-ready-card>
      <h3 id="ready-handover-title">Last QC → Ready Stock</h3>
      <table class="handover-summary" aria-labelledby="ready-handover-title"
        data-no-table-filters data-no-serial data-preserve-table-layout>
        <thead><tr><th scope="col">Destination</th><th scope="col">Transferred</th></tr></thead>
        <tbody><tr><th scope="row">Ready Stock</th><td>
          <button type="button" class="handover-card" data-ready-count aria-pressed="false" disabled><strong>—</strong></button>
        </td></tr></tbody>
      </table>
      <p class="activity-log-status" data-ready-status role="status" aria-live="polite"></p>
    </section>`;
  }

  function validReady(data, details, offset, snapshot, asOf, total) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    return data?.version === "20261221-final-qc-ready-handover-1" && data.details === details &&
      data.offset === offset && count(data.total) && /^[0-9a-f]{32}$/.test(data.snapshot || "") &&
      Number.isFinite(Date.parse(data.as_of)) && (!asOf || data.as_of === asOf) &&
      (!snapshot || data.snapshot === snapshot && data.total === total) &&
      Array.isArray(data.rows) && data.rows.length === (details ? Math.max(0, Math.min(pageSize, data.total - offset)) : 0) &&
      new Set(data.rows.map(row => row.id)).size === data.rows.length &&
      data.rows.every(row => row.id && Number.isFinite(Date.parse(row.sent_at)) &&
        typeof row.final_battery_health_unavailable === "boolean" &&
        (row.final_battery_health === null || Number.isInteger(row.final_battery_health) && row.final_battery_health >= 0 && row.final_battery_health <= 100) &&
        !(row.final_battery_health_unavailable && row.final_battery_health !== null));
  }

  async function loadReady(state, details = false, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const ready = state.ready, ticket = ++ready.ticket;
    const current = () => mounted === state && ticket === ready.ticket && allowed();
    const snapshot = refresh ? null : ready.snapshot, asOf = refresh ? null : ready.asOf;
    ready.button.disabled = ready.previous.disabled = ready.next.disabled = true;
    ready.status.textContent = "Loading Ready Stock transfers…";
    ready.status.classList.remove("is-error");
    ready.results.hidden = true;
    ready.body.replaceChildren();
    try {
      const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_final_qc_ready_handovers_v1", {
        ...state.filters, p_details: details, p_offset: offset, p_as_of: asOf, p_snapshot: snapshot
      });
      if (!current()) return;
      if (error) throw error;
      if (!validReady(data, details, offset, snapshot, asOf, ready.total)) throw Error("Ready Stock transfers could not be verified. Select Refresh.");
      ready.snapshot = data.snapshot; ready.asOf = data.as_of; ready.total = data.total; ready.offset = offset;
      ready.button.querySelector("strong").textContent = number.format(data.total);
      ready.button.setAttribute("aria-label", "Last QC → Ready Stock · Transferred · " + number.format(data.total));
      ready.button.setAttribute("aria-pressed", String(state.view === "ready"));
      ready.button.disabled = false;
      ready.status.textContent = data.total ? "" : "No transfers match this selection.";
      if (!details || state.view !== "ready") return;
      ready.results.hidden = false;
      data.rows.forEach((item, index) => {
        const row = ready.body.insertRow();
        put(row, offset + index + 1);
        const identifier = document.createElement("bdi");
        identifier.textContent = item.imei || item.serial_number || "Not recorded";
        if (item.imei || item.serial_number) identifier.setAttribute("data-gl-copy-identifier", "");
        put(row, "").append(identifier);
        put(row, item.model || "Not recorded", item.storage_gb != null ? item.storage_gb + " GB" : "");
        put(row, item.final_grade || "Not recorded");
        put(row, item.final_battery_health_unavailable ? "Not available" : item.final_battery_health === null ? "Not recorded" : item.final_battery_health + "%");
        put(row, item.sent_by || item.sent_by_id || "User not recorded");
        put(row, formatDate.format(new Date(item.sent_at)));
      });
      ready.range.textContent = data.rows.length ? (offset + 1) + "–" + (offset + data.rows.length) + " of " + number.format(data.total) : "0 transfers";
      ready.previous.disabled = offset === 0;
      ready.next.disabled = offset + pageSize >= data.total;
    } catch (error) {
      if (!current()) return;
      ready.snapshot = ready.asOf = null;
      ready.button.querySelector("strong").textContent = "—";
      ready.button.setAttribute("aria-pressed", "false");
      ready.status.textContent = error.message || "Ready Stock transfers could not load. Select Refresh.";
      ready.status.classList.add("is-error");
    }
  }

  function summaryRow(route, name) {
    return `<tr><th scope="row">${name}</th><td>
      <button type="button" class="handover-card" data-route="${route}" aria-pressed="false" disabled><strong>—</strong></button>
    </td></tr>`;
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
            <td data-balance-value="in">—</td>
            <td data-balance-value="out">—</td>
            <td><button type="button" class="handover-card" data-balance-department="${key}" aria-pressed="false" disabled>
              <strong data-balance-value="closing">—</strong>
            </button></td>
          </tr>`).join("")}</tbody>
      </table>
      <p class="activity-log-status" data-balance-status role="status"></p>
    </section>`;
  }

  function validBalance(data, department, offset, asOf) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    return data?.version === "20261217-department-balance-1" && data.department === department &&
      data.offset === offset && Number.isFinite(Date.parse(data.as_of)) && (!asOf || data.as_of === asOf) &&
      Number.isFinite(Date.parse(data.closing_at)) && data.ambiguous === 0 && count(data.total) &&
      Object.keys(balanceDepartments).every(key => {
        const row = data.totals?.[key];
        return row && Object.keys(balanceColumns).every(field => count(row[field])) &&
          row.opening + row.in - row.out === row.closing;
      }) && data.total === (department ? data.totals[department].closing : 0) &&
      Array.isArray(data.rows) && data.rows.length === Math.max(0, Math.min(pageSize, data.total - offset)) &&
      data.rows.every(row => row.id && Number.isFinite(Date.parse(row.entered_at))) &&
      new Set(data.rows.map(row => row.id)).size === data.rows.length;
  }

  async function loadBalance(state, department = null, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const balance = state.balance;
    const ticket = ++balance.ticket;
    const current = () => mounted === state && ticket === balance.ticket && allowed();
    const asOf = refresh ? null : balance.snapshot;
    balance.status.textContent = "Loading department balances…";
    balance.status.classList.remove("is-error");
    balance.previous.disabled = balance.next.disabled = true;
    if (refresh) balance.buttons.forEach(button => { button.disabled = true; });
    try {
      const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc("get_department_balance_v1", {
        ...state.filters, p_department: department, p_offset: offset, p_as_of: asOf
      });
      if (!current()) return;
      if (error) throw error;
      if (!validBalance(data, department, offset, asOf)) throw Error("Department balances could not be verified. Select Refresh.");
      balance.snapshot = data.as_of;
      balance.department = department;
      balance.offset = offset;
      balance.status.textContent = "Closing at " + formatDate.format(new Date(data.closing_at)) + " UAE";
      for (const row of balance.rows) {
        const key = row.dataset.balanceRow;
        for (const value of row.querySelectorAll("[data-balance-value]")) {
          value.textContent = number.format(data.totals[key][value.dataset.balanceValue]);
        }
        const button = row.querySelector("[data-balance-department]");
        button.disabled = false;
        button.setAttribute("aria-pressed", String(state.view === "balance" && key === department));
        button.setAttribute("aria-label", balanceDepartments[key] + " · Closing · " + number.format(data.totals[key].closing));
      }
      balance.body.replaceChildren();
      balance.results.hidden = state.view !== "balance" || !department;
      if (balance.results.hidden) return;
      balance.heading.textContent = balanceDepartments[department] + " · Closing Balance";
      data.rows.forEach((item, index) => {
        const row = balance.body.insertRow();
        put(row, offset + index + 1);
        const identifier = document.createElement("bdi");
        identifier.textContent = item.imei || item.serial_number || "Not recorded";
        if (item.imei || item.serial_number) identifier.setAttribute("data-gl-copy-identifier", "");
        put(row, "").append(identifier);
        put(row, item.model || "—");
        put(row, item.storage_gb != null ? item.storage_gb + " GB" : "—");
        put(row, item.color || "—");
        put(row, formatDate.format(new Date(item.entered_at)));
      });
      balance.range.textContent = data.rows.length
        ? (offset + 1) + "–" + (offset + data.rows.length) + " of " + number.format(data.total)
        : "0 phones";
      balance.previous.disabled = offset === 0;
      balance.next.disabled = offset + pageSize >= data.total;
    } catch (error) {
      if (!current()) return;
      balance.results.hidden = true;
      balance.body.replaceChildren();
      balance.rows.forEach(row => row.querySelectorAll("[data-balance-value]").forEach(value => { value.textContent = "—"; }));
      balance.buttons.forEach(button => { button.disabled = true; });
      balance.status.textContent = error.message || "Department balances could not be loaded.";
      balance.status.classList.add("is-error");
    }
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
        <div class="handover-cards">${Object.entries(directions).map(([key, title]) => `
          <section class="handover-direction">
            <h3 id="handover-route-${key}">${title}</h3>
            <table class="handover-summary" aria-labelledby="handover-route-${key}"
              data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr><th scope="col">Department</th><th scope="col">Transferred</th></tr></thead>
              <tbody>${Object.entries(departments).map(([department, name]) => summaryRow(key + ":" + department, name)).join("")}</tbody>
              <tfoot>${summaryRow(key, "Total")}</tfoot>
            </table>
          </section>`).join("")}${readyCard()}${balanceCard()}</div>
        <p class="activity-log-status" role="status" aria-live="polite"></p>
        <section data-handover-results hidden>
          <h3 data-handover-heading></h3>
          <div class="handover-table" role="region" aria-label="Handover phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout><thead><tr><th>S.No</th><th>IMEI / Serial</th><th>From</th><th>To</th>
              <th>Transferred by · UAE</th><th>Reason</th></tr></thead><tbody></tbody></table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-handover-prev disabled>Previous</button>
            <span data-handover-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-handover-next disabled>Next</button>
          </div>
        </section>
        <section data-ready-results hidden>
          <h3>Last QC → Ready Stock · Transferred</h3>
          <div class="handover-table" role="region" aria-label="Ready Stock transfer phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr><th>S.No</th><th>IMEI / Serial</th><th>Model / GB</th><th>Final Grade</th><th>Final BH</th><th>Transferred by</th><th>Transferred at · UAE</th></tr></thead>
              <tbody></tbody>
            </table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-ready-prev disabled>Previous</button>
            <span data-ready-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-ready-next disabled>Next</button>
          </div>
        </section>
        <section data-balance-results hidden>
          <h3 data-balance-heading></h3>
          <div class="handover-table" role="region" aria-label="Closing balance phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout>
              <thead><tr><th>S.No</th><th>IMEI / Serial</th><th>Model</th><th>GB</th><th>Color</th><th>In department since · UAE</th></tr></thead>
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
      status: find("[role=status]"), results: find("[data-handover-results]"), body: find("[data-handover-results] tbody"),
      heading: find("[data-handover-heading]"), range: find("[data-handover-range]"),
      previous: find("[data-handover-prev]"), next: find("[data-handover-next]"),
      snapshot: null, route: null, offset: 0, view: null,
      ready: {
        ticket: 0, snapshot: null, asOf: null, total: null, offset: 0,
        button: find("[data-ready-count]"), status: find("[data-ready-status]"), results: find("[data-ready-results]"),
        body: find("[data-ready-results] tbody"), range: find("[data-ready-range]"),
        previous: find("[data-ready-prev]"), next: find("[data-ready-next]")
      },
      balance: {
        ticket: 0, snapshot: null, department: null, offset: 0,
        buttons: [...section.querySelectorAll("[data-balance-department]")],
        rows: [...section.querySelectorAll("[data-balance-row]")],
        status: find("[data-balance-status]"), results: find("[data-balance-results]"),
        body: find("[data-balance-results] tbody"), heading: find("[data-balance-heading]"),
        range: find("[data-balance-range]"), previous: find("[data-balance-prev]"), next: find("[data-balance-next]")
      }
    };
    const balance = state.balance, ready = state.ready;

    function refreshReports() {
      void loadReady(state, state.view === "ready", 0, true);
      void load(state, state.view === "transfer" ? state.route : null, 0, true);
      void loadBalance(state, state.view === "balance" ? balance.department : null, 0, true);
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
      ready.results.hidden = true;
      ready.button.setAttribute("aria-pressed", "false");
      state.view = "transfer";
      state.route = button.dataset.route;
      balance.results.hidden = true;
      balance.buttons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void load(state, state.route);
    }));
    balance.buttons.forEach(button => button.addEventListener("click", () => {
      ready.results.hidden = true;
      ready.button.setAttribute("aria-pressed", "false");
      state.view = "balance";
      balance.department = button.dataset.balanceDepartment;
      state.results.hidden = true;
      state.transferButtons.forEach(count => count.setAttribute("aria-pressed", "false"));
      void loadBalance(state, balance.department);
    }));
    balance.previous.addEventListener("click", () => void loadBalance(state, balance.department, balance.offset - pageSize));
    balance.next.addEventListener("click", () => void loadBalance(state, balance.department, balance.offset + pageSize));
    ready.button.addEventListener("click", () => {
      state.view = "ready";
      state.results.hidden = balance.results.hidden = true;
      [...state.transferButtons, ...balance.buttons].forEach(button => button.setAttribute("aria-pressed", "false"));
      void loadReady(state, true);
    });
    ready.previous.addEventListener("click", () => void loadReady(state, true, ready.offset - pageSize));
    ready.next.addEventListener("click", () => void loadReady(state, true, ready.offset + pageSize));
    today();
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_DEPARTMENT_HANDOVERS = { mount, unmount };
})();
