/* One chronological, read-only view of the saved phone activity. */
(function(root) {
  "use strict";

  const text = value => String(value ?? "").trim();
  const prefix = row => text(row.id).split(":")[0];
  const get = (row, label) => text(row.details?.find(item => text(item.label).toLowerCase() === label.toLowerCase())?.value);
  const stages = {
    receiving: "Receiving", stock_received: "Stock Received", imei_entry: "IMEI Entry",
    initial_qc: "Initial QC", qc_issuance: "Lab & Glass Issuance", laboratory: "Lab & Glass",
    lab: "Lab & Glass", lab_glass: "Lab & Glass", glass: "Lab & Glass", parts: "Parts",
    final_qc: "Final QC", frame: "B-DEPT", b_dept: "B-DEPT", ready_stock: "Ready Stock",
    production: "Ready Stock", stock_return: "Supplier Return", supplier_return: "Supplier Return",
    ready_stock_outcome: "Ready Stock", box_entry: "Box Entry", accounts_pending: "Accounts",
    box_recheck: "Box Re-check", export: "Export", export_history: "Export",
    imei_details: "Device details", device: "Device details", chaman: "Chaman Shop"
  };
  const stageName = value => stages[text(value).toLowerCase().replace(/[\s-]+/g, "_")] || (root.GREENLOOP_DEPT_NAME?.(text(value)) ?? text(value));
  const stageOf = row => stageName(row.history?.stage || get(row,"Department")) ||
    (Object.hasOwn(stages, row.stage) ? stages[row.stage] : "");
  const join = (...values) => values.filter(Boolean).join(" · ");
  const link = (oldValue,newValue) => oldValue && newValue ? oldValue+" → "+newValue : newValue || oldValue;

  function action(row, tiedActions = []) {
    const event = row.history || {};
    const kind = prefix(row);
    const title = text(row.display_title || row.title);
    const stage = stageOf(row);
    const type = event.type;
    const part = get(row,"Part") || text(row.parts?.[0]?.name);
    const from = stageName(get(row,"From"));
    const to = stageName(get(row,"To"));
    const reason = get(row,"Reason");
    const technician = text(event.technician) || get(row,"Technician");
    if (row.serialIpad && (kind==="entry" || type==="stock_batch_serial_received" ||
        kind==="movement" && to==="Receiving" && reason==="Wi-Fi iPad registered by serial number")) {
      return {name:"iPad registered by serial number",stage:"Stock Received",bundle:"serial-entry",primary:kind==="entry"};
    }
    if (kind==="entry" || type==="stock_batch_imei_received") return {name:"IMEI entered",stage:"IMEI Entry",bundle:"entry",primary:true};
    if (kind==="movement" && to==="Receiving" && !from && (/^stock batch imei received$/i.test(reason) || tiedActions.includes("entry"))) {
      return {name:"Stock location set",stage:"Receiving",result:"Location set to Receiving",bundle:"entry"};
    }
    if (kind==="initial-qc" || type==="initial_qc_saved") {
      const grade = get(row,"GL grade (current saved)");
      const work = get(row,"Work required");
      return {name:"Initial QC saved",stage:"Initial QC",bundle:"initial-qc",
        result:join(grade && "Saved GL Grade "+grade,work && (/^(yes|true)$/i.test(work) ? "Work required" : "Work required: "+work))};
    }
    if (type==="initial_qc_requirements_updated") return {name:"Grades, parts and services updated",stage:"Lab & Glass Issuance",tone:"correction"};
    if (type==="initial_qc_issued") return {name:"Issued to Lab & Glass",stage:"Lab & Glass Issuance",
      result:technician && "Assigned to "+technician,bundle:"issuance",primary:true};
    if (kind==="movement" && from==="Receiving" && to==="Lab & Glass" &&
        (/^initial qc saved inspection issued to lab & glass$/i.test(reason) || tiedActions.includes("initial_qc_issued"))) {
      return {name:"Issued to Lab & Glass",stage:"Lab & Glass Issuance",bundle:"issuance"};
    }
    if (type==="initial_qc_parts_ordered") return {name:"Required parts sent to Parts",stage:"Lab & Glass Issuance"};
    if (type==="reports_stage_correction") return {name:"Stage corrected in Reports",
      stage:stageName(event.previous_stage) || "Stage not recorded",
      result:link(stageName(event.previous_stage),stageName(event.next_stage)),tone:"correction"};
    if (type==="receipt_supplier_correction") return {name:"Stock supplier corrected",stage:"Stock Received",tone:"correction"};
    if (type==="parts_flow_issued" || kind==="part-issue") return {name:"Parts issued",stage:"Parts",result:part};
    if (type==="parts_request_damage_changed") return {
      name:event.damage_mark===false ? "Damage mark cleared" : "Part marked damaged",stage:stage || stageName(event.source) || "Stage not recorded",
      result:part,tone:"damage"
    };
    if (type==="technician_assignment_corrected" || type==="technician_timer_handover") return {
      name:type==="technician_assignment_corrected" ? "Technician changed" : "Technician timer handover",
      stage:stage || ({"Final QC failure":"Final QC","B-DEPT to Lab":"B-DEPT","Initial QC issuance":"Lab & Glass Issuance"})[event.source] || "Stage not recorded",
      result:link(event.previous_technician,technician),tone:"correction"
    };
    if (kind==="assignment" || type==="lab_employee_assigned") return {
      name:"Technician assigned",stage:stage || "Stage not recorded",result:technician || row.actor
    };
    if (type==="laboratory_completed" && (event.qc_step || /sent to final qc/i.test(title)) ||
        type==="lab_bulk_transfer" && /final qc/i.test(title) ||
        kind==="movement" && from==="Lab & Glass" && to==="Final QC" &&
        (/^laboratory completed\s*[-–—]\s*sent to final qc$/i.test(reason) || tiedActions.includes("verified_lab_send"))) {
      return {name:"Sent from Lab & Glass to Final QC",stage:"Lab & Glass",bundle:"final-qc-send",direction:"send"};
    }
    if (type==="b_dept_work_completed" || kind==="movement" && from==="B-DEPT" && to==="Final QC" && /B-DEPT completed and sent to Final QC/i.test(reason)) {
      return {name:"Sent from B-DEPT to Final QC",stage:"B-DEPT",bundle:"b-dept-qc-send",direction:"send"};
    }
    if (type==="final_qc_failed_returned_to_b_dept") return {name:"Final QC failed · returned to B-DEPT",stage:"Final QC",tone:"damage",result:get(row,"Reason")};
    if (type==="final_qc_transferred_to_lab") return {name:"Transferred to Laboratory",stage:"Last QC",result:join(technician && "Assigned to "+technician,reason)};
    if (type==="final_qc_passed_to_lab") return {name:"Final QC passed · sent to Lab & Glass",stage:"Final QC",result:technician && "Assigned to "+technician};
    if (type==="final_qc_received" || /^(?:phone received at final qc|final qc received)$/i.test(title)) {
      return {name:"Received at Final QC",stage:"Final QC",direction:"receive"};
    }
    if (kind==="movement" && to) return {name:from ? "Moved from "+from+" to "+to : "Location set to "+to,stage:from || to};
    if (kind==="part-return" && /^(damaged|faulty)$/i.test(get(row,"Condition"))) return {
      name:"Part returned "+get(row,"Condition"),stage:"Parts",result:part,tone:"damage"
    };
    const correction = row.report_correction || row.stage==="correction";
    const qcResult = /^(pass|fail)$/i.test(text(row.status)) ? (/^pass$/i.test(row.status) ? "Passed" : "Failed") : "";
    return {name:(root.GREENLOOP_B_DEPT_LABEL?.(title) ?? title) || "Saved activity",stage:stage || "Stage not recorded",result:qcResult,
      tone:correction ? "correction" : qcResult==="Failed" ? "damage" : ""};
  }

  function build(rows,data,journey) {
    const context = data.phone_history_context || {};
    const serialIpad = !data.device?.imei_1 && data.device?.serial_number && /^iPad\s/i.test(text(data.device.model));
    const confirmed = rows.map(row => ({...row, history:context[row.id], serialIpad}));
    const corrections = new Map((data.report_corrections?.rows || []).map(record => [record.id,record]));
    const byBundle = new Map();
    const timeline = [];
    const timeKey = row => journey.timeKey(row);
    const tieKey = row => row.job_number && row.actor && timeKey(row)!==null
      ? JSON.stringify([row.job_number,String(timeKey(row)),row.actor]) : "";
    const actionsAt = new Map();
    for (const row of confirmed) {
      const key = tieKey(row);
      if (!key) continue;
      const type = row.history?.type;
      const label = action(row).direction==="send" && prefix(row)==="event" ? "verified_lab_send" : type || prefix(row);
      actionsAt.set(key,[...(actionsAt.get(key)||[]),label]);
    }
    for (const row of confirmed) {
      const item = action(row,actionsAt.get(tieKey(row)));
      const at = timeKey(row);
      const key = item.bundle && row.job_number && at!==null && row.actor
        ? JSON.stringify([item.bundle,row.job_number,String(at),row.actor]) : "";
      const candidates = key ? byBundle.get(key) || [] : [];
      const identity = item.bundle==="initial-qc"
        ? (prefix(row)==="initial-qc" ? row.id.slice("initial-qc:".length) : row.history?.inspection)
        : item.bundle==="final-qc-send" ? row.history?.qc_step : "";
      const compatible = candidates.filter(candidate=>!identity || !candidate.identity || candidate.identity===identity);
      const existing = compatible.length===1 ? compatible[0] : null;
      if (existing) {
        existing.records.push(row);
        existing.identity ||= identity;
        if (item.primary && !existing.primary) {
          existing.name = item.name;
          existing.stage = item.stage;
          existing.primary = true;
          existing.row = row;
        }
        if (item.result && item.result!==existing.result) existing.result = join(existing.result,item.result);
      } else {
        const entry = {...item,row,records:[row],identity};
        timeline.push(entry);
        if (key) byBundle.set(key,[...candidates,entry]);
      }
      const rawRefs = [row.id];
      if (row.history?.audit_id) {
        for (const type of ["data","workflow","stage","bulk","chaman"]) rawRefs.push(type+":"+row.history.audit_id);
      }
      if (prefix(row)==="report-stage") rawRefs.push("stage:"+row.id.slice("report-stage:".length));
      const match = rawRefs.map(id=>corrections.get(id)).find(record=>record && timeKey(record)===at);
      if (match) {
        const entry = existing || timeline.at(-1);
        entry.correction = match;
        entry.tone = "correction";
        corrections.delete(match.id);
      }
    }
    for (const row of corrections.values()) {
      const affected = [...new Set(row.changes.map(change=>stageName(change.section)).filter(Boolean))];
      timeline.push({row,name:"Record corrected",stage:affected.join(" / ") || "Stage not recorded",
        tone:"correction",correction:row,records:[]});
    }
    for (const row of data.damage_details || []) {
      if (row.source!=="Live Damage Report") continue;
      timeline.push({row:{...row,actor:row.recorded_by},name:"Damage reported",
        stage:"Stage not recorded",result:row.detail,tone:"damage",damage:row,records:[]});
    }
    timeline.sort((a,b)=>{
      const x=timeKey(a.row), y=timeKey(b.row);
      return x===null ? (y===null ? 0 : 1) : y===null ? -1 : x<y ? -1 : x>y ? 1 : 0;
    });
    const sends = timeline.filter(entry=>entry.direction==="send");
    const receipts = timeline.filter(entry=>entry.direction==="receive");
    for (const entry of sends) {
      const at = timeKey(entry.row);
      if (at===null || !entry.row.job_number) continue;
      const qcSteps = new Set(entry.records.map(row=>row.history?.qc_step).filter(Boolean));
      const nextSend = sends.find(other=>other.row.job_number===entry.row.job_number && timeKey(other.row)!==null &&
        timeKey(other.row)>at);
      const matching = receipts.filter(other=>other.row.job_number===entry.row.job_number && timeKey(other.row)!==null &&
        timeKey(other.row)>=at && (!nextSend || timeKey(other.row)<timeKey(nextSend.row)));
      if (matching.some(other=>other.row.history?.qc_step && qcSteps.has(other.row.history.qc_step))) entry.result="Receipt recorded separately";
      else if (!matching.length) entry.result=!nextSend && data.device?.current_status==="final_qc_pending" ? "Receipt pending" : "Receipt not recorded";
      else entry.result="Receipt link not recorded";
    }
    for (const entry of [...timeline]) {
      if (!entry.row.automatic_direct_bdept) continue;
      const anchor = timeline.find(other=>other.row.direct_bdept_transfer && entry.row.job_number &&
        other.row.job_number===entry.row.job_number && timeKey(entry.row)!==null && timeKey(other.row)===timeKey(entry.row));
      if (anchor) {
        anchor.records.push(...entry.records);
        timeline.splice(timeline.indexOf(entry),1);
      }
    }
    const timeCounts = new Map();
    for (const entry of timeline) {
      const key = timeKey(entry.row);
      if (key!==null) timeCounts.set(key,(timeCounts.get(key)||0)+1);
    }
    for (const entry of timeline) entry.sameTime = (timeCounts.get(timeKey(entry.row))||0)>1;
    return timeline;
  }

  root.GREENLOOP_IMEI_PHONE_HISTORY = {build};
})(typeof window==="object" ? window : globalThis);
