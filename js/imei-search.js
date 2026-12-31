(() => {
  "use strict";

  const config = window.GREENLOOP_CONFIG || {};
  const app = document.querySelector("#history-app");
  const permissionMessage = document.querySelector("#permission-message");
  const form = document.querySelector("#imei-search-form");
  const query = document.querySelector("#imei-query");
  const searchButton = document.querySelector("#search-button");
  const message = document.querySelector("#search-message");
  const result = document.querySelector("#history-result");
  const header = document.querySelector("#history-device");
  const body = document.querySelector("#history-rows");
  const summary = document.querySelector("#history-summary");
  const count = document.querySelector("#history-record-count");
  const sidebar = document.querySelector("#sidebar");
  const backdrop = document.querySelector("#menu-backdrop");
  const toast = document.querySelector("#toast");
  const requestedQuery = new URLSearchParams(window.location.search).get("q") || "";
  const missing = "Not recorded";
  const stages = {
    stock_received: "Stock Received", receiving: "Stock Received", receipt: "Stock Received",
    imei_entry: "IMEI Entry", intake: "IMEI Entry", job_created: "Job opened",
    initial_qc: "Initial QC", parts: "Parts", part_request: "Parts", part_issue: "Parts",
    part_installation: "Parts", manual_part: "Parts", part_return: "Parts return",
    laboratory: "Laboratory", laboratory_work: "Laboratory", lab_glass: "Lab & Glass", glass: "Glass",
    frame: "B-DEPT", frame_department: "B-DEPT", final_qc: "Final QC",
    ready_stock: "Ready Stock", rework: "Rework", export: "Export Boxes", export_box: "Export Boxes",
    stock_return: "Stock Return", supplier_return: "Stock Return", movement: "Location change",
    correction: "Data correction", job: "Job history", event: "Recorded activity",
    assignment: "Technician assignment", technician: "Technician time", workflow: "Process update"
  };
  let client;
  let allowed = false;
  let toastTimer;
  let searchWidget;
  const boxApi = window.GREENLOOP_IMEI_BOX_HISTORY;
  const boxHistory = boxApi.attach(document.querySelector("#imei-box-result"), imei => openDevice({identifier:imei},{popup:true}));
  let receiptItems=[];
  let receiptId="";
  let receiptOffset=0;
  const receiptResult=document.createElement("section");
  receiptResult.id="history-receipt"; receiptResult.className="history-receipt"; receiptResult.hidden=true;
  result.before(receiptResult);
  let searchVersion = 0;

  function getClient() { return (client ||= window.GREENLOOP_GET_CLIENT()); }
  function scalar(value) { return ["string", "number", "boolean"].includes(typeof value) ? String(value).trim() : ""; }
  function escapeHtml(value) { return scalar(value).replace(/[&<>'"]/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]); }
  function label(value) {
    return window.GREENLOOP_DEPT_NAME(scalar(value).replaceAll("_", " ").replace(/\b\w/g, character => character.toUpperCase()).replace(/\bQc\b/g, "QC").replace(/\bImei\b/g, "IMEI")) || missing;
  }
  function number(value) {
    if (value === null || value === undefined || typeof value === "boolean" || String(value).trim() === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  function money(value) {
    const amount = number(value);
    return amount === null ? missing : `AED ${amount.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  function timestamp(value) {
    if (!scalar(value)) return null;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  function date(value, time = false) {
    const stamp = timestamp(value);
    if (stamp === null) return missing;
    return new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Dubai", ...(time ? { hour: "numeric", minute: "2-digit", hour12: true } : { day: "2-digit", month: "short", year: "numeric" }) }).format(new Date(stamp));
  }
  function duration(value) {
    const seconds = number(value);
    if (seconds === null || seconds < 0) return missing;
    if (seconds < 60) return "Less than 1 min";
    const minutes = Math.floor(seconds / 60);
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor(minutes % 1440 / 60);
    const rest = minutes % 60;
    return [days ? `${days} ${days === 1 ? "day" : "days"}` : "", hours ? `${hours} hr` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ");
  }
  function tone(value, stage = "") {
    const state = scalar(value).toLowerCase().replace(/[ -]/g, "_");
    if (/^(?:fail|failed|damaged|faulty|scrapped|rejected)$/.test(state)) return "danger";
    if (/^(?:pass|passed|qc_passed|completed|ready|ready_stock|shipped|closed)$/.test(state)) return "success";
    if (/pending|waiting|returned_to_supplier|return_requested|rework|hold|paused/.test(state)) return "warning";
    if (/in_progress|working|issued|assigned/.test(state)) return "info";
    if (/laboratory|lab_glass|glass|frame/.test(stage)) return "repair";
    if (/parts|part_|export/.test(stage)) return "info";
    if (/stock_return|supplier_return|rework/.test(stage)) return "warning";
    return "neutral";
  }
  function absent() { return `<span class="journey-missing">${missing}</span>`; }
  function badge(value) { return scalar(value) ? `<span class="journey-badge" data-tone="${tone(value)}">${escapeHtml(label(value))}</span>` : ""; }
// Pure presentation grouping. Requires scalar(value) and timestamp(value).
// Rows remain untouched: assignment.actor is the assigned technician; movement
// actor is the mover; a service review is a requirement, not completed work.
function buildStageSections(sortedRows) {
  const text = value => scalar(value).toLowerCase().replace(/[_–—]+/g, " ").replace(/\s+/g, " ").trim();
  const value = (row, label) => (Array.isArray(row.details) ? row.details : []).find(item => text(item?.label) === text(label))?.value;
  const titles = {
    stock_received: "Stock Received", imei_entry: "IMEI Entry", initial_qc: "Initial QC",
    lab_glass: "Lab & Glass", final_qc: "Final QC", frame: "B-DEPT",
    ready_stock: "Ready Stock", export: "Export", stock_return: "Stock Return",
    rework: "Rework", parts: "Parts", other: "Other recorded details"
  };
  const department = raw => {
    const name = text(raw);
    if (/^(?:lab|laboratory|glass|lab & glass|lab and glass)$/.test(name)) return "lab_glass";
    if (/^(?:initial qc|initial[ -]?qc department)$/.test(name)) return "initial_qc";
    if (/^(?:final[ -]?qc|final qc department)$/.test(name)) return "final_qc";
    if (/^(?:frame(?:[ _-]+department)?)$/.test(name)) return "frame";
    if (/^(?:ready stock|ready-stock|production)$/.test(name)) return "ready_stock";
    if (/^(?:parts|parts department)$/.test(name)) return "parts";
    if (/^(?:receiving|stock received)$/.test(name)) return "stock_received";
    if (/^(?:outbound|outbound \/ dispatched|export|export boxes)$/.test(name)) return "export";
    return "";
  };
  function phase(row) {
    const prefix = scalar(row.id).split(":")[0], stage = text(row.stage), title = text(row.title);
    if (/^b-dept/.test(title)) return "frame";
    if (/^(?:receipt|individual-receipt)$/.test(prefix)) return "stock_received";
    if (prefix === "entry") return "imei_entry";
    if (prefix === "initial-qc") return "initial_qc";
    if (/^(?:laboratory|glass)-(?:start|complete)$/.test(prefix) || prefix === "service") return "lab_glass";
    if (prefix === "final-qc") return "final_qc";
    if (prefix === "frame") return "frame";
    if (/^(?:export-box|dispatch)$/.test(prefix)) return "export";
    if (prefix === "supplier-return") return "stock_return";
    if (/^(?:part-request|part-issue|part-installation|manual-part|part-return)$/.test(prefix)) return "parts";
    if (prefix === "assignment" || stage === "assignment" || /^(?:laboratory technician planned|technician planned)$/.test(title)) return "assignment";
    if (/^timer-(?:start|stop)$/.test(prefix) || stage === "technician") return "timer";
    if (prefix === "movement" || stage === "movement") return "movement";
    if (stage === "rework") return "rework";
    if (/^(?:stock return|supplier return)$/.test(stage)) return "stock_return";
    if (stage === "ready stock") return "ready_stock";
    if (/^(?:(?:laboratory|glass) received|phone received at (?:laboratory|glass))$/.test(title)) return "lab_glass";
    if (title === "phone received at final qc") return "final_qc";
    // Transfer records belong to the sending QC section. They never prove receipt.
    if (/^initial qc (?:sent|direct to frame|lab parts skipped|parallel routing)/.test(title)) return "initial_qc";
    if (/^final qc (?:sent|routed|received|passed|failed)/.test(title)) return "final_qc";
    if (/^(?:laboratory|glass) (?:work |service )?(?:started|completed|paused|resumed|reviewed)/.test(title)) return "lab_glass";
    if (/^laboratory (?:manually recorded installed parts|line saved)/.test(title)) return "lab_glass";
    if (/^(?:stock received|receiving|receipt)$/.test(stage)) return "stock_received";
    if (/^(?:imei entry|intake|job created)$/.test(stage)) return "imei_entry";
    if (stage === "initial qc") return "initial_qc";
    if (stage === "final qc" && /(?:pass|fail|inspection|received|sent|routed)/.test(title)) return "final_qc";
    if (/^(?:frame(?:[ _-]+department)?)$/.test(stage) && /(?:pass|fail|inspection|work|received)/.test(title)) return "frame";
    if (/^(?:laboratory|glass|lab glass|laboratory work)$/.test(stage) && /(?:work|repair|part|service|technician|complet|start|pause|resume)/.test(title)) return "lab_glass";
    if (/^(?:parts|part request|part issue|part installation|manual part|part return)$/.test(stage) && (Array.isArray(row.parts) && row.parts.length || /(?:part|request|issue|install|return)/.test(title))) return "parts";
    if (/^(?:export|export box)$/.test(stage) && /(?:export|dispatch|shipped|box)/.test(title)) return "export";
    return "other";
  }
  const entries = (Array.isArray(sortedRows) ? sortedRows : []).map((row, index) => ({
    row, index, at: timestamp(row?.occurred_at), job: scalar(row?.job_number), phase: phase(row || {})
  }));
  const dated = entry => entry.at !== null && Number.isFinite(entry.at);
  const sameJob = (a, b) => Boolean(a.job) && a.job === b.job;
  const ordered = entries.filter(dated).sort((a, b) => a.at - b.at || a.index - b.index);
  // Same job and timestamp only: QC/B-DEPT, then Ready, then Export. Unrelated
  // equal-time rows keep their original slots; no timestamps are altered.
  const rank = { final_qc: 0, frame: 0, ready_stock: 1, export: 2 }, ties = new Map();
  ordered.forEach((entry, index) => {
    if (!entry.job || rank[entry.phase] === undefined) return;
    const key = `${entry.job}\u0000${entry.at}`;
    if (!ties.has(key)) ties.set(key, []);
    ties.get(key).push(index);
  });
  for (const indexes of ties.values()) {
    const sorted = indexes.map(index => ordered[index]).sort((a, b) => rank[a.phase] - rank[b.phase] || a.index - b.index);
    indexes.forEach((index, position) => { ordered[index] = sorted[position]; });
  }
  const sections = [], other = [];
  let current = null;
  function sameTimeQc(entry) {
    const keys = new Set(ordered.filter(candidate => sameJob(candidate, entry) && candidate.at === entry.at && ["initial_qc", "final_qc"].includes(candidate.phase)).map(candidate => candidate.phase));
    return keys.size === 1 ? [...keys][0] : "";
  }
  function resolve(entry) {
    const key = entry.phase, row = entry.row;
    const currentJob = current && sameJob(current, entry);
    const ownerQc = sameTimeQc(entry);
    if (key === "parts") {
      if (currentJob && current.key === "lab_glass") return "lab_glass";
      return ownerQc || "parts";
    }
    if (key === "assignment") {
      if (ownerQc) return ownerQc;
      if (currentJob && ["initial_qc", "lab_glass", "final_qc", "frame", "rework"].includes(current.key)) return current.key;
      return department(value(row, "Department")) || "other";
    }
    if (key === "timer") {
      return currentJob && ["initial_qc", "lab_glass", "final_qc", "frame", "rework"].includes(current.key) ? current.key : "other";
    }
    if (key === "movement") {
      if (ownerQc) return ownerQc;
      // A later transfer remains with its sending phase until explicit work or
      // receipt starts the next phase. The original mover/date stay on this row.
      if (currentJob) return current.key;
      return department(value(row, "From")) || department(value(row, "To")) || "other";
    }
    return key;
  }
  for (const entry of ordered) {
    const key = resolve(entry);
    if (key === "other") { other.push(entry); continue; }
    const fresh = ["stock_received", "imei_entry", "rework"].includes(entry.phase);
    if (!current || current.key !== key || !sameJob(current, entry) || fresh) {
      current = { key, title: titles[key], job: entry.job, rows: [] };
      sections.push(current);
    }
    current.rows.push(entry.row);
  }
  other.push(...entries.filter(entry => !dated(entry)));
  if (other.length) sections.push({ key: "other", title: titles.other, rows: other.sort((a, b) => (dated(a) ? a.at : Infinity) - (dated(b) ? b.at : Infinity) || a.index - b.index).map(entry => entry.row) });
  return sections.map(section => ({ key: section.key, title: section.title, rows: section.rows }));
}

  function visibleDetails(row) {
    return (Array.isArray(row.details) ? row.details : []).filter(item => item && scalar(item.label) && scalar(item.value) &&
      (window.GREENLOOP_CAN_VIEW_PARTNER_NAMES || !/^(?:supplier|customer)(?: company)? name$/i.test(scalar(item.label))));
  }
  function field(row, ...names) {
    for (const name of names) {
      const value = scalar(visibleDetails(row).find(item => scalar(item.label).toLowerCase() === name.toLowerCase())?.value);
      if (value) return value;
    }
    return "";
  }
  function place(value) {
    const names = { LAB:"Lab & Glass", LABORATORY:"Lab & Glass", LAB_GLASS:"Lab & Glass", GLASS:"Lab & Glass", "FINAL-QC":"Final QC", FINAL_QC:"Final QC", "INITIAL-QC":"Initial QC", INITIAL_QC:"Initial QC", FRAME:"B-DEPT", PRODUCTION:"Ready Stock", "PRODUCTION DEPARTMENT":"Ready Stock", READY:"Ready Stock", "READY-STOCK":"Ready Stock", READY_STOCK:"Ready Stock", PARTS:"Parts", OUTBOUND:"Export" };
    return window.GREENLOOP_DEPT_NAME(names[scalar(value).toUpperCase()] || scalar(value));
  }
  const safe = value => escapeHtml(scalar(value) || missing);
  function moment(value) { return timestamp(value) === null ? missing : `${date(value)}, ${date(value,true)}`; }
  function fact(name, value) { return `<strong>${escapeHtml(name)}:</strong> ${safe(value)}`; }
  function datedAction(name, row, actorLabel="By") { return `${fact(name,moment(row.occurred_at))} · ${fact(actorLabel,row.actor)}`; }
  function route(row) {
    const explicit = field(row,"To","Next step","Next department");
    if (explicit) return place(explicit);
    const title = scalar(row.title).toLowerCase().replaceAll("_"," ");
    if (/parallel routing|parts and laboratory/.test(title)) return "Parts and Laboratory";
    if (/to frame|routed to frame/.test(title)) return "B-DEPT";
    if (/to final qc|lab parts skipped/.test(title)) return "Final QC";
    if (/to ready stock/.test(title)) return "Ready Stock";
    if (/to laboratory/.test(title)) return "Laboratory";
    return "";
  }
  function isReceive(row) {
    const title = scalar(row.title).toLowerCase().replaceAll("_"," ");
    return /^(?:final qc received|phone received at final qc|laboratory received|glass received|phone received at laboratory|phone received at glass)/.test(title);
  }
  function partLines(row) {
    const parts = (Array.isArray(row.parts) ? row.parts : []).filter(part => part && typeof part === "object");
    const id = scalar(row.id), title = scalar(row.title).toLowerCase();
    const action = id.startsWith("part-request:") || /requested/.test(title) ? "Part requested" : id.startsWith("part-issue:") || /issued/.test(title) ? "Part issued" : id.startsWith("part-return:") || /returned/.test(title) ? "Part returned" : "Part installed";
    return parts.map(part => {
      const qty = number(part.quantity), unit = number(part.unit_cost), total = number(part.total_cost);
      const price = unit === null ? "Price not recorded" : `${money(unit)} each${total === null ? "" : `; total ${money(total)}`}`;
      return `${fact(action,`${scalar(part.name) || "Part name not recorded"}${qty === null ? "" : ` × ${qty}`}`)} — ${escapeHtml(price)} · ${escapeHtml(moment(row.occurred_at))} · ${fact(window.GREENLOOP_STOCK_JOURNEY.actorLabel(row),row.actor)}`;
    });
  }
  function rowBullets(row, sectionKey) {
    const id=scalar(row.id), stage=scalar(row.stage), title=scalar(row.title), lower=title.toLowerCase().replaceAll("_"," ");
    const details=visibleDetails(row), lines=[];
    const add=(name,value)=>{if(scalar(value))lines.push(fact(name,value));};
    const transfer=()=>{
      const to=route(row), tech=field(row,"Technician","Assigned technician");
      if(to)lines.push(`${fact("Transferred to",to)} · ${escapeHtml(moment(row.occurred_at))} · ${fact("Sent by",row.actor)}${tech ? ` · ${fact("Technician",tech)}` : ""}`);
      return Boolean(to);
    };
    if (/^(receipt:|individual-receipt:)/.test(id) || stage==="stock_received") {
      lines.push(datedAction("Received",row,"Received by"));
    } else if(id.startsWith("entry:") || stage==="imei_entry") {
      lines.push(datedAction("IMEI entered",row,"Entered by"));
    } else if(id.startsWith("assignment:")) {
      lines.push(`${fact("Assigned technician",row.actor)}${field(row,"Department") ? ` · ${escapeHtml(place(field(row,"Department")))}` : ""} · ${escapeHtml(moment(row.occurred_at))}`);
    } else if(isReceive(row)) {
      lines.push(datedAction("Received",row,"Received by"));
    } else if(stage==="movement" || /initial qc.*(?:sent|direct to|lab parts skipped|parallel routing)|final qc.*(?:sent|routed)/.test(lower)) {
      if(!transfer())lines.push(datedAction(title || "Transferred",row,"Sent by"));
    } else if(id.startsWith("initial-qc:") || stage==="initial_qc") {
      lines.push(datedAction("Checked",row,"Checked by"));
      add("Problems found",field(row,"Findings","Issue found","Problems") || missing);
      add("Work required",field(row,"Required work","Work required"));
      add("Technician",field(row,"Assigned technician","Technician"));
      add("Next department",route(row));
    } else if(id.startsWith("service:") || /service.*review|service.*required|service.*request/.test(lower)) {
      const service=field(row,"Service") || title;
      lines.push(`${fact("Service review",service)}${field(row,"Required") ? ` · ${fact("Required",field(row,"Required"))}` : ""} · ${escapeHtml(moment(row.occurred_at))} · ${fact("Reviewed by",row.actor)}`);
    } else if((row.parts || []).length) {
      lines.push(...partLines(row));
      add("Condition",field(row,"Condition"));
      if(field(row,"Condition").toLowerCase()==="restocked")add("Return effect","Returned to inventory; excluded from consumed parts cost");
      add("Reason",field(row,"Reason"));
      add("Recorded by",field(row,"Recorded by"));
    } else if(/^(laboratory|glass)-start:/.test(id) || /work started/.test(lower)) {
      const structured=/^(laboratory|glass)-start:/.test(id);
      lines.push(datedAction(stage==="glass" ? "Glass work started" : "Work started",row,structured ? "Technician" : "Started by"));
      if(!structured)add("Assigned technician",field(row,"Technician"));
    } else if(/^(laboratory|glass)-complete:/.test(id) || /(?:laboratory|glass).*completed/.test(lower)) {
      const structured=/^(laboratory|glass)-complete:/.test(id);
      lines.push(datedAction(stage==="glass" ? "Glass work completed" : "Work completed",row,structured ? "Technician" : "Completed by"));
      if(!structured)add("Assigned technician",field(row,"Technician"));
      add("Work done",field(row,"Work done"));
      add("Service completed",field(row,"Service"));
      const seconds=number(row.duration_seconds);
      lines.push(fact(scalar(row.duration_label) || "Completion time",seconds===null ? missing : duration(seconds)));
      if(number(row.cost)!==null && number(row.cost)!==0)add("Materials cost",money(row.cost));
      if(/sent|routed|moved/i.test(title))transfer();else add("Next department",route(row));
    } else if(id.startsWith("final-qc:") || id.startsWith("frame:") || ((stage==="final_qc" || stage==="frame") && /pass|fail|inspect/.test(lower))) {
      const result=scalar(row.status) || field(row,"Result");
      lines.push(`${datedAction("Checked",row,"Checked by")} · ${fact("Result",result ? label(result) : missing)}`);
      if(/fail/i.test(result))add("Failed because",field(row,"Failure reason","Reason","Notes") || missing);
      add("Final grade",field(row,"Final grade"));
      add("Battery health",field(row,"Final battery health","Battery health"));
      add("Checks",field(row,"Checks"));
      add("Next department",route(row) || place(field(row,"Failure department")));
    } else if(stage==="ready_stock") {
      lines.push(datedAction("Moved to Ready Stock",row));
    } else if(id.startsWith("export-box:") || /export.*box|box.*scan/.test(lower)) {
      lines.push(`${datedAction("Scanned into export box",row)}${field(row,"Box number") ? ` · ${fact("Box",field(row,"Box number"))}` : ""}`);
    } else if(id.startsWith("dispatch:")) {
      lines.push(datedAction("Dispatched",row)); add("Destination",field(row,"Destination"));
    } else if(stage==="rework") {
      lines.push(datedAction("Sent for rework",row)); add("Reason",field(row,"Reason"));
      add("Department",place(field(row,"Department","Next department"))); add("Technician",field(row,"Technician"));
    } else {
      lines.push(datedAction(title || "Saved activity",row));
      for(const item of details.filter(item=>!/^(rework cycle|cost basis|timing basis|record type|current request status|stage meaning)$/i.test(item.label)))add(item.label,item.value);
    }
    return lines;
  }
  function renderRecord(row,key) {
    return rowBullets(row,key).map((line,index)=>`<li${index===0 ? ` data-record-id="${escapeHtml(row.id)}"` : ""}>${line}</li>`).join("");
  }
  function renderSection(section,index) {
    const receiveNeeded=["lab_glass","final_qc"].includes(section.key);
    const noReceive=receiveNeeded && !section.rows.some(isReceive);
    const supplemental=section.rows.filter(row=>/^(timer-start:|timer-stop:)/.test(scalar(row.id)));
    const primary=section.rows.filter(row=>!supplemental.includes(row));
    const bullets=`${noReceive ? '<li class="history-missing"><strong>Received date/time &amp; received by:</strong> Not recorded</li>' : ""}${primary.map(row=>renderRecord(row,section.key)).join("")}`;
    if(section.key==="other")return `<details class="history-other"><summary>Other saved entries</summary><ul class="history-bullets">${section.rows.map(row=>renderRecord(row,section.key)).join("")}</ul></details>`;
    return `<section class="history-stage" data-stage="${escapeHtml(section.key)}" aria-labelledby="history-stage-${index}"><h3 id="history-stage-${index}">${escapeHtml(section.title)}</h3><ul class="history-bullets">${bullets}</ul>${supplemental.length ? `<details class="history-other"><summary>Timer records</summary><ul class="history-bullets">${supplemental.map(row=>renderRecord(row,section.key)).join("")}</ul></details>` : ""}</section>`;
  }
  function journeyMoment(value) {
    return window.GREENLOOP_STOCK_JOURNEY.moment(value);
  }
  function serialOnlyIpad(device) {
    return !device.imei_1 && Boolean(device.serial_number) && /^iPad\s/i.test(scalar(device.model));
  }
  function currentStage(device) {
    if (serialOnlyIpad(device)) return "Registered in stock";
    // Match the workflow status names used by Stock Journey. Do not infer the
    // current stage from an older job's last history event.
    if (scalar(device.current_status).toLowerCase() === "returned_to_supplier") return "Returned to Supplier";
    if (scalar(device.current_stage)) return scalar(device.current_stage);
    const status=scalar(device.current_status).toLowerCase();
    const names={received:"IMEI Entry — saved",initial_qc_pending:"Initial QC",initial_qc_completed:"Initial QC — completed",no_work_required:"Initial QC — no work required",parts_pending:"Parts",laboratory_pending:"Lab & Glass",laboratory_in_progress:"Lab & Glass",glass_pending:"Lab & Glass",glass_in_progress:"Lab & Glass",frame_pending:"B-DEPT",frame_in_progress:"B-DEPT",final_qc_pending:"Final QC",qc_failed:"Final QC — failed",qc_passed:"Ready Stock",production_pending:"Ready Stock",production_completed:"Ready Stock",ready_for_packing:"Ready Stock",ready_for_shipment:"Ready Stock",shipped:"Export / Shipped",supplier_return_requested:"Stock Return — requested",return_pending:"Stock Return — pending",returned_to_supplier:"Returned to supplier"};
    return names[status] || scalar(device.current_status);
  }
  function renderActivity(row,children="") {
    const details=visibleDetails(row).map(item=>`<li>${fact(item.label,/^(From|To|Department|Next step|Next department|Destination|Reason|Movement reason|Notes|Original recorded title)$/i.test(item.label)?window.GREENLOOP_DEPT_NAME(item.value):item.value)}</li>`);
    for(const part of (Array.isArray(row.parts)?row.parts:[])) {
      details.push(`<li>${fact("Part",[scalar(part.name),number(part.quantity)===null ? "" : "× "+part.quantity,number(part.unit_cost)===null ? "Price not recorded" : money(part.unit_cost)+" / part"].filter(Boolean).join(" · "))}</li>`);
    }
    if(number(row.duration_seconds)!==null)details.push(`<li>${fact(row.duration_label || "Recorded time",duration(row.duration_seconds))}</li>`);
    return `<li class="history-activity-record${row.report_correction===true||row.stage==="correction"?" is-report-correction":""}" data-record-id="${escapeHtml(row.id)}"><h4>${safe(window.GREENLOOP_DEPT_NAME(row.display_title || row.title || stages[row.stage] || row.stage))}</h4><p>${safe(journeyMoment(row.occurred_at))}${row.same_time ? ' · <span class="history-same-time">Same time</span>' : ""} · ${fact(window.GREENLOOP_STOCK_JOURNEY.actorLabel(row),row.actor)}${scalar(row.status) ? " · "+fact(row.automatic_direct_bdept?"Original system status":"Status",label(row.status)) : ""}${scalar(row.job_number) ? " · "+fact("Job",row.job_number) : ""}</p>${details.length ? `<ul class="history-bullets">${details.join("")}</ul>` : ""}${children}</li>`;
  }
  function renderPhoneHistory(items) {
    const journey = window.GREENLOOP_STOCK_JOURNEY;
    if (!items.length) return items;

    const panel = document.createElement("section");
    panel.className = "history-phone";
    panel.setAttribute("aria-labelledby","phone-history-title");
    panel.innerHTML = `<h3 id="phone-history-title">Phone History</h3>
      <div class="history-phone-scroll" role="region" aria-label="Phone History records" tabindex="0">
        <table data-no-table-filters data-preserve-table-layout data-no-serial>
          <thead><tr><th scope="col">S.No</th><th scope="col">Date &amp; Time · UAE</th><th scope="col">Stage</th>
            <th scope="col">Action</th><th scope="col">Recorded by</th><th scope="col">Result</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
      <div class="history-bulk-pager" ${items.length<=50 ? 'hidden' : ''}>
        <button type="button" class="secondary-button" data-phone-previous data-search-read-only>Previous</button>
        <span aria-live="polite"></span>
        <button type="button" class="secondary-button" data-phone-next data-search-read-only>Next</button>
      </div>`;
    const previous = panel.querySelector("[data-phone-previous]");
    const next = panel.querySelector("[data-phone-next]");
    const scroll = panel.querySelector(".history-phone-scroll");
    let offset = 0;

    function showPage() {
      const end = Math.min(offset+50,items.length);
      scroll.querySelector("tbody").innerHTML = items.slice(offset,end).map((entry,index)=>{
        const {row,records,correction,damage} = entry;
        const changes = correction?.changes.map(change=>
          `<li>${fact(change.field,(scalar(change.old)||missing)+" → "+(scalar(change.new)||missing))}${change.section ? " · "+safe(change.section) : ""}</li>`).join("") || "";
        const extra = [
          changes,
          correction?.reason && `<li>${fact("Reason",correction.reason)}</li>`,
          damage?.reason && `<li>${fact("Damage reason",damage.reason)}</li>`,
          damage?.damaged_by && `<li>${fact("Damaged by",damage.damaged_by)}</li>`,
          damage?.quantity!=null && `<li>${fact("Quantity",damage.quantity)}</li>`
        ].filter(Boolean).join("");
        const details = records.length || extra
          ? `<details><summary>View details</summary>${extra ? "<ul class=history-bullets>"+extra+"</ul>" : ""}${records.length ? '<ol class="history-activity-list">'+records.map(record=>renderActivity(record)).join("")+"</ol>" : ""}</details>` : "";
        const role = journey.actorLabel(row);
        const by = role==="By" ? safe(row.actor) : fact(role,row.actor);
        return `<tr data-tone="${escapeHtml(entry.tone || "")}"><td>${offset+index+1}</td>
          <td>${safe(journeyMoment(row.occurred_at))}${entry.sameTime ? '<small class="history-same-time">Same time</small>' : ""}</td>
          <td>${safe(entry.stage)}</td><td><strong>${safe(entry.name)}</strong>${details}</td><td>${by}</td>
          <td>${entry.result ? safe(entry.result) : "—"}</td></tr>`;
      }).join("");
      previous.disabled = offset===0;
      next.disabled = end===items.length;
      panel.querySelector("[aria-live]").textContent = `${offset+1}–${end} of ${items.length}`;
      scroll.scrollTop = 0;
    }
    previous.addEventListener("click",()=>{offset-=50;showPage();});
    next.addEventListener("click",()=>{offset+=50;showPage();});
    showPage();
    body.append(panel);
    return items;
  }

  function renderRmaHistory(rows) {
    if (!rows.length) return "";
    const entries=rows.map(row=>{
      const box=field(row,"Box number");
      const reason=field(row,"Reason");
      return `<li><strong>${safe(row.title)}</strong> · ${safe(journeyMoment(row.occurred_at))}${row.same_time ? ' · <span class="history-same-time">Same time</span>' : ""} · ${fact("By",row.actor)}${box ? " · "+fact("Box",box) : ""}${reason ? " · "+fact("Reason",reason) : ""}</li>`;
    });
    return `<section class="history-rma" aria-labelledby="history-rma-title"><h3 id="history-rma-title">RMA History</h3><ul class="history-bullets">${entries.join("")}</ul></section>`;
  }
  function renderBasicTable(device,rows,hasRma) {
    const names=Boolean(window.GREENLOOP_CAN_VIEW_PARTNER_NAMES);
    const receipt=[...rows].reverse().find(row=>row.stage==="stock_received") || {};
    const supplierCode=GREENLOOP_RECEIPTS.label("imei_search",device.imei_1,(device.imei_1 ? scalar(device.supplier_code) : field(receipt,"Supplier code","Supplier"))||scalar(device.supplier_code)||field(receipt,"Supplier code","Supplier"),null,null);
    const supplierName=names ? scalar(device.supplier_name) || field(receipt,"Supplier name") : "";
    const storage=number(device.storage_gb)===null ? "" : `${device.storage_gb} GB`;
    const bh=(value,unavailable)=>unavailable===true?'Not available':number(value)===null?missing:value+'%';
    const finalBh=bh(device.final_battery_health,device.final_battery_health_unavailable);
    const values=[
      ["Model",[device.brand,device.model].map(scalar).filter(Boolean).join(" · ")],["Color",device.color],
      ["GB",storage],["Supplier",supplierName || supplierCode],
      ...(device.imei_1 || device.imei_2 ? [["IMEI 1",device.imei_1],["IMEI 2",device.imei_2]]
        : [["Device number",device.device_number]]),
      ["Serial number",device.serial_number],["Supplier code",supplierCode],
      ["Stock/Batch No",field(receipt,"Receipt","Batch")],["Invoice No",field(receipt,"Invoice")],["Stock received",receipt.occurred_at ? journeyMoment(receipt.occurred_at) : ""]
    ];
    const stage = currentStage(device);
    const currentLocation = scalar(device.current_status).toLowerCase() === "returned_to_supplier"
      ? "Returned to Supplier"
      : stage.toLowerCase() === "lab & glass issuance" ? stage : place(device.current_location);
    values.push(["Current location", stage ? place(stage) : currentLocation]);
    values.push(['Initial BH',bh(device.initial_battery_health,device.initial_battery_health_unavailable)],['Final BH',finalBh],['Supplier Grade',device.supplier_grade],['GL Grade',device.gl_grade],['Final Grade',device.final_grade]);
    if(scalar(device.region))values.push(["Phone region",device.region]);
    const specifications=[["Model",device.model],["GB",storage],["Grade",device.final_grade],["Final BH",finalBh],["Stock Channel",device.stock_channel]];
    const specs=specifications.map(([name,value])=>`<div><dt>${escapeHtml(name)}</dt><dd>${safe(value)}</dd></div>`).join("");
    const cells=values.map(([name,value],index)=>`<th scope="row">${escapeHtml(name)}</th><td${index===values.length-1 && values.length%2 ? ' colspan="3"' : ""}${name==='Serial number'&&value?' data-gl-copy-identifier':''}>${safe(value)}</td>`);
    const esimEvidence=window.GREENLOOP_ESIM_ONLY_EVIDENCE?.(device);
    const likelyEsim=esimEvidence==="sales_region";
    const esimBadge=esimEvidence ? `<span class="journey-badge history-esim-badge"${likelyEsim ? ' title="Based on saved sales region"' : ""}>${likelyEsim ? "Likely eSIM-only" : "eSIM-only"}</span>` : "";
    const rmaBadge=hasRma ? '<span class="journey-badge history-rma-badge">RMA</span>' : "";
    header.innerHTML=`<div class="history-basic-heading"><h2 id="history-device-name">Device details</h2>${badge(stage)}<dl class="history-device-specs" aria-label="Phone specifications">${specs}</dl>${rmaBadge}${esimBadge}</div><table class="history-basic-table"><caption class="history-sr-only">Basic phone and supplier details</caption><tbody>${cells.reduce((html,cell,index)=>html+(index%2===0 ? "<tr>" : "")+cell+(index%2===1 || index===cells.length-1 ? "</tr>" : ""),"")}</tbody></table>`;
  }
  function renderReplacementHistory(data) {
    if(data.replacement_history_unavailable)return '<p class="history-replacement-warning" role="status">Replacement history could not be loaded. Refresh to check the old/new IMEI link.</p>';
    const links=data.replacement_history?.rows;
    if(!Array.isArray(links)||!links.length)return '';
    return `<section class="history-replacements" aria-label="Replacement history"><h3>Return / Replacement History</h3>${links.map(link=>{
      const old=scalar(link.old_imei),incoming=scalar(link.new_imei);
      const batch=window.GREENLOOP_BATCH_LABEL?.(link.batch_number,{batch_number:link.batch_number,receipt_quantity:link.receipt_quantity})||scalar(link.batch_number);
      const message=scalar(data.device?.imei_1)===incoming?'This phone was received as a replacement for the returned IMEI below.':'This returned phone was replaced by the new IMEI below.';
      return `<article class="history-replacement-pair"><p class="history-replacement-explanation">${escapeHtml(message)}</p><div class="history-replacement-identities"><div class="history-replacement-old"><span>Returned IMEI</span><strong${old?' data-gl-copy-identifier':''}>${escapeHtml(old||missing)}</strong></div><span class="history-replacement-arrow" aria-label="replaced by">→</span><div class="history-replacement-new"><span>Replacement IMEI</span><strong data-gl-copy-identifier>${escapeHtml(incoming)}</strong></div></div><p class="history-replacement-meta">${[batch,scalar(link.invoice_number),scalar(link.supplier_code)].filter(Boolean).map(escapeHtml).join(' · ')}</p><p class="history-replacement-meta">${escapeHtml([scalar(link.model),link.storage_gb?link.storage_gb+' GB':'',scalar(link.color)].filter(Boolean).join(' · '))} · Received: ${escapeHtml(journeyMoment(link.received_at))} · ${link.entered?'Entered in IMEI Entry':'Awaiting IMEI Entry'}</p></article>`;
    }).join('')}</section>`;
  }
  function renderTechnicianHistory(periods) {
    if (!Array.isArray(periods) || !periods.length) return "";
    const rows = periods.map((period, index) => {
      const start = safe(journeyMoment(period.started_at));
      const end = period.running === true ? "Timer running" : safe(journeyMoment(period.stopped_at));
      const elapsed = safe(duration(period.elapsed_seconds));
      return `<tr><td>${index + 1}</td><td>${safe(period.technician)}</td><td>${start}</td><td>${end}</td><td>${elapsed}</td></tr>`;
    }).join("");
    return `<section class="history-technician" aria-labelledby="history-technician-title">
      <h3 id="history-technician-title">Technician History</h3>
      <p>Timer duration includes waiting time.</p>
      <div class="history-technician-scroll" role="region" aria-labelledby="history-technician-title" tabindex="0">
        <table data-no-table-filters data-preserve-table-layout>
          <thead><tr><th scope="col">S.No</th><th scope="col">Technician</th><th scope="col">Started · UAE</th><th scope="col">Ended · UAE</th><th scope="col">Duration</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;
  }
  function renderDamageDetails(rows) {
    if (!Array.isArray(rows) || !rows.length) return;
    const section = document.createElement("section");
    section.className = "history-technician history-damage";
    section.setAttribute("aria-labelledby", "history-damage-title");
    section.innerHTML = `<h3 id="history-damage-title">Damage Details</h3>
      <div class="history-technician-scroll" role="region" aria-label="Recorded damage" tabindex="0">
        <table data-no-table-filters data-preserve-table-layout>
          <thead><tr><th scope="col">S.No</th><th scope="col">Damage / Part</th><th scope="col">Qty</th><th scope="col">Source / Status</th><th scope="col">Reason</th><th scope="col">Staff</th><th scope="col">Date &amp; Time · UAE</th></tr></thead>
          <tbody></tbody>
        </table>
      </div>
      <div class="history-bulk-pager"${rows.length <= 50 ? ' hidden' : ''}>
        <button type="button" class="secondary-button" data-damage-prev data-search-read-only>Previous</button>
        <span aria-live="polite"></span>
        <button type="button" class="secondary-button" data-damage-next data-search-read-only>Next</button>
      </div>`;
    const tableBody = section.querySelector("tbody");
    const previous = section.querySelector("[data-damage-prev]");
    const next = section.querySelector("[data-damage-next]");
    const range = section.querySelector("[aria-live]");
    let offset = 0;

    function showPage() {
      const end = Math.min(offset + 50, rows.length);
      tableBody.innerHTML = rows.slice(offset, end).map((row, index) => `<tr>
        <td>${offset + index + 1}</td><td>${safe(row.detail)}</td><td>${safe(row.quantity)}</td>
        <td>${safe(row.source)}<small>${safe(row.status)}</small></td><td>${safe(row.reason)}</td>
        <td>${row.damaged_by ? fact("Damaged by", row.damaged_by) + "<br>" : ""}${fact("Recorded by", row.recorded_by)}</td>
        <td>${safe(journeyMoment(row.occurred_at))}</td></tr>`).join("");
      previous.disabled = offset === 0;
      next.disabled = end === rows.length;
      range.textContent = `${offset + 1}–${end} of ${rows.length}`;
      section.querySelector(".history-technician-scroll").scrollTop = 0;
    }
    previous.addEventListener("click", () => { offset -= 50; showPage(); });
    next.addEventListener("click", () => { offset += 50; showPage(); });
    showPage();
    body.prepend(section);
  }

  function renderHistory(data) {
    const rows=window.GREENLOOP_STOCK_JOURNEY.activity(data.rows);
    const ipad = serialOnlyIpad(data.device || {});
    const visibleRows=rows.map(row=>({...row,details:visibleDetails(row),
      display_title:ipad && row.stage==="imei_entry" ? "Serial number entered" : row.display_title}));
    const rmaRows=visibleRows.filter(row=>row.rma_event);
    renderBasicTable(data.device || {},rows,rmaRows.length>0);
    const journey=window.GREENLOOP_STOCK_JOURNEY;
    const timeline=window.GREENLOOP_IMEI_PHONE_HISTORY.build(visibleRows,data,journey);
    const pendingRecords=new Set(timeline.filter(entry=>entry.direction==="send" && entry.result==="Receipt pending")
      .flatMap(entry=>entry.records.map(record=>record.id)));
    const compact=journey.render(visibleRows,{
      stepTitle:group=>ipad && group.key==="imei_entry" ? "Serial number entered" : group.key==="final_qc" && group.anchors.length &&
        group.anchors.every(record=>pendingRecords.has(record.id)) ? "Sent to Final QC · Receipt pending" : "",
      escape:escapeHtml,date:journeyMoment,currentStage:currentStage(data.device || {}),
      money:value=>number(value)===null ? missing : number(value).toLocaleString("en-GB",{minimumFractionDigits:2,maximumFractionDigits:2})
    });
    body.innerHTML=renderRmaHistory(rmaRows)+(data.chaman_summary?.sent?'<section class="history-chaman-summary"><h3>Chaman Shop transfers</h3><p>'+escapeHtml('Sent: '+data.chaman_summary.sent+' · Received back at Greenloop: '+data.chaman_summary.returned+' · Outside Greenloop: '+data.chaman_summary.outside_greenloop)+'</p><p>Every dispatch, receiving and return is recorded in the journey below.</p></section>':'')+renderReplacementHistory(data)+renderTechnicianHistory(data.technician_history)+window.GREENLOOP_IMEI_CORRECTIONS.render(data.report_corrections,data.device?.imei_1)+(rows.length ? compact : timeline.length ? "" : '<p class="history-missing">No history has been recorded for this phone.</p>');
    renderPhoneHistory(timeline);
    renderDamageDetails(data.damage_details);
    count.textContent="Oldest → newest · UAE date & time · Same time = no separate clock sequence recorded";
    const totals=data.summary || {};
    const unpriced=number(totals.unpriced_manual_part_quantity) || 0;
    summary.innerHTML=unpriced>0
      ? `<span>${fact("Total cost","Incomplete — part prices missing")}</span><span>${fact("Recorded amount",money(totals.recorded_total_cost))}</span><span class="history-missing">${escapeHtml(unpriced)} manual part${unpriced===1 ? " has" : "s have"} no recorded price and ${unpriced===1 ? "is" : "are"} excluded from the recorded amount.</span>`
      : `<span>${fact("Total recorded cost",money(totals.recorded_total_cost))}</span>`;
    result.hidden=false;
    window.GREENLOOP_LAB_DELAY?.mountHistory(body,data.device?.imei_1||data.device?.device_number,"imei_search");
  }

  function setMessage(text = "") { message.textContent = text; message.classList.toggle("is-visible", Boolean(text)); }
  function setSubmitting(busy) { searchButton.disabled = busy; searchButton.textContent = busy ? "Searching..." : "Search"; form.setAttribute("aria-busy", String(busy)); }
  function setMenu(open) { sidebar.classList.toggle("is-open", open); backdrop.hidden = !open; document.body.classList.toggle("menu-open", open); }
  function showToast(text) { clearTimeout(toastTimer); toast.textContent = text; toast.hidden = false; toast.classList.add("is-visible"); toastTimer = setTimeout(() => { toast.hidden = true; toast.classList.remove("is-visible"); }, 3400); }
  function withTimeout(promise) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("History is taking too long to load. Please search again.")), 25000); })]).finally(() => clearTimeout(timer));
  }
  const historyAnchor=document.createComment("Phone history home");result.before(historyAnchor);
  let historyDialog,popupVersion=0,bulkVersion=0;
  function restoreHistoryHome(){if(!result.closest('.history-dialog-body'))return;popupVersion++;result.hidden=true;historyAnchor.after(result);document.body.classList.remove('history-dialog-open');}
  function closeHistoryPopup(){if(historyDialog?.open){historyDialog.close();restoreHistoryHome();}}
  function historyPopup(){
    if(historyDialog)return historyDialog;
    historyDialog=document.createElement('dialog');historyDialog.id='imei-history-dialog';historyDialog.className='imei-history-dialog history-content';historyDialog.setAttribute('aria-labelledby','imei-history-dialog-title');
    historyDialog.innerHTML='<header class="history-dialog-heading"><h2 id="imei-history-dialog-title">Phone history</h2><button type="button" class="secondary-button" data-history-close data-search-read-only data-capability="view" data-capability-page="imei_search">Close</button></header><p class="history-dialog-status" role="status" aria-live="polite"></p><div class="history-dialog-body"></div>';
    historyDialog.querySelector('[data-history-close]').addEventListener('click',closeHistoryPopup);
    historyDialog.addEventListener('close',()=>{if(!historyDialog.open)restoreHistoryHome();});
    document.body.append(historyDialog);return historyDialog;
  }
  async function openDevice(item,{popup=false}={}) {
    if(!allowed)return;
    if(!popup){boxHistory.reset();closeRelated();}
    const identifier=scalar(item.imei_1 || item.serial_number || item.identifier || item.device_number);
    if(!identifier)return;
    window.GREENLOOP_IMEI_CORRECTIONS.clear();searchWidget?.close();
    let modal,status,popupToken;
    if(popup){
      modal=historyPopup();popupToken=++popupVersion;modal.querySelector('h2').textContent='Phone history · '+identifier;
      status=modal.querySelector('[role="status"]');status.textContent='Loading phone history…';modal.querySelector('.history-dialog-body').append(result);
      result.hidden=true;if(!modal.open)modal.showModal();document.body.classList.add('history-dialog-open');
    }else{closeHistoryPopup();query.value=identifier;bulkVersion++;bulkSearchResult?.remove();result.hidden=true;receiptResult.hidden=true;setMessage();setSubmitting(true);}
    const version=++searchVersion;
    const current=()=>version===searchVersion&&(!popup||popupToken===popupVersion&&modal.open);
    const report=text=>{if(popup)status.textContent=text;else setMessage(text);};
    try {
      const response=await withTimeout(getClient().rpc("get_imei_activity_journey_v1",{p_imei:identifier}));
      if(!current())return;
      if(response.error)throw response.error;
      const raw=response.data;
      const history=Array.isArray(raw)?raw[0]?.get_imei_activity_journey_v1 || raw[0]:raw;
      if(!history?.found){report("This device is no longer available. Search again.");return;}
      if (!history.device?.imei_1 && history.device?.serial_number) {
        renderHistory(history);
        if(popup)status.textContent="";
        else window.history.replaceState(null,"",`?q=${encodeURIComponent(identifier)}`);
        return;
      }
      const [receipt,replacement]=await Promise.allSettled([
        GREENLOOP_RECEIPTS.load("imei_search",[history.device?.imei_1]),
        withTimeout(getClient().rpc('get_imei_replacement_history_v1',{p_imei:history.device?.imei_1}))
      ]);
      if(!current())return;
      if(receipt.status==='rejected')throw receipt.reason;
      const pairing=replacement.status==='fulfilled'&&!replacement.value.error?replacement.value.data:null;
      if(pairing?.found===true&&pairing.imei===history.device?.imei_1&&Array.isArray(pairing.rows)&&pairing.rows.every(link=>/^\d{15}$/.test(link.new_imei)&&(!link.old_imei||/^\d{15}$/.test(link.old_imei))))history.replacement_history=pairing;
      else history.replacement_history_unavailable=true;
      renderHistory(history);
      if(popup)status.textContent='';
      else window.history.replaceState(null,"",`?q=${encodeURIComponent(identifier)}`);
    } catch(error) {if(current()){result.hidden=true;report(error.message || "Device history could not be loaded.");}}
    finally {if(!popup&&version===searchVersion)setSubmitting(false);}
  }
  const related = document.querySelector("#imei-related-result");
  const relatedTitle = related.querySelector("[data-related-title]");
  const relatedDetail = related.querySelector("[data-related-detail]");
  const relatedNotice = related.querySelector("[data-related-notice]");
  const relatedList = related.querySelector("[data-related-list]");
  const relatedRows = related.querySelector("[data-related-rows]");
  const relatedPrev = related.querySelector("[data-related-prev]");
  const relatedNext = related.querySelector("[data-related-next]");
  const relatedRange = related.querySelector("[data-related-range]");
  const resultTypes = {device:"Phone",receipt:"Stock / Invoice",box:"Box / Export",rma_case:"RMA case",
    rma_receipt:"RMA receipt",technician:"Technician",part:"Part",service:"Service"};
  let relatedSelection,relatedRequest,relatedReport;

  function visibleSearch() {
    return allowed && window.GREENLOOP_CAN_SEARCH!==false &&
      window.GREENLOOP_CAN?.("view","imei_search")===true && window.GREENLOOP_CAN?.("search","imei_search")===true;
  }
  async function universalRead(name,args,signal) {
    if(!visibleSearch())throw Error("IMEI Search permission is required.");
    const response=await getClient().rpc(name,args,{signal});
    if(response.error){
      if(["PGRST202","42883"].includes(response.error.code))throw Error("Install the Universal IMEI Search update to search these records.");
      if(response.error.code==="57014")throw Error("Search took too long. Press Search to try again.");
      throw response.error;
    }
    return response.data;
  }
  const searchSources = {
    box: ["box"], phone: ["device"], stock: ["receipt"],
    work: ["technician","part","service"], rma: ["rma_case","rma_receipt"]
  };
  const suggestionPageSize = 12;
  let suggestionSearch;
  const suggestionKey = item => item.kind + ":" + item.id;

  async function sourcePage(term,source,offset,signal) {
    const data=await universalRead("search_greenloop_universal_v1",{p_query:term,p_offset:offset,p_source:source},signal);
    if(data?.source!==source||!Array.isArray(data.items)||data.items.length>suggestionPageSize||
      typeof data.has_more!=="boolean"||data.has_more&&data.next_offset!==offset+suggestionPageSize||
      data.items.some(item=>!searchSources[source].includes(item?.kind)||typeof item.id!=="string"||
        typeof item.title!=="string"||!item.title||typeof item.matched_field!=="string"||
        !Number.isInteger(item.match_rank)||item.match_rank<0||item.match_rank>3||
        !Number.isSafeInteger(item.kind_rank)||item.kind_rank<1)){
      throw Error("The search results could not be verified.");
    }
    return data;
  }
  function orderedSuggestions(search) {
    const items=search.sources.flatMap(source=>source.items).filter(item=>!search.shown.has(suggestionKey(item)));
    return items.sort((a,b)=>a.match_rank-b.match_rank||a.kind_rank-b.kind_rank||
      a.kind.localeCompare(b.kind)||a.title.localeCompare(b.title)||a.id.localeCompare(b.id));
  }
  async function lookupRecords(term,offset,signal,progress) {
    if(offset===0){
      suggestionSearch={
        term,offset:0,shown:new Set(),
        sources:Object.keys(searchSources).map(name=>({name,next:0,items:[],error:null}))
      };
    }
    const search=suggestionSearch;
    if(search?.term!==term||search.offset!==offset)throw Error("Search again to load the current matches.");
    const current=()=>suggestionSearch===search&&!signal.aborted&&visibleSearch();
    const queue=search.sources.filter(source=>source.next!==null&&source.items.length<suggestionPageSize&&!source.error);
    async function loadSources() {
      while(queue.length&&current()){
        const source=queue.shift();
        try{
          const data=await sourcePage(term,source.name,source.next,signal);
          if(!current())return;
          const keys=new Set(source.items.map(suggestionKey));
          for(const item of data.items){
            const key=suggestionKey(item);
            if(!keys.has(key)&&!search.shown.has(key)){source.items.push(item);keys.add(key);}
          }
          source.next=data.has_more?data.next_offset:null;
        }catch(error){
          if(!current())return;
          source.error=error;
        }
        const items=orderedSuggestions(search).slice(0,suggestionPageSize);
        if(items.length)progress?.(items);
      }
    }
    // Two in-flight source reads keep results responsive without flooding the API on each edit.
    await Promise.all([loadSources(),loadSources()]);
    if(!current())return;
    const errors=search.sources.filter(source=>source.error);
    if(errors.length===search.sources.length)throw errors[0].error;
    const items=orderedSuggestions(search).slice(0,suggestionPageSize);
    for(const item of items)search.shown.add(suggestionKey(item));
    for(const source of search.sources)source.items=source.items.filter(item=>!search.shown.has(suggestionKey(item)));
    const hasMore=search.sources.some(source=>source.items.length||source.next!==null&&!source.error);
    search.offset=offset+suggestionPageSize;
    return {items,has_more:hasMore,next_offset:hasMore?search.offset:null,
      exact_match:offset===0&&!hasMore&&!errors.length&&items.length===1&&items[0].match_rank===0,
      notice:errors.length?"Some records could not be searched. Press Search to retry.":""};
  }
  function describeRecord(item) {
    if(!item.matched_field)return window.GREENLOOP_RECORD_SEARCH.describe(item);
    return {title:item.title,meta:resultTypes[item.kind]+" · Matched "+item.matched_field,detail:item.detail};
  }
  function closeRelated() {
    relatedRequest?.abort();
    relatedRequest=relatedReport=relatedSelection=null;
    related.hidden=true;
    relatedTitle.textContent=relatedDetail.textContent=relatedNotice.textContent=relatedRange.textContent="";
    relatedList.hidden=true;
    relatedRows.replaceChildren();
    relatedPrev.disabled=relatedNext.disabled=true;
  }
  async function loadRelated(offset=0) {
    const selected=relatedSelection;
    if(!selected||!visibleSearch())return;
    const snapshot=offset===0?null:relatedReport?.snapshot;
    if(offset>0&&!snapshot)return;
    const request=new AbortController();
    relatedRequest?.abort();
    relatedRequest=request;
    const keep=()=>relatedRequest===request&&relatedSelection===selected&&visibleSearch();
    relatedNotice.textContent="Loading matching phones…";
    relatedList.hidden=true;
    relatedRows.replaceChildren();
    relatedRange.textContent="";
    relatedPrev.disabled=relatedNext.disabled=true;
    try{
      const data=await universalRead("get_universal_imei_matches_v1",
        {p_kind:selected.kind,p_key:selected.id,p_offset:offset,p_expected:snapshot},request.signal);
      if(!keep())return;
      if(!data||data.kind!==selected.kind||data.key!==selected.id||data.offset!==offset||
        !Number.isSafeInteger(data.total)||data.total<0||!/^[0-9a-f]{32}$/.test(data.snapshot)||
        snapshot&&data.snapshot!==snapshot||!Array.isArray(data.rows)||
        data.rows.length!==Math.min(50,Math.max(0,data.total-offset))||
        data.rows.some(row=>!row||!scalar(row.imei||row.serial_number||row.device_number))||
        new Set(data.rows.map(row=>row.id)).size!==data.rows.length){
        throw Error("The related records could not be verified. Search again.");
      }
      relatedReport=data;
      relatedTitle.textContent=data.title;
      relatedDetail.textContent=data.detail||resultTypes[selected.kind];
      const buttons=data.rows.map(row=>{
        const button=document.createElement("button");
        button.type="button";
        button.className="related-phone-row";
        button.setAttribute("aria-haspopup","dialog");
        button.dataset.searchReadOnly="";
        button.dataset.capability="search";
        button.dataset.capabilityPage="imei_search";
        const title=document.createElement("strong");
        title.textContent=row.imei||row.serial_number||row.device_number;
        if(row.imei)title.setAttribute("data-gl-copy-identifier","");
        const values=[
          scalar(row.model)||missing,
          row.storage_gb==null?missing:row.storage_gb+" GB",
          scalar(row.color)||missing,
          row.stage?label(row.stage):missing
        ];
        const fields=document.createElement("span");
        fields.className="related-phone-fields";
        fields.append(...values.map(value=>{
          const cell=document.createElement("span");
          cell.textContent=value;
          return cell;
        }));
        const arrow=document.createElement("span");
        arrow.className="related-phone-arrow";
        arrow.setAttribute("aria-hidden","true");
        arrow.textContent="›";
        button.setAttribute("aria-label",[
          "Open phone history for "+title.textContent,"Model "+values[0],
          "Storage "+values[1],"Color "+values[2],"Current Stage "+values[3]
        ].join(", "));
        button.append(title,fields,arrow);
        button.addEventListener("click",event=>{
          if(relatedReport!==data||relatedSelection!==selected||!button.isConnected||!visibleSearch())return;
          const selection=window.getSelection();
          if(event.detail&&row.imei&&title.contains(event.target)&&selection&&!selection.isCollapsed&&
            title.contains(selection.anchorNode)&&title.contains(selection.focusNode))return;
          void openDevice({imei_1:row.imei,serial_number:row.serial_number,device_number:row.device_number},{popup:true});
        });
        return button;
      });
      relatedRows.replaceChildren(...buttons);
      relatedList.hidden=!buttons.length;
      relatedNotice.textContent=data.total?"":"No phone records are available for this result.";
      relatedRange.textContent=data.total?(offset+1)+"–"+Math.min(offset+50,data.total)+" of "+data.total:"";
      relatedPrev.disabled=offset===0;
      relatedNext.disabled=offset+50>=data.total;
    }catch(error){
      if(keep()){
        relatedReport=null;
        relatedNotice.textContent=error.message||"Related records could not load. Search again.";
      }
    }finally{
      if(relatedRequest===request)relatedRequest=null;
    }
  }
  function openRelated(item) {
    if(!visibleSearch())return;
    closeRelated();
    ++searchVersion;
    ++bulkVersion;
    boxHistory.reset();
    closeHistoryPopup();
    bulkSearchResult?.remove();
    result.hidden=receiptResult.hidden=true;
    window.GREENLOOP_IMEI_CORRECTIONS.clear();
    setSubmitting(false);
    setMessage();
    relatedSelection=item;
    relatedTitle.textContent=item.title;
    relatedDetail.textContent=resultTypes[item.kind];
    related.hidden=false;
    relatedTitle.focus();
    void loadRelated();
  }
  function selectRecord(item) {
    if(item.kind==="box"){openBox(item);return;}
    if(item.kind==="receipt"){openReceipt(item);return;}
    if(item.kind==="device"||item.kind==="rma_case"&&item.imei_1){openDevice(item);return;}
    openRelated(item);
  }
  relatedPrev.addEventListener("click",()=>{if(relatedReport?.offset)void loadRelated(relatedReport.offset-50);});
  relatedNext.addEventListener("click",()=>{if(relatedReport&&relatedReport.offset+50<relatedReport.total)void loadRelated(relatedReport.offset+50);});

  function receiptButtons() {
    const container=receiptResult.querySelector(".history-receipt-devices");
    container.replaceChildren();
    receiptItems.forEach(item=>{
      const info=window.GREENLOOP_RECORD_SEARCH.describe(item);
      const button=document.createElement("button");button.type="button";button.className="history-receipt-device";button.dataset.searchReadOnly="true";
      const title=document.createElement("strong");title.textContent=info.title;
      const detail=document.createElement("small");detail.textContent=info.meta;
      button.append(title,detail);button.addEventListener("click",()=>openDevice(item));container.append(button);
    });
    if(!receiptItems.length)container.textContent="No phones have been entered for this stock receipt yet.";
  }
  async function openReceipt(item,append=false) {
    if(!allowed)return;
    closeRelated();boxHistory.reset();searchWidget?.close();const version=++searchVersion;
    if(!append){receiptId=item.id;receiptOffset=0;receiptItems=[];result.hidden=true;receiptResult.hidden=true;query.value=item.invoice_number || item.identifier || "";}
    setMessage();setSubmitting(true);
    try {
      const data=await window.GREENLOOP_RECORD_SEARCH.rpc("get_search_receipt_returns_v1",{p_receipt_id:receiptId,p_offset:receiptOffset,p_limit:25});
      if(version!==searchVersion)return;
      if(!data.found){setMessage("This stock receipt is no longer available.");return;}
      const receipt=data.receipt || {};
      if(!Number.isSafeInteger(receipt.returned_quantity)||receipt.returned_quantity<0)throw new Error("Returned phone count could not be verified. Refresh and try again.");
      if(!append){
        query.value=receipt.invoice_number || receipt.batch_number || query.value;
        const values=[["Invoice",receipt.invoice_number],["Stock/Batch No",receipt.batch_number],["Stock received",moment(receipt.received_at)],
          ["Received by",receipt.received_by],["Supplier code",GREENLOOP_SUPPLIER_RECEIPT_LABEL(receipt.supplier_code,receipt.planned_quantity,null)],
          ...(window.GREENLOOP_CAN_VIEW_PARTNER_NAMES?[["Supplier",receipt.supplier_name]]:[]),
          ["Quantity received",receipt.planned_quantity],["Phones entered",receipt.entered_quantity],["Phones returned",receipt.returned_quantity],["Stock channel",receipt.stock_channel]];
        receiptResult.innerHTML='<h2>Stock received details</h2><dl>'+values.map(([name,value])=>'<div><dt>'+escapeHtml(name)+'</dt><dd>'+safe(value)+'</dd></div>').join('')+'</dl><h3>Phones in this receipt</h3><div class="history-receipt-devices"></div><button type="button" class="secondary-button" data-search-read-only data-receipt-more hidden>Show more phones</button>';
        receiptResult.querySelector('[data-receipt-more]').addEventListener('click',()=>openReceipt({id:receiptId},true));
      }
      receiptItems.push(...(Array.isArray(data.items)?data.items:[]));receiptOffset=data.next_offset ?? receiptItems.length;
      receiptButtons();receiptResult.querySelector('[data-receipt-more]').hidden=!data.has_more;
      window.GREENLOOP_STOCK?.mount(receiptResult,[receipt]);
      receiptResult.hidden=false;
      window.history.replaceState(null,"",`?receipt=${encodeURIComponent(receiptId)}`);
    } catch(error){if(version===searchVersion)setMessage(error.message || "Stock receipt could not be loaded.");}
    finally{if(version===searchVersion)setSubmitting(false);}
  }
  function bulkPhoneType(record) {
    if (record.found !== true) return "-";
    const { esim_only: esim, is_rma: rma } = record;
    if (typeof esim !== "boolean" || typeof rma !== "boolean") return "Not available";
    return [esim ? "e-Sim" : "", rma ? "RMA" : ""].filter(Boolean).join("/") || "-";
  }
  let bulkSearchResult;
  async function bulkSearch(imeis,{isCurrent=()=>true,offset=0}={}){
    const version=++bulkVersion;closeHistoryPopup();closeRelated();searchWidget?.close();result.hidden=true;receiptResult.hidden=true;bulkSearchResult?.remove();
    const panel=document.createElement('section');bulkSearchResult=panel;panel.className='stock-bulk-results';panel.setAttribute('aria-label','Pasted phone results');panel.setAttribute('aria-busy','true');
    const heading=document.createElement('h2');heading.textContent=imeis.length+' pasted IMEIs';panel.append(heading);
    const status=document.createElement('p');status.setAttribute('role','status');status.textContent='Checking current stages…';panel.append(status);form.after(panel);
    const current=()=>version===bulkVersion&&isCurrent()&&panel.isConnected;
    try {
      const response=await withTimeout(getClient().rpc('get_imei_bulk_history_list_v1',{p_imeis:imeis,p_offset:offset,p_limit:50}));
      if(!current())return {loaded:0};if(response.error)throw response.error;
      const data=response.data;
      if(!Array.isArray(data?.rows)||!Number.isInteger(data.total)||data.rows.length>50)throw Error('The pasted phone list could not be verified. Please search again.');
      const wrap=document.createElement('div');wrap.className='history-bulk-scroll';const table=document.createElement('table');table.innerHTML='<thead><tr><th>S.No</th><th>IMEI</th><th>Model</th><th>GB</th><th>Color</th><th>e-Sim/RMA</th><th>Supplier</th><th>Current stage</th><th>Details</th></tr></thead>';const tbody=document.createElement('tbody');table.append(tbody);wrap.append(table);panel.append(wrap);
      let loaded=0;
      data.rows.forEach((record,index)=>{
        const found=record.found===true,tr=document.createElement('tr');
        const fields=found?[offset+index+1,record.searched_imei,record.model||missing,record.storage_gb?window.GREENLOOP_STORAGE?.label(record.storage_gb)||record.storage_gb+' GB':missing,record.color||missing,bulkPhoneType(record),window.GREENLOOP_STOCK?.labelRow(record)||record.supplier_code||missing,place(currentStage(record))]:[offset+index+1,record.searched_imei,'Not found','','',bulkPhoneType(record),'','Not found'];
        fields.forEach(value=>{const td=document.createElement('td');td.textContent=value;tr.append(td);});
        if(found&&record.imei_2===record.searched_imei){const note=document.createElement('small');note.className='history-secondary-imei';note.textContent='IMEI 2 of '+record.imei_1;tr.cells[1].append(note);}
        const td=document.createElement('td');if(found){loaded++;const button=document.createElement('button');button.type='button';button.className='secondary-button';button.textContent='Open history';button.dataset.searchReadOnly='';button.dataset.capability='view';button.dataset.capabilityPage='imei_search';button.addEventListener('click',()=>openDevice(record,{popup:true}));td.append(button);}tr.append(td);tbody.append(tr);
      });
      const end=offset+data.rows.length;status.textContent=data.total?`${offset+1}–${end} of ${data.total} IMEIs`:'No IMEIs to display.';
      if(data.total>50){const pager=document.createElement('div');pager.className='history-bulk-pager';for(const [text,next,disabled]of[['Previous',Math.max(0,offset-50),offset===0],['Next',offset+50,end>=data.total]]){const button=document.createElement('button');button.type='button';button.className='secondary-button';button.textContent=text;button.disabled=disabled;button.dataset.searchReadOnly='';button.dataset.capability='search';button.dataset.capabilityPage='imei_search';button.addEventListener('click',()=>bulkSearch(imeis,{offset:next}));pager.append(button);}panel.append(pager);}
      query.removeAttribute('maxlength');query.value=imeis.join(' ');return {loaded};
    }catch(error){if(current())status.textContent=error.message||'The pasted phone list could not be loaded.';return {loaded:0,issues:[error.message||'Search failed']};}
    finally{if(current())panel.setAttribute('aria-busy','false');}
  }
  window.GREENLOOP_BULK_IMEI?.register({selector:'#imei-query',capability:'search',load:bulkSearch});
  function openBox(box) {
    if(!allowed||!boxApi.allowed())return;
    ++searchVersion;
    ++bulkVersion;
    closeHistoryPopup();
    closeRelated();
    window.GREENLOOP_IMEI_CORRECTIONS.clear();
    searchWidget.close();
    bulkSearchResult?.remove();
    result.hidden=true;
    receiptResult.hidden=true;
    setSubmitting(false);
    setMessage();
    query.value=box.box_number;
    boxHistory.open(box);
  }
  async function search(event) {
    event?.preventDefault();if(!allowed)return;
    const term=query.value.trim();
    if(/^\d{15}$/.test(term)){
      await searchWidget.search({selectExact:true});
      return;
    }
    const pasted=window.GREENLOOP_BULK_IMEI?.list(query.value);if(pasted){await bulkSearch(pasted);return;}
    if(!term){setMessage("Enter a word, number or IMEI to search GreenLoop.");return;}
    await searchWidget.search({selectExact:true});
  }
  async function initialize() {
    if (!config.supabaseUrl || !config.supabaseAnonKey || !window.supabase) { permissionMessage.textContent = "Supabase authentication is not configured."; permissionMessage.hidden = false; return; }
    const { data: sessionData, error } = await getClient().auth.getSession();
    if (error) throw error;
    if (!sessionData?.session) { window.location.replace("index.html"); return; }
    await window.GREENLOOP_ACCESS_READY;
    if (!window.GREENLOOP_PAGE_ACCESS || window.GREENLOOP_PAGE_ACCESS.pageKey !== "imei_search") { permissionMessage.textContent = "Your account does not have IMEI Search permission."; permissionMessage.hidden = false; return; }
    allowed = true; app.hidden = false;
    searchWidget=window.GREENLOOP_RECORD_SEARCH.attach(query,{
      autoExactIdentifier:true,
      selectExactMatch:false,
      onExactIdentifier:value=>openDevice({identifier:value}),
      progressive:true,
      lookup:lookupRecords,
      describe:describeRecord,
      onSelect:selectRecord
    });
    const requestedReceipt=new URLSearchParams(window.location.search).get("receipt");
    if(requestedReceipt){await openReceipt({id:requestedReceipt});return;}
    if (requestedQuery.trim()) {
      const term=requestedQuery.trim();
      query.value=term;
      if(/^box[-\s]/i.test(term)){
        const version=searchVersion;
        query.focus();
        const data=await searchWidget.search({selectExact:false});
        if(version!==searchVersion||query.value!==term)return;
        const exact=data?.items?.find(item=>item.kind==="box"&&item.box_number?.toLowerCase()===term.toLowerCase());
        if(exact)openBox(exact);
        return;
      }
      await search();
    }
    else window.GREENLOOP_SCAN_READY.focus(query,()=>allowed&&window.GREENLOOP_CAN?.('view','imei_search')===true&&window.GREENLOOP_CAN_SEARCH!==false);
  }
  document.addEventListener('click',event=>{const button=event.target.closest('[data-corrections-refresh]');if(!button||button.disabled||!allowed||window.GREENLOOP_CAN?.('view','imei_search')!==true)return;openDevice({identifier:button.dataset.correctionsRefresh},{popup:Boolean(historyDialog?.open)});});
  query.addEventListener("input", () => { suggestionSearch=null;closeRelated();boxHistory.reset(); ++searchVersion;++bulkVersion;closeHistoryPopup();bulkSearchResult?.remove(); setSubmitting(false); result.hidden = true; receiptResult.hidden=true; setMessage(); });
  form.addEventListener("submit", search);
  document.querySelector("#open-menu").addEventListener("click", () => setMenu(true));
  document.querySelector("#close-menu").addEventListener("click", () => setMenu(false));
  backdrop.addEventListener("click", () => setMenu(false));
  for(const name of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])window.addEventListener(name,()=>{suggestionSearch=null;closeRelated();boxHistory.reset();searchVersion++;bulkVersion++;closeHistoryPopup();result.hidden=true;body.replaceChildren();receiptResult.hidden=true;bulkSearchResult?.remove();});
  window.addEventListener("pagehide",closeRelated);
  initialize().catch(error => { permissionMessage.textContent = error.message || "IMEI Search could not be loaded."; permissionMessage.hidden = false; });
})();
