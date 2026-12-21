(() => {
  "use strict";

  const size = 50;
  const dubaiDay = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dubai", year: "numeric", month: "2-digit", day: "2-digit"
  });
  const dubaiTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
  });
  const number = new Intl.NumberFormat("en-GB");
  const allowed = () => window.GREENLOOP_CAN?.("view", "reports") &&
    window.GREENLOOP_CAN?.("report_lab_qc_handover", "reports");
  const canFilter = () => window.GREENLOOP_CAN?.("report_lab_qc_handover_search", "reports");
  let mounted;

  function unmount() {
    mounted?.request?.abort();
    mounted?.section.remove();
    mounted = null;
  }

  function message(state, text, error = false) {
    state.status.textContent = text;
    state.status.classList.toggle("is-error", error);
  }

  function describeTime(at, actor) {
    return at ? dubaiTime.format(new Date(at)) + " · " + (actor || "User not recorded") : "—";
  }

  function put(row, value) {
    const cell = row.insertCell();
    cell.textContent = value;
    return cell;
  }

  function buttonFor(state, technician) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary-button handover-count";
    button.textContent = number.format(technician.completed);
    button.disabled = technician.completed === 0;
    button.setAttribute("aria-label", technician.technician + " · Transferred · " + button.textContent);
    button.addEventListener("click", () => void load(state, "phones", 0, technician));
    return button;
  }

  function render(state, data, technician) {
    state.card.querySelector("strong").textContent = number.format(data.totals.completed);
    state.card.disabled = data.totals.completed === 0;
    const summary = data.mode === "technicians";
    const headings = summary ? ["S.No", "Technician", "Transferred"]
      : ["S.No", "IMEI / Model", "Technician", "Transferred by · UAE"];
    state.header.replaceChildren(...headings.map(label => {
      const th = document.createElement("th");
      th.scope = "col";
      th.textContent = label;
      return th;
    }));
    const body = state.body;
    body.replaceChildren();
    for (const [index, item] of data.rows.entries()) {
      const row = body.insertRow();
      put(row, number.format(data.offset + index + 1));
      if (summary) {
        put(row, item.technician);
        put(row, "").append(buttonFor(state, item));
      } else {
        const phone = put(row, "");
        const imei = document.createElement("span");
        imei.textContent = item.imei || "IMEI not recorded";
        if (/^\d{15}$/.test(item.imei || "")) imei.dataset.glCopyIdentifier = "";
        const model = document.createElement("small");
        model.textContent = [item.model, item.storage_gb != null ? item.storage_gb + " GB" : null].filter(Boolean).join(" · ");
        phone.append(imei, model);
        put(row, item.technician);
        put(row, describeTime(item.completed_at, item.completed_by));
      }
    }
    state.mode = data.mode;
    state.offset = data.offset;
    state.technician = technician;
    state.back.hidden = summary;
    const label = summary ? "Technician breakdown" : "Transferred";
    state.heading.textContent = technician ? technician.technician + " · " + label : label;
    state.results.hidden = false;
    state.previous.disabled = data.offset === 0;
    state.next.disabled = data.offset + data.rows.length >= data.total;
    state.count.textContent = data.rows.length
      ? number.format(data.offset + 1) + "–" + number.format(data.offset + data.rows.length) + " of " + number.format(data.total)
      : "0 records";
    message(state, data.rows.length ? "" : "No handovers match this selection.");
  }

  function valid(data, mode, offset, asOf) {
    const count = value => Number.isSafeInteger(value) && value >= 0;
    return data?.version === "20261125-lab-qc-handover-1" && data.mode === mode && data.offset === offset &&
      Number.isFinite(Date.parse(data.as_of)) && (!asOf || asOf === data.as_of) &&
      count(data.totals?.completed) && count(data.total) && Array.isArray(data.rows) &&
      data.rows.length === Math.min(size, Math.max(0, data.total - offset)) &&
      data.rows.every(row => row && typeof row.technician === "string" && (mode === "technicians"
        ? typeof row.technician_key === "string" && count(row.completed)
        : Number.isFinite(Date.parse(row.completed_at))));
  }

  async function load(state, mode = "technicians", offset = 0, technician = null) {
    if (state !== mounted || !allowed()) return;
    state.request?.abort();
    const controller = state.request = new AbortController();
    const ticket = ++state.ticket;
    const asOf = state.asOf;
    const current = () => state === mounted && ticket === state.ticket && allowed();
    state.results.hidden = true;
    state.body.replaceChildren();
    state.card.disabled = true;
    state.card.querySelector("strong").textContent = "—";
    state.section.setAttribute("aria-busy", "true");
    message(state, "Loading handovers…");
    try {
      const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc("get_lab_qc_handover_v1", {
        ...state.filters, p_mode: mode, p_technician: technician?.technician_key || null,
        p_offset: offset, p_as_of: asOf
      }, {signal: controller.signal});
      if (!current()) return;
      if (error || !valid(data, mode, offset, asOf)) throw new Error("Handover report could not be loaded. Try Refresh.");
      state.asOf = data.as_of;
      if (offset && !data.rows.length) return load(state, mode, 0, technician);
      render(state, data, technician);
    } catch (error) {
      if (current()) message(state, error.message, true);
    } finally {
      if (current()) state.section.removeAttribute("aria-busy");
    }
  }

  function reset(state) {
    state.asOf = null;
    void load(state);
  }

  function mount(host, rowCount, range = null) {
    if (!allowed() || mounted?.section.parentNode === host) return;
    unmount();
    rowCount.textContent = "UAE time";
    host.innerHTML = `
      <section class="handover-report" aria-label="Lab to Last QC Handover" data-capability="report_lab_qc_handover" data-capability-page="reports">
        <form class="activity-log-filters">
          <label>From (UAE)<input name="p_from" type="datetime-local" data-capability="report_lab_qc_handover_search" data-capability-page="reports" required></label>
          <label>To (UAE)<input name="p_to" type="datetime-local" data-capability="report_lab_qc_handover_search" data-capability-page="reports" required></label>
          <div class="activity-log-actions">
            <button type="submit" class="primary-button" data-capability="report_lab_qc_handover_search" data-capability-page="reports">View report</button>
            <button type="button" class="secondary-button" data-handover-today>Today</button>
            <button type="button" class="secondary-button" data-handover-refresh>Refresh</button>
          </div>
        </form>
        <div class="handover-cards">
          <button type="button" class="handover-card" data-handover-card disabled>
            <span>Transferred</span><strong>—</strong>
          </button>
        </div>
        <p class="activity-log-status" role="status"></p>
        <div data-handover-results hidden>
          <div class="handover-result-heading"><h3></h3><button type="button" class="secondary-button" data-handover-back>Back to technicians</button></div>
          <div class="handover-table" role="region" aria-label="Handover results" tabindex="0">
            <table data-no-table-filters data-no-serial data-preserve-table-layout><thead><tr></tr></thead><tbody></tbody></table>
          </div>
          <div class="activity-log-pages">
            <button type="button" class="secondary-button" data-handover-prev disabled>Previous</button>
            <span data-handover-range aria-live="polite"></span>
            <button type="button" class="secondary-button" data-handover-next disabled>Next</button>
          </div>
        </div>
      </section>`;
    const section = host.querySelector(".handover-report");
    const find = selector => section.querySelector(selector);
    const form = find("form");
    const state = mounted = {
      section, status: find("[role=status]"), card: find("[data-handover-card]"),
      results: find("[data-handover-results]"), header: find("thead tr"), body: find("tbody"),
      back: find("[data-handover-back]"), heading: find("h3"), count: find("[data-handover-range]"),
      previous: find("[data-handover-prev]"), next: find("[data-handover-next]"), filters: {},
      offset: 0, ticket: 0, asOf: null
    };
    const submit = find('button[type="submit"]');
    form.elements.p_from.disabled = form.elements.p_to.disabled = submit.disabled = !canFilter();
    function today() {
      const day = dubaiDay.format(new Date());
      form.elements.p_from.value = day + "T00:00";
      form.elements.p_to.value = day + "T23:59";
      state.filters = {};
      reset(state);
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!canFilter()) return;
      const { value: from } = form.elements.p_from;
      const { value: to } = form.elements.p_to;
      if (!from || !to || from > to) return message(state, "From must be on or before To (UAE).", true);
      state.filters = { p_from: from, p_to: to };
      reset(state);
    });
    find("[data-handover-today]").addEventListener("click", today);
    find("[data-handover-refresh]").addEventListener("click", () => reset(state));
    state.back.addEventListener("click", () => void load(state));
    state.card.addEventListener("click", () => void load(state, "phones"));
    state.previous.addEventListener("click", () => void load(state, state.mode, state.offset - size, state.technician));
    state.next.addEventListener("click", () => void load(state, state.mode, state.offset + size, state.technician));
    if (canFilter() && range?.p_from && range?.p_to) {
      form.elements.p_from.value = range.p_from;
      form.elements.p_to.value = range.p_to;
      state.filters = { p_from: range.p_from, p_to: range.p_to };
      reset(state);
    } else today();
  }

  for (const event of ["pagehide", "greenloop:office-locked", "greenloop:signed-out", "greenloop:permissions-changed"]) {
    window.addEventListener(event, unmount);
  }
  window.GREENLOOP_LAB_QC_HANDOVER = { mount, unmount };
})();
