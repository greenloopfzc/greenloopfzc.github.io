(() => {
  "use strict";

  const pageSize = 50;
  const directions = {
    to_qc: "Laboratory & B-DEPT → Last QC",
    from_qc: "Last QC → Laboratory & B-DEPT",
    issuance: "Issuance To Lab → Laboratory & B-DEPT"
  };
  const departments = { laboratory: "Laboratory", b_dept: "B-DEPT" };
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
      button.setAttribute("aria-pressed", String(route === data.route));
    }

    state.results.hidden = !data.route;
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

  function summaryRow(route, name) {
    return `<tr><th scope="row">${name}</th><td>
      <button type="button" class="handover-card" data-route="${route}" aria-pressed="false" disabled><strong>—</strong></button>
    </td></tr>`;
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
          </section>`).join("")}</div>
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
      snapshot: null, route: null, offset: 0
    };

    function today() {
      const fields = Object.fromEntries(formatField.formatToParts(new Date()).map(part => [part.type, part.value]));
      const day = [fields.year, fields.month, fields.day].join("-");
      form.elements.p_from.value = day + "T00:00";
      form.elements.p_to.value = day + "T23:59";
      state.filters = {};
      void load(state, null, 0, true);
    }

    for (const control of section.querySelectorAll("[data-date-filter]")) control.hidden = !canFilter();
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!canFilter()) return;
      state.filters = { p_from: form.elements.p_from.value, p_to: form.elements.p_to.value };
      void load(state, state.route, 0, true);
    });
    find("[data-handover-today]").addEventListener("click", today);
    find("[data-handover-refresh]").addEventListener("click", () => void load(state, state.route, 0, true));
    const breakdown = find("[data-lab-breakdown-host]");
    find("[data-lab-breakdown]").addEventListener("click", event => {
      breakdown.hidden = !breakdown.hidden;
      event.currentTarget.setAttribute("aria-expanded", String(!breakdown.hidden));
      if (breakdown.hidden) window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
      else window.GREENLOOP_LAB_QC_HANDOVER?.mount(breakdown, rowCount || document.createElement("span"));
    });
    state.previous.addEventListener("click", () => void load(state, state.route, state.offset - pageSize));
    state.next.addEventListener("click", () => void load(state, state.route, state.offset + pageSize));
    state.transferButtons.forEach(button => button.addEventListener("click", () => void load(state, button.dataset.route)));
    today();
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_DEPARTMENT_HANDOVERS = { mount, unmount };
})();
