(() => {
  "use strict";

  const permission = "report_lab_qc_handover";
  const canView = () => window.GREENLOOP_CAN?.(permission, "reports") === true;
  const number = new Intl.NumberFormat("en-GB");
  const date = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Dubai"
  });
  const esc = value => String(value ?? "—").replace(/[&<>"']/g, char =>
    ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"})[char]);
  const stages = [
    ["pending_imei", "IMEI / serial entry pending"], ["receiving", "Receiving"],
    ["initial_qc", "Initial QC"], ["issuance", "Initial QC issuance"],
    ["lab", "Lab & Glass"], ["b_dept", "B-DEPT"], ["parts", "Parts pending"],
    ["final_qc", "Final QC"], ["ready", "Ready Stock"], ["box", "Box Entry / Recheck"],
    ["accounts", "Accounts verification"], ["supplier_return_hold", "Supplier return hold"], ["other", "Other recorded stages"]
  ];
  const movementKeys = [
    "original_received", "replacement_received", "separate_rma_received", "total_in",
    "exported", "rma_reexported", "rma_closed_out", "supplier_returned", "chaman_outside", "total_out",
    "company_balance", "regular_balance", "rma_balance", "opening_stock_rma", "active_rma",
    "extra_active_rma", "rma_receipt_quantity", "rma_pending_imei", "rma_receipt_overlap",
    "legacy_rma_received", "supplier_return_pending", "pending_replacement_imei", "pending_batches"
  ];
  const intakeKeys = [
    "stock_received", "new_intake", "pending", "difference", "returned_before_imei", "rma",
    "outside_intake", "reserved_before_imei", "other_stock"
  ];
  const chamanKeys = [
    "sent", "shop_received", "return_sent", "return_received", "out_pending", "shop",
    "return_pending", "outside_greenloop"
  ];
  let mounted;
  const quantity = n => Number.isSafeInteger(n) && n >= 0;
  const fmt = n => number.format(n);
  const signed = (value,direction) => {
    const amount = value * direction;
    return (amount < 0 || Object.is(amount,-0) ? "−" : "+") + fmt(Math.abs(amount));
  };
  const stageCounts = (data,key) => data.stages[key] || {regular:0,rma:0};

  function valid(data, offset) {
    if (data?.version !== "20270101-complete-stock-balance-1" || !Number.isFinite(Date.parse(data.as_of))) return false;
    const {totals, stages:stageData, pending_page:page, intake, chaman, channels} = data;
    if (!totals || !stageData || !page || !intake || !chaman || !Array.isArray(channels)) return false;
    if (!movementKeys.every(key => quantity(totals[key])) ||
        !Number.isSafeInteger(totals.movement_balance) ||
        !intakeKeys.every(key => Number.isSafeInteger(intake[key])) ||
        !chamanKeys.every(key => quantity(chaman[key]))) return false;
    for (const [key,counts] of Object.entries(stageData)) {
      if (!stages.some(([stage]) => stage === key) || !quantity(counts?.regular) || !quantity(counts?.rma)) return false;
    }
    const sumStage = kind => stages.reduce((sum,[key]) => sum + stageCounts(data,key)[kind],0);
    return totals.regular_balance === sumStage("regular") && totals.rma_balance === sumStage("rma")
      && totals.company_balance === totals.regular_balance + totals.rma_balance
      && totals.total_in === totals.original_received + totals.replacement_received + totals.separate_rma_received
      && totals.total_out === totals.exported + totals.rma_reexported + totals.rma_closed_out + totals.supplier_returned + totals.chaman_outside
      && totals.movement_balance === totals.total_in - totals.total_out
      && channels.every(row => typeof row.channel === "string" && quantity(row.receipts) && quantity(row.received))
      && page.offset === offset && page.limit === 50 && page.total === totals.pending_batches
      && Array.isArray(page.rows) && page.rows.length === Math.min(50,Math.max(0,page.total-offset))
      && page.rows.every(row => quantity(row.planned_quantity) && quantity(row.quantity) && row.quantity > 0
        && typeof row.channel === "string" && typeof row.replacement === "boolean");
  }

  function table(title, heads, rows, {footer, stackRows = false} = {}) {
    const id = "csb-" + title.toLowerCase().replaceAll(" ","-");
    const cells = (values, showLabels = false) => values.map((value,i) => "<td>" +
      (showLabels ? '<span class="csb-cell-label" aria-hidden="true">'+esc(heads[i])+'</span>' : "") +
      esc(value) + "</td>").join("");
    const columns = heads.map(name => "<th scope=\"col\">"+esc(name)+"</th>").join("");
    const tableClass = stackRows ? "report-table csb-table csb-batch-table" : "report-table csb-table";
    return '<section class="csb-panel"><h3 id="'+id+'" tabindex="-1">'+esc(title)+'</h3><div class="report-table-wrap">'+
      '<table class="'+tableClass+'" role="table" aria-labelledby="'+id+'" data-no-serial data-no-table-filters data-preserve-table-layout>'+
      '<thead><tr>'+columns+'</tr></thead><tbody>'+
      rows.map(values => "<tr>"+cells(values,stackRows)+"</tr>").join("")+'</tbody>'+
      (footer ? '<tfoot><tr><th scope="row" colspan="'+(heads.length-footer.length+1)+'">'+esc(footer[0])+
        '</th>'+cells(footer.slice(1))+'</tr></tfoot>' : "")+
      '</table></div></section>';
  }

  function goToHeading(heading) {
    heading?.focus({preventScroll:true});
    heading?.scrollIntoView({block:"start", inline:"nearest"});
  }

  function render(state, data) {
    const t = data.totals, p = data.pending_page, intake = data.intake, c = data.chaman;
    const pending = stageCounts(data,"pending_imei");
    const card = (label,value) => '<article><span>'+label+'</span><strong>'+fmt(value)+'</strong></article>';
    const metrics = rows => rows.map(([label,value,direction])=>[label,direction ? signed(value,direction) : fmt(value)]);
    const movement = metrics([
      ["Original Stock Received",t.original_received,1],["Supplier replacements received",t.replacement_received,1],
      ["Separate RMA stock received",t.separate_rma_received,1],["Total stock in",t.total_in],
      ["Customer Export",t.exported,-1],["RMA re-export",t.rma_reexported,-1],["Other completed RMA out",t.rma_closed_out,-1],
      ["Returned to supplier",t.supplier_returned,-1],["Stock outside at Chaman / in transit",t.chaman_outside,-1],
      ["Total stock out",t.total_out]
    ]);
    const stagesTable = stages.map(([key,label])=>{
      const row = stageCounts(data,key);return [label,fmt(row.regular),fmt(row.rma),fmt(row.regular+row.rma)];
    });
    const channelRows = data.channels.map(channel=>[channel.channel,fmt(channel.receipts),fmt(channel.received)]);
    const receiptCount = data.channels.reduce((total,channel) => total + channel.receipts,0);
    const receivedCount = data.channels.reduce((total,channel) => total + channel.received,0);
    const batchRows = p.rows.map((row,i) => [
      fmt(p.offset+i+1),window.GREENLOOP_BATCH_LABEL?.(row.batch_number,{receipt_quantity:row.planned_quantity}) || row.batch_number,
      window.GREENLOOP_SUPPLIER_RECEIPT_LABEL?.(row.supplier_code,row.planned_quantity) || row.supplier_code,
      row.channel,row.replacement ? "Replacement" : "Original",fmt(row.quantity)
    ]);
    state.content.innerHTML =
      '<div class="csb-cards">'+card("Stock in Company",t.company_balance)+card("IMEI / Serial Entry Pending",pending.regular+pending.rma)+
      card("RMA in Company",t.rma_balance)+'</div>'+
      (t.company_balance!==t.movement_balance ? '<p class="csb-warning" role="status">Saved stages and stock movements differ by '+
        fmt(Math.abs(t.company_balance-t.movement_balance))+' pcs. Review the recorded movements and stages below.</p>' : '')+
      '<div class="csb-grid">'+
      table("Stock Movements",["Movement","Pcs"],movement,{footer:["Total stock balance (in − out)",fmt(t.movement_balance)]})+
      table("Current Stock by Stage",["Stage","Normal Stock","RMA","Pcs"],stagesTable,
        {footer:["Total stock in company",fmt(t.regular_balance),fmt(t.rma_balance),fmt(t.company_balance)]})+
      table("Original Stock Intake",["Step","Pcs"],metrics([
        ["Original receipt quantity",intake.stock_received,1],["Normal IMEI intake",intake.new_intake,-1],
        ["IMEI entry pending",intake.pending,-1],["Returned before IMEI entry",intake.returned_before_imei,-1],
        ["Opening stock marked RMA",intake.rma,-1],["Entries outside New Intake",intake.outside_intake,-1],
        ["Reserved for return before entry",intake.reserved_before_imei,-1],
        ["Replacement IMEI entry pending",t.pending_replacement_imei],["Supplier returns pending",t.supplier_return_pending]
      ]),{footer:["Total unexplained intake difference",fmt(intake.other_stock)]})+
      table("RMA",["Step","Pcs"],metrics([
        ["RMA receipt quantity",t.rma_receipt_quantity],["Opening Stock RMA in company",t.opening_stock_rma],
        ["Separate registered RMA in company",t.extra_active_rma],["Total registered RMA in company",t.active_rma],
        ["RMA phones with IMEI entered",t.rma_balance - pending.rma,1],
        ["RMA IMEI entry pending",pending.rma,1]
      ]),{footer:["Total RMA in company",fmt(t.rma_balance)]})+
      table("Chaman Transfers",["Movement / Location","Pcs"],metrics([
        ["Sent to Chaman",c.sent,1],["Received at Chaman",c.shop_received],["At Chaman Shop",c.shop],
        ["Awaiting Chaman receiving",c.out_pending],["Dispatched back from Chaman",c.return_sent],
        ["Received back by Greenloop",c.return_received,-1],["Awaiting Greenloop receiving",c.return_pending]
      ]),{footer:["Total still outside Greenloop",fmt(c.outside_greenloop)]})+
      table("Original Receipts by Stock Channel",["Stock Channel","Receipts","Pcs"],channelRows,
        {footer:["Total original receipts",fmt(receiptCount),fmt(receivedCount)]})+
      '</div><section class="csb-pending">'+
      table("Pending IMEI Entry by Batch",["S.No","Stock / Batch","Supplier","Stock Channel","Receipt Type","Pending"],batchRows,
        {stackRows:true,footer:["Total pending across all batches",fmt(pending.regular)]})+
      (pending.rma ? '<p class="csb-note">'+fmt(pending.rma)+' extra IMEI pending in RMA receipts.</p>' : '')+
      '<div class="csb-pager"><button type="button" class="secondary-button" data-csb-page="previous" data-search-read-only'+
      (p.offset===0?' disabled':'')+'>Previous</button><span>'+ (p.total ? fmt(p.offset+1)+'–'+fmt(p.offset+p.rows.length)+' of '+fmt(p.total)+' batches' : '0 pending batches')+
      '</span><button type="button" class="secondary-button" data-csb-page="next" data-search-read-only'+
      (p.offset+p.rows.length>=p.total?' disabled':'')+'>Next</button></div></section>';
    const pageChanged = state.offset !== p.offset;
    state.offset = p.offset;
    state.rowCount.textContent = date.format(new Date(data.as_of))+" UAE";
    state.jump.querySelector("nav").innerHTML = [...state.content.querySelectorAll(".csb-panel h3")]
      .map(heading => '<a href="#'+heading.id+'">'+esc(heading.textContent)+'</a>').join("");
    state.jump.hidden = false;
    if (pageChanged) goToHeading(state.content.querySelector(".csb-pending h3"));
  }

  async function load(state, offset) {
    if (mounted !== state || !canView()) return;
    state.request?.abort();
    const controller = new AbortController();
    state.request = controller;
    state.refresh.disabled = true;
    state.status.textContent = "Loading stock balance…";
    state.content.querySelectorAll("[data-csb-page]").forEach(button => button.disabled = true);
    const current = () => mounted === state && state.request === controller && !controller.signal.aborted && canView();
    try {
      const {data,error} = await window.GREENLOOP_GET_CLIENT().rpc("get_complete_stock_balance_v1",{p_offset:offset},{signal:controller.signal});
      if (!current()) return;
      if (error) throw error;
      if (!valid(data,offset)) throw Error("The stock balance could not be verified. Select Refresh to try again.");
      if (offset && offset >= data.pending_page.total) return await load(state,0);
      render(state,data);
      state.status.textContent = "";
    } catch (error) {
      if (!current()) return;
      state.content.replaceChildren();
      state.jump.open = false;
      state.jump.hidden = true;
      state.rowCount.textContent = "";
      const timedOut = error.code === "57014" || /statement timeout/i.test(error.message || "");
      state.status.textContent = timedOut
        ? "Stock Balance took too long to load. Select Refresh to try again."
        : error.message || "The stock balance could not load.";
    } finally {
      if (current()) state.refresh.disabled = false;
    }
  }

  function unmount() {
    const state = mounted;
    mounted = null;
    if (!state) return;
    state.request?.abort();
    state.root.remove();
  }

  function mount(host,rowCount) {
    if (mounted?.host === host && mounted.root.isConnected) return;
    unmount();
    if (!canView()) return;
    host.innerHTML = '<section class="csb-report"><div class="csb-toolbar">'+
      '<details class="csb-jump" hidden><summary class="secondary-button">Jump to section</summary><nav aria-label="Stock Balance sections"></nav></details>'+
      '<button type="button" class="secondary-button" data-csb-refresh data-search-read-only>Refresh</button></div>'+
      '<p class="csb-status" role="status" aria-live="polite"></p><div class="csb-content"></div></section>';
    const root = host.querySelector(".csb-report");
    const state = {host,root,rowCount,offset:0,content:root.querySelector(".csb-content"),
      refresh:root.querySelector("[data-csb-refresh]"), status:root.querySelector(".csb-status"),
      jump:root.querySelector(".csb-jump"),request:null};
    mounted = state;
    root.addEventListener("click",event=>{
      const link = event.target.closest(".csb-jump a");
      if (link) {
        event.preventDefault();
        state.jump.open = false;
        goToHeading(state.content.querySelector(link.hash));
        return;
      }
      const button = event.target.closest("button");
      if (!button || button.disabled) return;
      if (button.hasAttribute("data-csb-refresh")) void load(state,state.offset);
      else if (button.dataset.csbPage) void load(state,state.offset+(button.dataset.csbPage==="next"?50:-50));
    });
    void load(state,0);
  }

  for (const event of ["greenloop:office-locked","greenloop:signed-out","greenloop:permissions-changed"]) {
    window.addEventListener(event,unmount);
  }
  window.GREENLOOP_COMPLETE_STOCK_BALANCE = {mount,unmount};
})();
