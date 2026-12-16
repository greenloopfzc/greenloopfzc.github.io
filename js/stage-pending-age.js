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
  const buckets = [
    ["all", "Total Pending"],
    ["under_24", "Under 24 hours"],
    ["from_24", "24 to under 48 hours"],
    ["from_48", "48 hours or more"],
    ["unknown", "Arrival not recorded"]
  ];
  const pageSize = 50;
  const formatCount = new Intl.NumberFormat("en");
  const formatDate = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  });
  const allowed = () => window.GREENLOOP_PAGE_ACCESS?.pageKey === stage
    && window.GREENLOOP_CAN?.("view", stage) === true;

  card.className = "stage-age-card";
  card.dataset.capability = "view";
  card.dataset.capabilityPage = stage;
  card.setAttribute("aria-label", names[stage] + " pending phones");
  card.innerHTML = '<header><h3>Pending Phones</h3><button type="button" class="secondary-button" data-search-read-only data-age-refresh>Refresh</button></header>'
    + '<div class="stage-age-counts"></div><p role="status" hidden></p>';
  const cardStatus = card.querySelector('[role="status"]');
  const cardRefresh = card.querySelector("[data-age-refresh]");
  const counts = card.querySelector(".stage-age-counts");
  const buttons = new Map(buckets.map(([key, label]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-search-read-only", "");
    button.setAttribute("aria-haspopup", "dialog");
    button.innerHTML = "<span></span><strong>…</strong>";
    button.firstElementChild.textContent = label;
    button.addEventListener("click", () => open(key, label));
    counts.append(button);
    return [key, button];
  }));

  const dialog = document.createElement("dialog");
  dialog.id = "stage-age-dialog";
  dialog.dataset.capability = "view";
  dialog.dataset.capabilityPage = stage;
  dialog.className = "stage-model-dialog stage-age-dialog";
  dialog.setAttribute("aria-labelledby", "stage-age-title");
  dialog.innerHTML = '<header class="stage-model-heading"><h2 id="stage-age-title"></h2>'
    + '<div class="stage-model-actions"><button type="button" class="secondary-button" data-search-read-only data-age-refresh>Refresh</button>'
    + '<button type="button" class="secondary-button" data-search-read-only data-age-close autofocus>Close</button></div></header>'
    + '<p class="stage-age-status" role="status"></p>'
    + '<div class="stage-model-scroll" role="region" aria-label="Pending phone details" tabindex="0" hidden>'
    + '<table data-no-table-filters data-preserve-table-layout data-no-serial><thead><tr>'
    + '<th scope="col">S.No</th><th scope="col">IMEI / Serial</th><th scope="col">Model</th><th scope="col">GB</th>'
    + '<th scope="col">Supplier / Batch</th><th scope="col">Arrived · UAE</th><th scope="col">Pending Time</th>'
    + '</tr></thead><tbody></tbody></table></div>'
    + '<nav class="stage-model-pages" aria-label="Pending phones pages" hidden>'
    + '<button type="button" class="secondary-button" data-search-read-only data-age-previous>Previous</button>'
    + '<span aria-live="polite"></span><button type="button" class="secondary-button" data-search-read-only data-age-next>Next</button></nav>';
  document.body.append(dialog);

  const detailRefresh = dialog.querySelector("[data-age-refresh]");
  const status = dialog.querySelector(".stage-age-status");
  const scroll = dialog.querySelector(".stage-model-scroll");
  const body = dialog.querySelector("tbody");
  const pager = dialog.querySelector("nav");
  const previous = pager.querySelector("[data-age-previous]");
  const next = pager.querySelector("[data-age-next]");

  let summary = null;
  let selected = null;
  let offset = 0;
  let summaryVersion = 0;
  let detailVersion = 0;
  let refreshing = false;
  let stopped = false;

  function totalFor(data, key) {
    return data.counts[key === "all" ? "total" : key];
  }

  function paintCard(message = "") {
    for (const [key, button] of buttons) {
      const value = summary ? totalFor(summary, key) : null;
      button.disabled = value === null || refreshing;
      button.hidden = key === "unknown" && !value;
      button.lastElementChild.textContent = value === null ? "—" : formatCount.format(value);
    }
    cardStatus.textContent = message;
    cardStatus.hidden = !message;
    cardRefresh.disabled = refreshing;
    detailRefresh.disabled = refreshing;
  }

  function clearDetail(message = "") {
    body.replaceChildren();
    scroll.hidden = true;
    pager.hidden = true;
    status.textContent = message;
  }

  function validResponse(data, bucket, start) {
    const keys = ["under_24", "from_24", "from_48", "unknown"];
    const c = data?.counts;
    return data?.stage === stage && data.bucket === bucket && data.offset === start
      && Number.isFinite(Date.parse(data.as_of)) && /^[a-f0-9]{32}$/.test(data.snapshot)
      && c && keys.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0)
      && c.total === keys.reduce((sum, key) => sum + c[key], 0)
      && Array.isArray(data.rows) && data.rows.length === (bucket === null ? 0
        : Math.min(pageSize, Math.max(0, totalFor(data, bucket) - start)));
  }

  async function read(args) {
    const {data, error} = await window.GREENLOOP_GET_CLIENT().rpc("get_stage_pending_age_v1", {
      p_stage: stage, ...args
    });
    if (error) throw error;
    return data;
  }

  async function refresh() {
    if (stopped || !allowed() || refreshing) return;
    const ticket = ++summaryVersion;
    ++detailVersion;
    const current = () => !stopped && allowed() && ticket === summaryVersion;
    refreshing = true;
    summary = null;
    paintCard("Loading pending phones…");
    if (dialog.open) clearDetail("Loading pending phones…");
    try {
      const data = await read({});
      if (!current()) return;
      if (!validResponse(data, null, 0)) throw Error("Invalid pending counts.");
      summary = data;
      paintCard("Updated " + formatDate.format(Date.parse(data.as_of)) + " · UAE");
    } catch {
      if (!current()) return;
      paintCard("Pending phones could not be loaded. Select Refresh to retry.");
      if (dialog.open) clearDetail("Pending phones could not be loaded. Select Refresh to retry.");
    } finally {
      if (ticket === summaryVersion) {
        refreshing = false;
        paintCard(cardStatus.textContent);
      }
    }
    if (current() && summary && dialog.open) await loadPage(0);
  }

  function duration(minutes) {
    if (minutes === null) return "Not recorded";
    if (minutes < 1) return "Less than 1 min";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    return [days ? days + "d" : "", hours ? hours + "h" : "", minutes % 60 ? minutes % 60 + "m" : ""]
      .filter(Boolean).join(" ");
  }

  function renderPage(data, bucket, start) {
    const total = totalFor(data, bucket);
    if (!data.rows.length) {
      clearDetail("No pending phones in this group.");
      return;
    }
    data.rows.forEach((phone, index) => {
      const row = body.insertRow();
      row.insertCell().textContent = start + index + 1;
      const identifier = document.createElement("bdi");
      identifier.setAttribute("data-gl-copy-identifier", "");
      identifier.textContent = phone.imei || phone.serial_number || "Not recorded";
      row.insertCell().append(identifier);
      row.insertCell().textContent = phone.model || "Not recorded";
      row.insertCell().textContent = phone.storage_gb == null ? "—" : phone.storage_gb + " GB";
      const stock = row.insertCell();
      stock.textContent = window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(
        phone.supplier_code, phone.received_quantity, phone.supplier_name, "Not recorded"
      );
      if (phone.batch_number) {
        const batch = document.createElement("small");
        batch.setAttribute("data-gl-copy-identifier", "");
        batch.textContent = window.GREENLOOP_BATCH_LABEL?.(phone.batch_number, {
          batch_number: phone.batch_number, receipt_quantity: phone.received_quantity
        }) ?? phone.batch_number;
        stock.append(batch);
      }
      row.insertCell().textContent = phone.entered_at ? formatDate.format(Date.parse(phone.entered_at)) : "Not recorded";
      const pendingTime = row.insertCell();
      pendingTime.textContent = duration(phone.pending_minutes);
      pendingTime.classList.toggle("stage-age-long", phone.pending_minutes >= 2880);
    });
    offset = start;
    scroll.hidden = false;
    scroll.scrollTop = 0;
    pager.hidden = total <= pageSize;
    pager.querySelector("span").textContent = (start + 1) + "–" + (start + data.rows.length) + " of " + total;
    previous.disabled = start === 0;
    next.disabled = start + data.rows.length >= total;
    status.textContent = formatCount.format(total) + " pending · Updated "
      + formatDate.format(Date.parse(data.as_of)) + " UAE";
  }

  async function loadPage(start) {
    if (stopped || !dialog.open || !allowed() || !summary || refreshing) return;
    const version = ++detailVersion;
    const snapshot = summary;
    const bucket = selected;
    const current = () => dialog.open && !stopped && allowed() && version === detailVersion;
    clearDetail("Loading pending phones…");
    try {
      const data = await read({
        p_bucket: bucket, p_offset: start, p_as_of: snapshot.as_of, p_snapshot: snapshot.snapshot
      });
      if (!current()) return;
      if (!validResponse(data, bucket, start) || data.snapshot !== snapshot.snapshot
        || totalFor(data, bucket) !== totalFor(snapshot, bucket)) throw Error("Invalid pending list.");
      renderPage(data, bucket, start);
    } catch (error) {
      if (!current()) return;
      clearDetail(error.code === "40001" ? "Pending phones changed. Select Refresh to update the list."
        : "Pending phones could not be loaded. Select Refresh to retry.");
    }
  }

  function open(bucket, label) {
    if (!summary || !allowed() || stopped || dialog.open) return;
    selected = bucket;
    dialog.querySelector("h2").textContent = names[stage] + " · " + label;
    dialog.showModal();
    void loadPage(0);
  }

  for (const button of [cardRefresh, detailRefresh]) button.addEventListener("click", refresh);
  const existingRefresh = {qc_issuance: "issuance-refresh", final_qc: "refresh-queue", frame_department: "refresh-frame"}[stage];
  if (existingRefresh) document.getElementById(existingRefresh)?.addEventListener("click", refresh);
  dialog.querySelector("[data-age-close]").addEventListener("click", () => dialog.close());
  previous.addEventListener("click", () => void loadPage(offset - pageSize));
  next.addEventListener("click", () => void loadPage(offset + pageSize));
  dialog.addEventListener("close", () => {
    if (!dialog.open) {
      ++detailVersion;
      clearDetail();
    }
  });

  function reset() {
    ++summaryVersion;
    ++detailVersion;
    summary = null;
    refreshing = false;
    clearDetail();
    if (dialog.open) dialog.close();
    paintCard("Select Refresh to check pending phones.");
  }

  for (const event of ["greenloop:office-locked", "greenloop:signed-out", "pagehide"]) {
    window.addEventListener(event, () => {
      stopped = true;
      card.hidden = true;
      reset();
    });
  }
  window.addEventListener("greenloop:permissions-changed", () => {
    card.hidden = stopped || !allowed();
    reset();
  });
  window.GREENLOOP_ACCESS_READY?.then(() => {
    if (stopped || !allowed()) return;
    card.hidden = false;
    void refresh();
  });
})();
