(() => {
  "use strict";

  const card = document.querySelector("[data-stage-pending-age]");
  if (!card) return;
  const stage = card.dataset.stagePendingAge;
  if (stage === "frame_department" && location.hash.toLowerCase() !== "#frame") return;

  const names = {
    initial_qc: "Initial QC",
    qc_issuance: "Lab & Glass Issuance",
    final_qc: "Final QC",
    frame_department: "B-DEPT"
  };
  const title = names[stage] + " · Pending Phones";
  const headers = ["S.No", "IMEI / Serial", "Model", "GB", "Color", "BH", "Supplier Code",
    "Stock / Invoice", "Department", "Arrived in Stage · UAE", "Pending Time"];
  const pageSize = 50;
  const downloadCapability = "report_technician_work_download";
  const number = new Intl.NumberFormat("en");
  const date = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: true
  });
  const allowed = () => window.GREENLOOP_PAGE_ACCESS?.pageKey === stage
    && window.GREENLOOP_CAN?.("view", stage) === true;
  const allowedDownload = () => allowed()
    && window.GREENLOOP_CAN?.(downloadCapability, "reports") === true;

  card.className = "stage-age-card";
  card.innerHTML = '<span class="stage-age-icon" aria-hidden="true"><svg viewBox="0 0 24 24"'
    + ' fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">'
    + '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>'
    + '<span>Pending Phones</span><strong aria-live="polite">…</strong>';
  const count = card.querySelector("strong");

  const dialog = document.createElement("dialog");
  dialog.className = "stage-model-dialog stage-age-dialog";
  dialog.dataset.capability = "view";
  dialog.dataset.capabilityPage = stage;
  dialog.setAttribute("aria-labelledby", "stage-age-title");
  dialog.innerHTML = '<header class="stage-model-heading"><h2 id="stage-age-title"></h2>'
    + '<div class="stage-model-actions">'
    + '<button type="button" class="secondary-button" data-age-download="pdf" hidden>Download PDF</button>'
    + '<button type="button" class="secondary-button" data-age-download="excel" hidden>Download Excel</button>'
    + '<button type="button" class="secondary-button" data-search-read-only data-age-refresh>Refresh</button>'
    + '<button type="button" class="secondary-button" data-search-read-only data-age-close autofocus>Close</button></div></header>'
    + '<p class="stage-age-status" role="status"></p>'
    + '<div class="stage-model-scroll" role="region" aria-label="Pending phone details" tabindex="0" hidden>'
    + '<table data-no-table-filters data-preserve-table-layout data-no-serial><thead><tr>'
    + headers.map(header => '<th scope="col">' + header + '</th>').join("")
    + '</tr></thead><tbody></tbody></table></div>'
    + '<nav class="stage-model-pages" aria-label="Pending phones pages" hidden>'
    + '<button type="button" class="secondary-button" data-search-read-only data-age-previous>Previous</button>'
    + '<span aria-live="polite"></span><button type="button" class="secondary-button" data-search-read-only data-age-next>Next</button></nav>';
  document.body.append(dialog);
  dialog.querySelector("h2").textContent = title;

  const refresh = dialog.querySelector("[data-age-refresh]");
  const status = dialog.querySelector(".stage-age-status");
  const scroll = dialog.querySelector(".stage-model-scroll");
  const body = dialog.querySelector("tbody");
  const pager = dialog.querySelector("nav");
  const previous = pager.querySelector("[data-age-previous]");
  const next = pager.querySelector("[data-age-next]");
  const exportButtons = [...dialog.querySelectorAll("[data-age-download]")];
  let snapshot = null;
  let offset = 0;
  let version = 0;
  let dialogBusy = false;
  let exporting = false;
  let stopped = false;

  for (const button of exportButtons) {
    button.dataset.capability = downloadCapability;
    button.dataset.capabilityPage = "reports";
    button.addEventListener("click", () => void download(button.dataset.ageDownload));
  }

  function paintCard(total) {
    count.textContent = total == null ? "—" : number.format(total);
    card.setAttribute("aria-label", total == null
      ? title + " · Open list" : title + " · " + number.format(total) + " phones");
  }

  function controls() {
    refresh.disabled = dialogBusy || exporting;
    previous.disabled = dialogBusy || exporting || offset === 0;
    next.disabled = dialogBusy || exporting || !snapshot || offset + pageSize >= snapshot.counts.total;
    for (const button of exportButtons) {
      button.hidden = !allowedDownload();
      button.disabled = button.hidden || dialogBusy || exporting || !snapshot?.counts.total;
    }
  }

  function clearDetail(message = "") {
    body.replaceChildren();
    scroll.hidden = true;
    pager.hidden = true;
    status.textContent = message;
  }

  async function read(args, bucket, start) {
    const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_stage_pending_age_v1", {
      p_stage: stage, ...args
    });
    if (error) throw error;
    const total = data?.counts?.total;
    if (data?.stage !== stage || data.bucket !== bucket || data.offset !== start
      || !Number.isSafeInteger(total) || total < 0 || !Number.isFinite(Date.parse(data.as_of))
      || !/^[a-f0-9]{32}$/.test(data.snapshot) || !Array.isArray(data.rows)
      || data.rows.length !== (bucket === null ? 0 : Math.min(pageSize, Math.max(0, total - start)))) {
      throw Error("Pending phones could not be verified.");
    }
    return data;
  }

  async function readPage(start, expected) {
    const args = {p_bucket: "all", p_offset: start};
    if (expected) {
      args.p_as_of = expected.as_of;
      args.p_snapshot = expected.snapshot;
    }
    const data = await read(args, "all", start);
    if (expected && (data.snapshot !== expected.snapshot || data.as_of !== expected.as_of
      || data.counts.total !== expected.counts.total)) throw Error("Pending phones changed. Select Refresh.");
    return data;
  }

  async function loadCount() {
    if (stopped || !allowed() || dialog.open) return;
    const ticket = ++version;
    const current = () => !stopped && allowed() && ticket === version;
    try {
      const data = await read({}, null, 0);
      if (current()) paintCard(data.counts.total);
    } catch {
      if (current()) paintCard(null);
    }
  }

  function pendingTime(minutes) {
    if (minutes == null) return "Not recorded";
    if (minutes < 1) return "Less than 1 min";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    return [days ? days + "d" : "", hours ? hours + "h" : "", minutes % 60 ? minutes % 60 + "m" : ""]
      .filter(Boolean).join(" ");
  }

  function reportRow(phone, serial) {
    const storage = phone.storage_gb;
    const supplier = window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(
      phone.supplier_code, phone.received_quantity, phone.supplier_name, "Not recorded"
    );
    const batch = phone.batch_number && (window.GREENLOOP_BATCH_LABEL?.(phone.batch_number, {
      batch_number: phone.batch_number, receipt_quantity: phone.received_quantity
    }) ?? phone.batch_number);
    return [serial, phone.imei || phone.serial_number || "Not recorded", phone.model || "Not recorded",
      storage == null ? "—" : storage >= 1024 ? storage / 1024 + " TB" : storage + " GB",
      phone.color || "Not recorded",
      phone.battery_health_unavailable ? "N/A" : phone.battery_health == null ? "—" : phone.battery_health + "%",
      supplier, batch || "Not recorded", phone.invoice_number || "",
      names[stage], phone.entered_at ? date.format(Date.parse(phone.entered_at)) : "Not recorded",
      pendingTime(phone.pending_minutes)];
  }

  function render(data) {
    const total = data.counts.total;
    offset = data.offset;
    if (!data.rows.length) {
      clearDetail("No phones pending in this stage.");
      return;
    }
    data.rows.forEach((phone, index) => {
      const values = reportRow(phone, offset + index + 1);
      const row = body.insertRow();
      row.insertCell().textContent = values[0];
      const identifier = document.createElement("bdi");
      identifier.setAttribute("data-gl-copy-identifier", "");
      identifier.textContent = values[1];
      row.insertCell().append(identifier);
      for (const value of values.slice(2, 7)) row.insertCell().textContent = value;
      const stock = row.insertCell();
      const batch = document.createElement("span");
      if (phone.batch_number) batch.setAttribute("data-gl-copy-identifier", "");
      batch.textContent = values[7];
      stock.append(batch);
      if (values[8]) {
        const invoice = document.createElement("small");
        invoice.textContent = values[8];
        stock.append(invoice);
      }
      row.insertCell().textContent = values[9];
      row.insertCell().textContent = values[10];
      const age = row.insertCell();
      age.textContent = values[11];
      age.classList.toggle("stage-age-long", phone.pending_minutes >= 2880);
    });
    scroll.hidden = false;
    scroll.scrollTop = 0;
    pager.hidden = total <= pageSize;
    pager.querySelector("span").textContent = (offset + 1) + "–" + (offset + data.rows.length) + " of " + number.format(total);
    status.textContent = number.format(total) + " pending · Updated " + date.format(Date.parse(data.as_of)) + " UAE";
  }

  async function loadList(start = 0, expected = null) {
    if (stopped || !dialog.open || !allowed() || dialogBusy || exporting) return;
    const ticket = ++version;
    const current = () => dialog.open && !stopped && allowed() && ticket === version;
    dialogBusy = true;
    controls();
    clearDetail("Loading pending phones…");
    try {
      const data = await readPage(start, expected);
      if (!current()) return;
      snapshot = data;
      paintCard(data.counts.total);
      render(data);
    } catch (error) {
      if (!current()) return;
      snapshot = null;
      clearDetail(error.code === "40001" ? "Pending phones changed. Select Refresh to update the list."
        : "Pending phones could not be loaded. Select Refresh to retry.");
    } finally {
      if (current()) {
        dialogBusy = false;
        controls();
      }
    }
  }

  async function download(kind) {
    if (!snapshot?.counts.total || dialogBusy || exporting || stopped || !allowedDownload()) return;
    const ticket = version;
    const expected = snapshot;
    const current = () => dialog.open && !stopped && allowedDownload() && version === ticket;
    const output = window.GREENLOOP_REPORT_DOWNLOADS;
    const previousStatus = status.textContent;
    exporting = true;
    controls();
    status.textContent = "Preparing " + (kind === "pdf" ? "PDF" : "Excel") + "…";
    try {
      const data = await output.collect(async start => {
        const page = await readPage(start, expected);
        return {rows: page.rows, total: page.counts.total};
      }, current);
      const report = {
        title, subtitle: number.format(data.total) + " pending phones",
        summaryRows: ["Updated " + date.format(Date.parse(expected.as_of)) + " UAE"],
        headers, numericColumns: [0], wrapWords: true,
        rows: data.rows.map((phone, index) => {
          const row = reportRow(phone, index + 1);
          row.splice(7, 2, [row[7], row[8]].filter(Boolean).join(" / "));
          return row;
        })
      };
      await output.output(kind, report, current, "reports", downloadCapability);
      if (current()) status.textContent = previousStatus;
    } catch (error) {
      if (current()) status.textContent = error.code === "40001" ? "Pending phones changed. Select Refresh and download again."
        : "Download could not be completed. Select Refresh and try again.";
    } finally {
      if (current()) {
        exporting = false;
        controls();
      }
    }
  }

  card.addEventListener("click", () => {
    if (stopped || !allowed() || dialog.open) return;
    dialog.showModal();
    void loadList();
  });
  refresh.addEventListener("click", () => void loadList());
  previous.addEventListener("click", () => void loadList(offset - pageSize, snapshot));
  next.addEventListener("click", () => void loadList(offset + pageSize, snapshot));
  dialog.querySelector("[data-age-close]").addEventListener("click", () => dialog.close());
  const toolbarRefresh = {qc_issuance: "issuance-refresh", final_qc: "refresh-queue", frame_department: "refresh-frame"}[stage];
  if (toolbarRefresh) document.getElementById(toolbarRefresh)?.addEventListener("click", loadCount);

  function clearState() {
    ++version;
    snapshot = null;
    offset = 0;
    dialogBusy = false;
    exporting = false;
    clearDetail();
    controls();
  }

  dialog.addEventListener("close", () => { if (!dialog.open) clearState(); });
  function revoke() {
    clearState();
    paintCard(null);
    if (dialog.open) dialog.close();
    card.hidden = stopped || !allowed();
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out"]) {
    window.addEventListener(event, () => {
      stopped = true;
      revoke();
    });
  }
  window.addEventListener("greenloop:permissions-changed", revoke);
  window.addEventListener("pagehide", revoke);
  window.addEventListener("pageshow", event => { if (event.persisted) void loadCount(); });
  window.GREENLOOP_ACCESS_READY?.then(() => {
    if (stopped || !allowed()) return;
    card.hidden = false;
    void loadCount();
  });
})();
