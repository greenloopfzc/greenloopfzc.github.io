(() => {
  "use strict";

  const pageSize = 50;
  const directions = {
    to_qc: "Laboratory & B-DEPT → Last QC",
    from_qc: "Last QC → Laboratory & B-DEPT",
    issuance: "Issuance To Lab → Laboratory & B-DEPT"
  };
  const departments = { laboratory: "Laboratory", b_dept: "B-DEPT" };
  const metrics = { sent: "Sent", received: "Received", awaiting: "Awaiting Receive" };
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

  function duration(total) {
    if (total < 60) return "<1 min";
    const days = Math.floor(total / 86400);
    const hours = Math.floor(total / 3600) % 24;
    const minutes = Math.floor(total / 60) % 60;
    return [days && days + "d", hours && hours + "h", minutes + "m"].filter(Boolean).join(" ");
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
    for (const button of state.metricButtons) {
      const count = data.totals[button.dataset.route][button.dataset.metric];
      const { route, metric } = button.dataset;
      button.querySelector("strong").textContent = number.format(count);
      button.setAttribute("aria-label", routeLabel(route) + " · " + metrics[metric] + " · " + number.format(count));
      button.setAttribute("aria-pressed", String(route === data.route && metric === data.metric));
    }

    state.results.hidden = !data.route;
    state.body.replaceChildren();
    if (!data.route) return;
    state.heading.textContent = routeLabel(data.route) + " · " + metrics[data.metric];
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
      const receipt = item.received_at
        ? put(row, item.received_by || item.received_by_id || "User not recorded", formatDate.format(new Date(item.received_at)))
        : put(row, item.left_at ? "Left stage · receipt not recorded" : "Awaiting receive");
      receipt.classList.toggle("handover-missing", !item.received_at);
      put(row, duration(item.elapsed_seconds));
      const outcome = { pass: "Pass", fail: "Fail" }[item.qc_result];
      put(row, outcome || item.movement_reason || "—", outcome ? item.failure_reason : "");
    });
    state.range.textContent = data.total
      ? (data.offset + 1) + "–" + (data.offset + data.rows.length) + " of " + number.format(data.total)
      : "0 handovers";
    state.previous.disabled = data.offset === 0;
    state.next.disabled = data.offset + pageSize >= data.total;
  }

  function isValid(data, route, metric, offset) {
    const count = n => Number.isSafeInteger(n) && n >= 0;
    const [direction, department] = route?.split(":") || [];
    const validGroup = group => group && Object.keys(metrics).every(name => count(group[name])) &&
      group.sent === group.received + group.awaiting;
    return data?.version === "20261217-department-handovers-1" && Number.isFinite(Date.parse(data.as_of)) &&
      data.route === route && data.metric === metric && data.offset === offset && count(data.total) &&
      Object.keys(directions).every(key => {
        const combined = data.totals?.[key];
        const breakdown = Object.keys(departments).map(desk => data.totals?.[key + ":" + desk]);
        return validGroup(combined) && breakdown.every(validGroup) && Object.keys(metrics).every(name =>
          combined[name] === breakdown.reduce((sum, group) => sum + group[name], 0));
      }) &&
      data.total === (route ? data.totals[route][metric] : 0) &&
      Array.isArray(data.rows) && data.rows.length === Math.max(0, Math.min(pageSize, data.total - offset)) &&
      data.rows.every(row => row.route === direction && Object.hasOwn(departments, row.department) &&
        (!department || row.department === department) &&
        count(row.elapsed_seconds) && Number.isFinite(Date.parse(row.sent_at)) &&
        (!row.received_at || Number.isFinite(Date.parse(row.received_at))));
  }

  async function load(state, route = null, metric = null, offset = 0, refresh = false) {
    if (mounted !== state || !allowed()) return;
    const ticket = ++state.ticket;
    state.status.textContent = "Loading handovers…";
    state.status.classList.remove("is-error");
    state.previous.disabled = state.next.disabled = true;
    try {
      const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc("get_department_handovers_v1", {
        ...state.filters, p_route: route, p_metric: metric, p_offset: offset,
        p_as_of: refresh ? null : state.snapshot
      });
      if (mounted !== state || ticket !== state.ticket || !allowed()) return;
      if (error) throw error;
      if (!isValid(data, route, metric, offset)) throw Error("Handover results could not be verified.");
      state.route = route;
      state.metric = metric;
      render(state, data);
      state.status.textContent = route && !data.total ? "No handovers match this selection." : "";
    } catch (error) {
      if (mounted !== state || ticket !== state.ticket || !allowed()) return;
      state.results.hidden = true;
      state.body.replaceChildren();
      state.metricButtons.forEach(button => {
        button.querySelector("strong").textContent = "—";
        button.disabled = true;
      });
      state.status.textContent = error.message || "Handover report could not load. Select Refresh.";
      state.status.classList.add("is-error");
    } finally {
      if (mounted === state && ticket === state.ticket && !state.status.classList.contains("is-error")) {
        state.metricButtons.forEach(button => { button.disabled = false; });
      }
    }
  }

  function summaryRow(route, name) {
    const cells = Object.keys(metrics).map(metric =>
      '<td><button type="button" class="handover-card" data-route="' + route + '" data-metric="' + metric +
      '" aria-pressed="false" disabled><strong>—</strong></button></td>');
    return '<tr><th scope="row">' + name + '</th>' + cells.join("") + '</tr>';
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
              <thead><tr><th scope="col">Department</th>${Object.values(metrics).map(name => `<th scope="col">${name}</th>`).join("")}</tr></thead>
              <tbody>${Object.entries(departments).map(([department, name]) => summaryRow(key + ":" + department, name)).join("")}</tbody>
              <tfoot>${summaryRow(key, "Total")}</tfoot>
            </table>
          </section>`).join("")}</div>
        <p class="handover-note">Dates filter when phones were sent. Awaiting Receive includes visits with no receipt recorded.</p>
        <p class="activity-log-status" role="status" aria-live="polite"></p>
        <section data-handover-results hidden>
          <h3 data-handover-heading></h3>
          <div class="handover-table" role="region" aria-label="Handover phone list" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout><thead><tr><th>S.No</th><th>IMEI / Serial</th><th>From</th><th>To</th><th>Sent by · UAE</th>
              <th>Received by · UAE</th><th>Waiting time</th><th>Reason</th></tr></thead><tbody></tbody></table>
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
      section, ticket: 0, filters: {}, metricButtons: [...section.querySelectorAll("[data-route]")],
      status: find("[role=status]"), results: find("[data-handover-results]"), body: find("[data-handover-results] tbody"),
      heading: find("[data-handover-heading]"), range: find("[data-handover-range]"),
      previous: find("[data-handover-prev]"), next: find("[data-handover-next]"),
      snapshot: null, route: null, metric: null, offset: 0
    };

    function today() {
      const fields = Object.fromEntries(formatField.formatToParts(new Date()).map(part => [part.type, part.value]));
      const day = [fields.year, fields.month, fields.day].join("-");
      form.elements.p_from.value = day + "T00:00";
      form.elements.p_to.value = day + "T23:59";
      state.filters = {};
      void load(state, null, null, 0, true);
    }

    for (const control of section.querySelectorAll("[data-date-filter]")) control.hidden = !canFilter();
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!canFilter()) return;
      state.filters = { p_from: form.elements.p_from.value, p_to: form.elements.p_to.value };
      void load(state, state.route, state.metric, 0, true);
    });
    find("[data-handover-today]").addEventListener("click", today);
    find("[data-handover-refresh]").addEventListener("click", () => void load(state, state.route, state.metric, 0, true));
    const breakdown = find("[data-lab-breakdown-host]");
    find("[data-lab-breakdown]").addEventListener("click", event => {
      breakdown.hidden = !breakdown.hidden;
      event.currentTarget.setAttribute("aria-expanded", String(!breakdown.hidden));
      if (breakdown.hidden) window.GREENLOOP_LAB_QC_HANDOVER?.unmount();
      else window.GREENLOOP_LAB_QC_HANDOVER?.mount(breakdown, rowCount || document.createElement("span"));
    });
    state.previous.addEventListener("click", () => void load(state, state.route, state.metric, state.offset - pageSize));
    state.next.addEventListener("click", () => void load(state, state.route, state.metric, state.offset + pageSize));
    state.metricButtons.forEach(button => button.addEventListener("click", () => void load(state, button.dataset.route, button.dataset.metric)));
    today();
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed", "pagehide"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_DEPARTMENT_HANDOVERS = { mount, unmount };
})();
