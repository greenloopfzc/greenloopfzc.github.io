(() => {
  "use strict";

  const pageSize = 50;
  const dateTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dubai", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
  });
  const states = { draft: "Draft", accounts: "Awaiting Accounts", recheck: "Recheck", exported: "Exported", legacy: "Historical box" };
  const actions = {
    box_filled: "Box filled",
    phone_added: "Phone added",
    saved_to_accounts: "Sent to Accounts",
    verified_exported: "Verified and exported",
    verified_again: "Reverified by Accounts",
    correction: "Box corrected",
    source_corrected: "Source details corrected",
    supplier_corrected: "Supplier corrected",
    recheck_requested: "Returned for recheck",
    exported_recheck_requested: "Exported box returned for recheck",
    draft_imei_removed: "Phone removed from draft",
    recheck_imei_added: "Phone added during recheck",
    recheck_imei_removed: "Phone removed during recheck",
    resubmitted_to_accounts: "Resubmitted to Accounts",
    bulk_imei_metadata_corrected: "Phone details corrected in bulk"
  };
  const addedActions = new Set(["phone_added", "recheck_imei_added"]);
  const removedActions = new Set(["draft_imei_removed", "recheck_imei_removed"]);
  const rpc = (name, args) => window.GREENLOOP_RECORD_SEARCH.rpc(name, args);
  const time = value => value ? dateTime.format(new Date(value)) : "Not recorded";
  const words = text => String(text || "").replaceAll("_", " ").replace(/^\w/, c => c.toUpperCase());
  const status = state => states[state] || words(state);
  const add = (parent, tag, value) => {
    const elem = document.createElement(tag);
    if (value !== undefined) elem.textContent = value;
    parent.append(elem);
    return elem;
  };

  function allowed() {
    const can = window.GREENLOOP_CAN;
    return window.GREENLOOP_CAN_SEARCH !== false && can?.("view", "imei_search") &&
      can("search", "imei_search") && (can("view", "export_boxes") || can("view", "accounts") ||
      can("view", "stock_exported") || can("view", "reports") && can("report_export_boxes", "reports"));
  }

  function attach(host, openPhone) {
    const $ = selector => host.querySelector(selector);
    const title = $("[data-box-title]");
    const message = $("[data-box-message]");
    const facts = $("[data-box-facts]");
    const details = $("[data-box-details]");
    const contents = $("[data-box-contents]");
    const contentsSummary = contents.querySelector("summary");
    let selected = null;
    let results = null;
    let generation = 0;

    function reset() {
      generation++;
      selected = null;
      results = null;
      title.textContent = "";
      message.textContent = "";
      facts.replaceChildren();
      host.querySelectorAll("tbody").forEach(body => body.replaceChildren());
      host.removeAttribute("aria-busy");
      contents.open = false;
      details.hidden = true;
      host.hidden = true;
    }

    function identifier(cell, imei) {
      if (!/^\d{15}$/.test(imei || "")) {
        cell.textContent = imei || "—";
        return;
      }
      const link = add(cell, "a", imei);
      link.href = "imei-search.html?q=" + encodeURIComponent(imei);
      link.dataset.boxPhone = imei;
      link.dataset.glCopyIdentifier = "";
    }

    function fact(term, value) {
      const group = add(facts, "div");
      add(group, "dt", term);
      add(group, "dd", value);
    }

    function pageControls(kind, offset, total) {
      const pager = $('[data-box-pager="' + kind + '"]');
      pager.hidden = total <= pageSize;
      pager.querySelector("span").textContent = total ? (offset + 1) + "–" +
        Math.min(offset + pageSize, total) + " of " + total : "0 records";
      pager.querySelector('[data-box-direction="previous"]').disabled = offset === 0;
      pager.querySelector('[data-box-direction="next"]').disabled = offset + pageSize >= total;
    }

    function render(data) {
      const box = data.box;
      title.textContent = box.box_number;
      facts.replaceChildren();
      fact("Status", status(box.state));
      fact("First export · UAE", time(box.first_verified_at));
      fact("Latest verification · UAE", time(box.verified_at));
      fact("Phones in box", String(data.phone_total));
      contentsSummary.textContent = "View box contents (" + data.phone_total + ")";
      if (box.customer_code || box.customer_name) {
        fact("Customer", [box.customer_code, box.customer_name].filter(Boolean).join(" · "));
      }

      const history = $("[data-box-activity]");
      history.replaceChildren();
      if (!data.activity.length) {
        add(add(history, "tr"), "td", "No box steps recorded yet.").colSpan = 5;
      }
      let activityNumber = data.activity_offset;
      for (const event of data.activity) {
        const row = add(history, "tr");
        if (addedActions.has(event.action)) row.classList.add("imei-box-phone-added");
        if (removedActions.has(event.action)) row.classList.add("imei-box-phone-removed");
        add(row, "td", ++activityNumber);
        const at = add(row, "td", time(event.at_time));
        if (event.same_time) add(at, "small", "Same time");
        add(row, "td", actions[event.action] || words(event.action));
        add(row, "td", event.actor || "Not recorded");
        const detail = add(row, "td");
        const changes = event.changes || [];
        if (event.action === "box_filled") {
          add(detail, "span", event.scan_count + " recorded " + (event.scan_count === 1 ? "scan" : "scans") + " · Last scan time");
        }
        if (event.imei && !changes.some(change => change.label === "IMEI")) identifier(detail, event.imei);
        for (const value of [event.reason, [event.customer_code, event.customer_name].filter(Boolean).join(" · ")].filter(Boolean)) {
          add(detail, "small", value);
        }
        for (const change of changes) {
          const line = add(detail, "small", change.label + " · ");
          if (change.label === "IMEI") {
            identifier(add(line, "span"), change.before);
            line.append(" → ");
            identifier(add(line, "span"), change.after);
          } else {
            line.append((change.before ?? "—") + " → " + (change.after ?? "—"));
          }
        }
        if (!detail.childNodes.length) detail.textContent = "—";
      }

      const phones = $("[data-box-phones]");
      phones.replaceChildren();
      for (const phone of data.phones) {
        const row = add(phones, "tr");
        add(row, "td", phone.serial_no ?? "—");
        identifier(add(row, "td"), phone.imei);
        add(row, "td", phone.model || "—");
        add(row, "td", phone.storage_gb ? phone.storage_gb + " GB" : "—");
        add(row, "td", phone.color || "—");
        add(row, "td", phone.final_grade || "—");
        add(row, "td", time(phone.scanned_at));
      }
      pageControls("phones", data.phones_offset, data.phone_total);
      pageControls("activity", data.activity_offset, data.activity_total);
      details.hidden = false;
    }

    async function load(phonesOffset = 0, activityOffset = 0, snapshot = null) {
      if (!selected || !allowed()) return;
      const box = selected;
      const ticket = ++generation;
      const current = () => generation === ticket && selected === box && allowed();
      host.setAttribute("aria-busy", "true");
      message.textContent = "Loading box history…";
      try {
        const data = await rpc("get_imei_search_box_v1", {
          p_box_id: box.id, p_phones_offset: phonesOffset, p_activity_offset: activityOffset, p_snapshot: snapshot
        });
        if (!current()) return;
        if (data.box?.id !== box.id || data.box?.box_number !== box.box_number ||
          typeof data.snapshot !== "string" || !data.snapshot || snapshot && data.snapshot !== snapshot ||
          data.phones_offset !== phonesOffset || data.activity_offset !== activityOffset ||
          !Number.isSafeInteger(data.phone_total) || data.phone_total < 0 ||
          !Number.isSafeInteger(data.activity_total) || data.activity_total < 0 ||
          !Array.isArray(data.phones) || data.phones.length !== Math.min(pageSize, Math.max(0, data.phone_total - phonesOffset)) ||
          !Array.isArray(data.activity) || data.activity.length !== Math.min(pageSize, Math.max(0, data.activity_total - activityOffset))) {
          throw Error("Box history could not be verified. Search again.");
        }
        results = data;
        render(data);
        message.textContent = "";
      } catch (error) {
        if (current()) message.textContent = error.message || "Could not load the box history.";
      } finally {
        if (current()) host.removeAttribute("aria-busy");
      }
    }

    host.addEventListener("click", event => {
      const phone = event.target.closest("[data-box-phone]");
      if (phone && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && allowed()) {
        event.preventDefault();
        openPhone(phone.dataset.boxPhone);
        return;
      }
      if (host.hasAttribute("aria-busy")) return;
      if (event.target.closest("[data-box-refresh]")) {
        void load();
        return;
      }
      const button = event.target.closest("[data-box-direction]");
      if (!button || button.disabled || !results) return;
      const step = button.dataset.boxDirection === "next" ? pageSize : -pageSize;
      const kind = button.closest("[data-box-pager]").dataset.boxPager;
      void load(results.phones_offset + (kind === "phones" ? step : 0),
        results.activity_offset + (kind === "activity" ? step : 0), results.snapshot);
    });

    return {
      reset,
      open(box) {
        reset();
        if (!allowed()) return;
        selected = box;
        title.textContent = box.box_number;
        host.hidden = false;
        void load();
      }
    };
  }

  window.GREENLOOP_IMEI_BOX_HISTORY = {
    attach, allowed, status, time,
    lookup(term, offset) {
      if (!allowed()) throw Error("Box viewing permission is required.");
      return rpc("search_imei_export_boxes_v1", {p_query: term, p_offset: offset});
    }
  };
})();
