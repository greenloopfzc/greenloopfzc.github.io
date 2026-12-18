(() => {
  "use strict";
  const app = document.getElementById("parts-hold-app");
  if (!app) return;
  const $ = id => document.getElementById("parts-hold-" + id);
  const can = capability => !stopped && window.GREENLOOP_PAGE_ACCESS?.pageKey === "lab_glass"
    && window.GREENLOOP_CAN?.(capability, "lab_glass") === true;
  const client = () => window.GREENLOOP_GET_CLIENT();
  const pageSize = 50;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true
  });
  const retries = new Map();
  let page = null;
  let offset = 0;
  let version = 0;
  let busy = false;
  let stopped = false;

  function controls() {
    $("refresh").disabled = busy;
    $("prev").disabled = busy || !page || !offset;
    $("next").disabled = busy || !page || offset + pageSize >= page.total;
    for (const button of app.querySelectorAll("[data-issue-hold]")) button.disabled = busy || !can("entry");
  }

  function reset(message = "") {
    page = null;
    $("rows").replaceChildren();
    $("count").textContent = "—";
    $("range").textContent = "";
    $("message").textContent = message;
    controls();
  }

  function duration(milliseconds) {
    const minutes = Math.floor(milliseconds / 60000);
    if (minutes < 1) return "Less than 1 min";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    return [days && days + "d", hours && hours + "h", minutes % 60 && minutes % 60 + "m"].filter(Boolean).join(" ");
  }

  function copyCell(line, value) {
    const text = document.createElement("bdi");
    text.setAttribute("data-gl-copy-identifier", "");
    text.textContent = value;
    line.insertCell().append(text);
  }

  function render(data) {
    const body = $("rows");
    for (const [index, row] of data.rows.entries()) {
      const line = body.insertRow();
      line.insertCell().textContent = data.offset + index + 1;
      copyCell(line, row.imei || "Not recorded");
      line.insertCell().textContent = row.model || "Not recorded";
      line.insertCell().textContent = row.storage_gb == null ? "—" : GREENLOOP_STORAGE.label(row.storage_gb);
      line.insertCell().textContent = window.GREENLOOP_SUPPLIER_RECEIPT_LABEL(
        row.supplier_code, row.received_quantity, row.supplier_name, "Not recorded"
      );
      copyCell(line, window.GREENLOOP_BATCH_LABEL?.(row.batch_number, {
        batch_number: row.batch_number, receipt_quantity: row.received_quantity
      }) || row.batch_number || "—");
      line.insertCell().textContent = row.technician_name;
      const missing = line.insertCell();
      missing.textContent = row.missing_parts.length
        ? row.missing_parts.map(part => part.name + " × " + part.quantity).join(", ")
        : row.return_pending ? "Part return review pending" : "Parts ready";
      const held = Date.parse(row.held_at);
      line.insertCell().textContent = time.format(held);
      line.insertCell().textContent = duration(Date.parse(data.as_of) - held);
      const action = line.insertCell();
      if (!row.technician_active) action.textContent = "Technician inactive";
      else if (row.missing_parts.length) action.textContent = "Waiting for parts issue";
      else if (row.return_pending) action.textContent = "Waiting for return review";
      else if (!can("entry")) action.textContent = "Laboratory entry access required";
      else {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "primary-button";
        button.dataset.issueHold = row.id;
        button.dataset.capability = "entry";
        button.dataset.capabilityPage = "lab_glass";
        button.textContent = "Issue Back";
        button.setAttribute("aria-label", "Issue " + row.imei + " back to " + row.technician_name);
        action.append(button);
      }
    }
    $("count").textContent = data.total.toLocaleString("en-GB");
    $("range").textContent = data.total ? (offset + 1) + "–" + (offset + data.rows.length) + " of " + data.total : "";
    $("message").textContent = data.total ? "Updated " + time.format(Date.parse(data.as_of)) + " · UAE" : "No phones are on hold.";
  }

  function valid(data, start) {
    return data?.offset === start && Number.isSafeInteger(data.total) && data.total >= 0
      && Number.isFinite(Date.parse(data.as_of)) && Array.isArray(data.rows)
      && data.rows.length === Math.min(pageSize, Math.max(0, data.total - start))
      && new Set(data.rows.map(row => row.id)).size === data.rows.length
      && data.rows.every(row => typeof row.id === "string" && typeof row.technician_name === "string"
        && Number.isSafeInteger(row.revision) && Number.isFinite(Date.parse(row.held_at))
        && Date.parse(row.held_at) <= Date.parse(data.as_of) && typeof row.return_pending === "boolean"
        && typeof row.technician_active === "boolean" && Array.isArray(row.missing_parts)
        && row.missing_parts.every(part => typeof part.name === "string" && Number.isSafeInteger(part.quantity) && part.quantity > 0));
  }

  async function load(start = offset) {
    if (busy || !can("view")) return;
    const ticket = ++version;
    busy = true;
    const current = () => can("view") && ticket === version;
    reset("Loading Pending for Parts…");
    try {
      const {data,error} = await client().rpc("get_lab_parts_holds_v1",{p_offset:start});
      if (!current()) return;
      if (error) throw error;
      if (!valid(data,start)) throw Error("Pending for Parts could not be verified.");
      if (start && start >= data.total) {
        busy = false;
        return await load(data.total ? Math.floor((data.total - 1) / pageSize) * pageSize : 0);
      }
      offset = start;
      page = data;
      render(data);
    } catch (error) {
      if (current()) reset(error.message || "Pending for Parts could not be loaded. Select Refresh.");
    } finally {
      if (current()) {
        busy = false;
        controls();
      }
    }
  }

  async function issue(row) {
    if (busy || !row || !can("entry") || row.missing_parts.length || row.return_pending || !row.technician_active) return;
    if (!window.confirm("Confirm that " + row.technician_name + " received IMEI " + row.imei + " back in Laboratory.")) return;
    const key = row.id + ":" + row.revision;
    const request = retries.get(key) || crypto.randomUUID();
    retries.set(key,request);
    const ticket = ++version;
    const current = () => can("entry") && ticket === version;
    busy = true;
    controls();
    try {
      const {data,error} = await client().rpc("issue_back_lab_parts_hold_v1",{
        p_hold_id:row.id, p_revision:row.revision,p_request_id:request
      });
      if (!current()) return;
      if (error) throw error;
      if (data?.issued !== true || data.hold_id !== row.id) throw Error("Refresh to verify handover.");
      retries.delete(key);
      document.dispatchEvent(new Event("greenloop:notifications-changed"));
      busy = false;
      await load(offset);
    } catch (error) {
      if (current()) $("message").textContent = error.message || "Phone could not be issued. Select Refresh.";
    } finally {
      if (current()) {
        busy = false;
        controls();
      }
    }
  }

  $("rows").addEventListener("click", event => {
    const button = event.target.closest("[data-issue-hold]");
    if (button) void issue(page?.rows.find(row => row.id === button.dataset.issueHold));
  });
  $("refresh").addEventListener("click", () => void load());
  $("prev").addEventListener("click", () => void load(offset - pageSize));
  $("next").addEventListener("click", () => void load(offset + pageSize));

  function clearAccess() {
    ++version;
    busy = false;
    retries.clear();
    reset();
    app.hidden = !can("view");
  }
  for (const event of ["greenloop:office-locked","greenloop:signed-out","pagehide"]) {
    window.addEventListener(event, () => {
      stopped = true;
      clearAccess();
    });
  }
  window.addEventListener("greenloop:permissions-changed", clearAccess);
  window.GREENLOOP_ACCESS_READY?.then(() => {
    if (!can("view")) return;
    app.hidden = false;
    void load(0);
  });
})();
