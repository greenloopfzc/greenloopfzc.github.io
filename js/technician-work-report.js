(() => {
  'use strict';
  const pageSize = 50;
  const sortCap = 'report_technician_work_sort';
  const downloadCap = 'report_technician_work_download';
  const can = capability => window.GREENLOOP_CAN?.(capability, 'reports') === true;
  const allowed = () => can('view') && can('report_technician_work');
  const dateAccess = () => can('report_technician_work_search');
  const defaultSort = { kind: 'jobs', key: null, desc: true };
  const defaultGradeSort = {kind:'total',desc:true};
  const workGrades = ['A','B','D'];
  const gradeKey = grade => 'grade_' + grade.toLowerCase();
  const gradeQuantity = (row, grade) => row[gradeKey(grade)];
  const gradeTotal = row => workGrades.reduce((total,grade)=>total+gradeQuantity(row,grade),0);
  const gradeLabel = grade => grade==='all' ? 'Grades A, B & D' : 'Grade '+grade;
  const gradeColumns = [
    ['name','Technician / Department'],
    ...workGrades.map(grade=>[gradeKey(grade),gradeLabel(grade)]),
    ['total','Total'],
    ...workGrades.map(grade=>['avg_'+grade.toLowerCase(),'Avg '+grade+' / Day']),
    ['avg_total','Avg Total / Day']
  ];
  const average = new Intl.NumberFormat('en-GB',{minimumFractionDigits:2,maximumFractionDigits:2});
  const displayCompletion = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dubai',dateStyle:'medium',timeStyle:'short'});
  const baseColumns = [{kind: 'name', key: null, label: 'Technician'},
    {kind: 'jobs', key: null, label: 'Completed Jobs'}];
  const number = new Intl.NumberFormat('en-GB');
  const dayFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const displayDay = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric'
  });
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
  let host, root, range, report, offset = 0, epoch = 0, busy = false, exporting = false;
  let includeZero = false, sort = defaultSort, gradeSort = defaultGradeSort, view = 'detail';
  let gradeDetail = null, detailEpoch = 0;
  const $ = selector => root.querySelector(selector);
  const columnsFor = data => [...baseColumns, ...data.columns];
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const validGradeCounts = row => workGrades.every(grade=>count(gradeQuantity(row,grade)));
  const columnId = (kind, key) => JSON.stringify([kind, key]);

  function todayUae() {
    const fields = Object.fromEntries(dayFormatter.formatToParts().map(part => [part.type, part.value]));
    return [fields.year, fields.month, fields.day].join('-');
  }

  function dateRange(preset) {
    const today = todayUae();
    if (preset === 'month') return [today.slice(0, 8) + '01', today];
    if (preset === 'week') {
      const first = new Date(today + 'T00:00:00Z');
      first.setUTCDate(first.getUTCDate() - 6);
      return [first.toISOString().slice(0, 10), today];
    }
    return [today, today];
  }

  function setRange(nextRange) {
    if (!range || range.join() !== nextRange.join()) {
      sort = defaultSort;
      gradeSort = defaultGradeSort;
    }
    range = nextRange;
    offset = 0;
    $('#twr-from').value = range[0];
    $('#twr-to').value = range[1];
  }

  function showStatus(text, error = false) {
    const message = $('#twr-status');
    message.textContent = text;
    message.hidden = !text;
    message.classList.toggle('is-error', error);
  }

  function controls() {
    if (!root) return;
    const working = busy || exporting;
    const total = report?.total || 0;
    $('#twr-dates').querySelectorAll('input,button').forEach(el => { el.disabled = working || !dateAccess(); });
    $('#twr-prev').disabled = working || !report || offset === 0;
    $('#twr-next').disabled = working || offset + pageSize >= total;
    $('#twr-include-zero').disabled = working;
    root.querySelectorAll('[data-twr-sort]').forEach(el => { el.disabled = working || !can(sortCap); });
    root.querySelectorAll('[data-twr-export]').forEach(el => {
      el.hidden = !can(downloadCap);
      el.disabled = working || !total || !can(downloadCap);
    });
    $('#twr-range').textContent = total
      ? (offset + 1) + '–' + Math.min(offset + pageSize, total) + ' of ' + number.format(total) + ' technicians'
      : '0 technicians';
    root.setAttribute('aria-busy', String(working));
  }

  function values(row, columns, position) {
    const quantities = new Map();
    for (const [kind, entries] of [['part', row.parts], ['service', row.services]]) {
      for (const entry of entries) quantities.set(columnId(kind, entry.key), entry.quantity);
    }
    return [position, row.name, row.completed_jobs,
      ...columns.map(col => quantities.get(columnId(col.kind, col.key)) ?? 0)];
  }

  function render(data) {
    const tableFooter = $('#twr-table').tFoot;
    if (tableFooter) tableFooter.remove();
    $('#twr-table').classList.remove('twr-grade-table');
    const columns = columnsFor(data);
    const parts = data.columns.filter(col => col.kind === 'part').length;
    const services = data.columns.length - parts;
    const grouped = data.columns.length > 0;
    const table = $('#twr-table');
    table.classList.toggle('twr-has-items', grouped);
    table.style.setProperty('--twr-items', data.columns.length);
    table.querySelectorAll('colgroup').forEach(group => group.remove());
    const colgroup = document.createElement('colgroup');
    colgroup.innerHTML = '<col class="twr-col-number"><col class="twr-col-name"><col class="twr-col-jobs">';
    table.insertBefore(colgroup, table.tHead);
    for (const length of [parts, services].filter(Boolean)) {
      const group = document.createElement('colgroup');
      group.span = length;
      table.insertBefore(group, table.tHead);
    }
    const head = (col, index) => {
      const active = sort.kind === col.kind && sort.key === col.key;
      const direction = active ? (sort.desc ? 'descending' : 'ascending') : 'none';
      const arrow = active ? (sort.desc ? '↓' : '↑') : '↕';
      const fixed = index < 2;
      return '<th scope="col" aria-sort="' + direction + '"' + (fixed ? ' class="twr-fixed twr-fixed-' + (index + 2)
        + '"' + (grouped ? ' rowspan="2"' : '') : '') + '>'
        + '<button type="button" class="twr-sort" data-twr-sort="' + index + '" data-capability="' + sortCap
        + '" data-capability-page="reports">' + esc(col.label) + ' <span aria-hidden="true">' + arrow
        + '</span></button><span data-twr-label>' + esc(col.label) + '</span></th>';
    };
    const groups = (parts ? '<th scope="colgroup" colspan="' + parts + '">Installed Parts</th>' : '')
      + (services ? '<th scope="colgroup" colspan="' + services + '">Completed Services</th>' : '');
    table.tHead.innerHTML = '<tr' + (grouped ? ' class="twr-groups"' : '') + '><th scope="col" class="twr-fixed twr-fixed-1"'
      + (grouped ? ' rowspan="2"' : '') + '>S.No</th>' + head(columns[0], 0) + head(columns[1], 1)
      + groups + '</tr>' + (grouped ? '<tr>' + data.columns.map((col, index) => head(col, index + 2)).join('') + '</tr>' : '');
    const rowHtml = data.rows.map((row, index) => {
      const [serial, name, jobs, ...items] = values(row, data.columns, offset + index + 1);
      const departmentLabel = row.employee_key === 'unrecorded:b_dept' ? ' twr-department-label' : '';
      return '<tr><td class="twr-fixed twr-fixed-1">' + serial + '</td><th scope="row" class="twr-fixed twr-fixed-2'
        + departmentLabel + '">' + esc(name) + '</th><td class="twr-count twr-fixed twr-fixed-3">' + number.format(jobs) + '</td>'
        + items.map(qty => '<td class="twr-count' + (qty === 0 ? ' twr-zero' : '') + '">' + number.format(qty) + '</td>').join('') + '</tr>';
    });
    $('#twr-rows').innerHTML = rowHtml.join('') || '<tr><td class="report-empty" colspan="3">No technician work recorded for these dates.</td></tr>';
    applySortVisibility();
  }

  function applySortVisibility() {
    root.querySelectorAll('[data-twr-sort]').forEach(el => {
      el.hidden = !can(sortCap);
      el.nextElementSibling.hidden = can(sortCap);
    });
  }

  async function readGrades(start, full = false, expected = null, detail = null) {
    const [from, to] = range;
    const {kind,desc} = detail ? defaultGradeSort : gradeSort;
    // All rows use the same date range, so total and total per day have the same order.
    const reportSort = kind === 'avg_total' ? 'total' : kind;
    const {data,error} = await window.GREENLOOP_GET_CLIENT().rpc('get_technician_grade_report_v3',{
      p_from:from,p_to:to,p_offset:start,p_sort:reportSort,p_desc:desc,p_export:full,p_expected:expected,
      p_grade:detail?.grade ?? null,p_employee_key:detail?.key ?? null
    });
    if (error) throw error;
    const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    if (!data || data.from!==from || data.to!==to || data.offset!==start || data.days!==days
        || data.sort!==reportSort || data.desc!==desc || data.export!==full
        || data.grade!==(detail?.grade ?? null) || data.employee_key!==(detail?.key ?? null)
        || !/^[a-f0-9]{32}$/.test(data.snapshot) || (expected && data.snapshot!==expected)
        || !count(data.total) || !validGradeCounts(data) || !count(data.unique_phones)
        || data.unique_phones>gradeTotal(data) || !Array.isArray(data.rows)
        || data.rows.length!==(full ? data.total : Math.min(pageSize,Math.max(0,data.total-start)))) {
      throw Error('The technician grade report could not be verified.');
    }
    if (detail) {
      if (data.total!==detail.total || data.rows.some(row=>!workGrades.includes(row.grade)
          || (detail.grade!=='all' && row.grade!==detail.grade) || typeof row.name!=='string'
          || !Number.isFinite(Date.parse(row.completed_at)))) {
        throw Error('The selected grade details could not be verified.');
      }
    } else if (new Set(data.rows.map(r=>r.employee_key)).size!==data.rows.length
        || data.rows.some(r=>typeof r.employee_key!=='string' || typeof r.name!=='string'
          || !validGradeCounts(r) || !count(r.total) || gradeTotal(r)!==r.total)) {
      throw Error('The technician grade quantities could not be verified.');
    }
    return data;
  }

  function gradeCells(row, index, days) {
    const button = (value, grade, text) => value === 0 ? text :
      '<button type="button" class="twr-credit" data-twr-credit="' + grade + '" data-twr-credit-index="' + index
        + '" data-capability="report_technician_work" data-capability-page="reports" aria-label="'
        + esc('View ' + row.name + ' · ' + gradeLabel(grade) + ' · ' + text) + '">' + text + '</button>';
    const counts = workGrades.map(grade=>button(gradeQuantity(row,grade),grade,number.format(gradeQuantity(row,grade))));
    const averages = workGrades.map(grade=>button(gradeQuantity(row,grade),grade,average.format(gradeQuantity(row,grade)/days)));
    return [
      ...counts, button(row.total,'all',number.format(row.total)), ...averages,
      button(row.total,'all',average.format(row.total/days))
    ]
      .map(value=>'<td>'+value+'</td>').join('');
  }

  function renderGrades(data) {
    const table = $('#twr-table');
    table.classList.remove('twr-has-items');
    table.classList.add('twr-grade-table');
    table.querySelectorAll('colgroup').forEach(group=>group.remove());
    table.tHead.innerHTML = '<tr><th scope="col">S.No</th>' + gradeColumns.map(([kind,label],index)=>{
      const active = gradeSort.kind===kind && can(sortCap);
      const direction = active ? (gradeSort.desc ? 'descending' : 'ascending') : 'none';
      const arrow = active ? (gradeSort.desc ? '↓' : '↑') : '↕';
      return '<th scope="col" aria-sort="'+direction+'"><button type="button" class="twr-sort" data-twr-sort="'+index
        +'" data-capability="'+sortCap+'" data-capability-page="reports">'+label+' <span aria-hidden="true">'+arrow
        + '</span></button><span data-twr-label>'+label+'</span></th>';
    }).join('')+'</tr>';
    $('#twr-rows').innerHTML = data.rows.length
      ? data.rows.map((row,index)=>'<tr><td>'+(offset+index+1)+'</td><th scope="row">'+esc(row.name)
        +'</th>'+gradeCells(row,index,data.days)+'</tr>').join('')
      : '<tr><td colspan="'+(gradeColumns.length+1)+'">No completed Grade A, B or D jobs in this date range.</td></tr>';
    const totals = {...data,total:gradeTotal(data),name:'Total completed work'};
    table.createTFoot().innerHTML = '<tr><th scope="row" colspan="2">Total completed work</th>' + gradeCells(totals,-1,data.days) + '</tr>';
    $('#twr-unique-phones').textContent = number.format(data.unique_phones) + ' unique ' + (data.unique_phones===1?'phone':'phones');
    $('#twr-average-days').textContent = ' · Daily average uses ' + number.format(data.days) + ' UAE calendar ' + (data.days===1?'day.':'days.');
    applySortVisibility();
  }

  function closeGradeDetails() {
    detailEpoch++;
    gradeDetail = null;
    const dialog = root?.querySelector('#twr-grade-dialog');
    if (dialog?.open) dialog.close();
  }

  async function showGradeDetails(start = 0) {
    const detail = gradeDetail, token = ++detailEpoch;
    const dialog = $('#twr-grade-dialog');
    const current = () => detail === gradeDetail && token === detailEpoch && dialog.open && allowed();
    const status = $('#twr-grade-detail-status'), rows = $('#twr-grade-detail-rows');
    const previous = $('#twr-grade-detail-prev'), next = $('#twr-grade-detail-next');
    rows.replaceChildren();
    $('#twr-grade-detail-range').textContent = '';
    status.textContent = 'Loading completed work…';
    previous.disabled = next.disabled = true;
    try {
      const data = await readGrades(start,false,detail.snapshot,detail);
      if (!current()) return;
      detail.offset = start;
      status.textContent = '';
      rows.innerHTML = data.rows.map((row,i)=>'<tr><td>'+(start+i+1)+'</td><td>'+esc(row.identifier||'—')
        +'</td><td>'+esc(row.model||'—')+'</td><td>'+row.grade+'</td><td>'+esc(row.name)
        +'</td><td>'+esc(displayCompletion.format(new Date(row.completed_at)))+'</td></tr>').join('');
      $('#twr-grade-detail-range').textContent = (start+1)+'–'+(start+data.rows.length)+' of '+number.format(data.total)+' credits';
      previous.disabled = start === 0;
      next.disabled = start + data.rows.length >= data.total;
    } catch (error) {
      if (current()) status.textContent = error.message || 'Grade details could not be loaded.';
    }
  }

  function openGradeDetails(button) {
    if (view!=='grades' || !report || busy || exporting || !allowed()) return;
    const index = Number(button.dataset.twrCreditIndex), grade = button.dataset.twrCredit;
    const row = index===-1 ? {...report,total:gradeTotal(report),name:'All technicians / departments'} : report.rows[index];
    if (!row) return;
    const total = grade==='all' ? row.total : gradeQuantity(row,grade);
    gradeDetail = {grade,total,key:row.employee_key??null,snapshot:report.snapshot,offset:0};
    $('#twr-grade-detail-title').textContent = row.name + ' · ' + gradeLabel(grade);
    $('#twr-grade-detail-dates').textContent = reportDates(report);
    $('#twr-grade-dialog').showModal();
    void showGradeDetails();
  }

  async function read(start, full = false, expected = null) {
    const [from, to] = range;
    const { data, error } = await window.GREENLOOP_GET_CLIENT().rpc('get_technician_work_report_v4', {
      p_from: from, p_to: to, p_offset: start, p_include_zero: includeZero,
      p_sort: sort.kind, p_item: sort.key, p_desc: sort.desc, p_export: full, p_expected: expected
    });
    if (error) throw error;
    if (!data || !count(data.total) || !Array.isArray(data.columns) || !Array.isArray(data.rows)
        || !/^[a-f0-9]{32}$/.test(data.snapshot) || (expected && data.snapshot !== expected)
        || data.from !== from || data.to !== to || data.offset !== start || data.include_zero !== includeZero
        || data.sort !== sort.kind || data.item !== sort.key || data.desc !== sort.desc || data.export !== full
        || data.rows.length !== (full ? data.total : Math.min(pageSize, Math.max(0, data.total - start)))) {
      throw Error('The technician work report could not be verified.');
    }
    const keys = new Set();
    for (const col of data.columns) {
      const id = columnId(col.kind, col.key);
      if (!['part','service'].includes(col.kind) || typeof col.key !== 'string' || !col.key
          || typeof col.label !== 'string' || !col.label || keys.has(id)) {
        throw Error('The technician work columns could not be verified.');
      }
      keys.add(id);
    }
    const employees = new Set();
    for (const row of data.rows) {
      if (typeof row.employee_key !== 'string' || !row.employee_key || employees.has(row.employee_key)
          || typeof row.name !== 'string' || !row.name || !count(row.completed_jobs)
          || ![['part',row.parts],['service',row.services]].every(([kind, lines]) =>
            Array.isArray(lines) && lines.every(line => count(line.quantity) && keys.has(columnId(kind, line.key)))
            && new Set(lines.map(line => line.key)).size === lines.length)) {
        throw Error('The technician work quantities could not be verified.');
      }
      employees.add(row.employee_key);
    }
    return data;
  }

  async function refresh(focusIndex) {
    if (!root || !allowed()) return;
    const canRestoreSortFocus = typeof focusIndex === 'number';
    const scroll = $('#twr-table-wrap').scrollLeft;
    const token = ++epoch;
    report = null;
    exporting = false;
    window.GREENLOOP_REPORT_DOWNLOADS?.close();
    closeGradeDetails();
    busy = true;
    controls();
    $('#twr-results').hidden = true;
    const isGradeView = view === 'grades';
    $('#twr-unique-phones').textContent = '';
    showStatus(isGradeView ? 'Loading grades…' : 'Loading technician work…');
    try {
      const data = await (isGradeView ? readGrades(offset) : read(offset));
      if (token !== epoch || !root?.isConnected || !allowed()) return;
      if (offset >= data.total && offset > 0) {
        offset = data.total ? Math.floor((data.total - 1) / pageSize) * pageSize : 0;
        return refresh();
      }
      if (!isGradeView && sort.key && !data.columns.some(col => col.kind === sort.kind && col.key === sort.key)) {
        sort = defaultSort;
        offset = 0;
        return refresh();
      }
      report = data;
      if (isGradeView) renderGrades(data);
      else render(data);
      $('#twr-results').hidden = false;
      $('#twr-table-wrap').scrollLeft = scroll;
      showStatus('');
    } catch (error) {
      if (token === epoch && root?.isConnected) showStatus(error.message || 'Technician work could not be loaded.', true);
    } finally {
      if (token === epoch) {
        busy = false;
        controls();
        if (canRestoreSortFocus && report && can(sortCap)) {
          $(`[data-twr-sort="${focusIndex}"]`)?.focus({preventScroll: true});
        }
      }
    }
  }

  const reportDates = data => [...new Set([data.from,data.to])].map(day=>displayDay.format(new Date(day))).join(" – ")+" · UAE";

  function gradeExport(data) {
    const dayAverage = n => Math.round(n * 100 / data.days) / 100;
    const nums = row => {
      const counts = workGrades.map(grade=>gradeQuantity(row,grade));
      return [...counts,row.total,...counts.map(dayAverage),dayAverage(row.total)];
    };
    const totals = nums({...data,total:gradeTotal(data)});
    return {
      title:'Technician Work Report - Grade A, B & D',subtitle:reportDates(data),
      summaryRows:[number.format(data.unique_phones)+' unique phones · Averages over '+data.days+' UAE calendar days'],
      headers:['S.No',...gradeColumns.map(([,label])=>label)],
      rows:data.rows.map((row,index)=>[index+1,row.name,...nums(row)]),
      footerRow:['','Total completed work',...totals],
      numericColumns:[0,...totals.map((_,index)=>index+2)],wrapWords:true
    };
  }

  async function output(kind) {
    if (busy || exporting || !report?.total || !allowed() || !can(downloadCap)) return;
    const token = epoch, snapshot = report.snapshot, isGradeView = view==='grades';
    const permitted = () => token === epoch && !!root?.isConnected && allowed() && can(downloadCap);
    exporting = true;
    controls();
    showStatus(kind === 'excel' ? 'Preparing Excel…' : 'Preparing PDF…');
    try {
      const data = await (isGradeView ? readGrades(0,true,snapshot) : read(0,true,snapshot));
      if (!permitted()) return;
      if (isGradeView) {
        await window.GREENLOOP_REPORT_DOWNLOADS.output(kind, gradeExport(data), permitted, 'reports', downloadCap);
        if (permitted()) showStatus('');
        return;
      }
      const partIndices = [], serviceIndices = [];
      data.columns.forEach((col, index) => (col.kind === 'part' ? partIndices : serviceIndices).push(index + 3));
      const headers = ['S.No', ...columnsFor(data).map(col => col.label)];
      const sameLabel = new Set(data.columns.filter(col => col.kind === 'part').map(col => col.label));
      data.columns.forEach((col, i) => {
        if (col.kind === 'service' && sameLabel.has(col.label)) headers[i + 3] += ' (Service)';
      });
      const subtitle = [...new Set([data.from, data.to])].map(day => displayDay.format(new Date(day))).join(' – ') + ' · UAE';
      await window.GREENLOOP_REPORT_DOWNLOADS.output(kind, {
        title: 'Technician Work Report', subtitle, headers,
        rows: data.rows.map((row, i) => values(row, data.columns, i + 1)),
        numericColumns: headers.map((_, i) => i).filter(i => i !== 1),
        wrapWords: true,
        pdfColumnGroups: [
          {label: 'Installed Parts', columns: partIndices},
          {label: 'Completed Services', columns: serviceIndices}
        ]
      }, permitted, 'reports', downloadCap);
      if (permitted()) showStatus('');
    } catch (error) {
      if (permitted()) showStatus(error.message || 'The report could not be downloaded.', true);
    } finally {
      if (token === epoch) {
        exporting = false;
        controls();
      }
    }
  }

  function unmount() {
    epoch++;
    closeGradeDetails();
    if (root) window.GREENLOOP_REPORT_DOWNLOADS?.close();
    root?.remove();
    root = host = report = range = null;
    busy = exporting = includeZero = false;
    offset = 0;
    sort = defaultSort;
    gradeSort = defaultGradeSort;
    view = 'detail';
  }

  function mount(target) {
    if (!allowed() || host === target && root?.isConnected) return;
    unmount();
    host = target;
    root = document.createElement('section');
    root.className = 'technician-work-report';
    root.innerHTML = '<div class="twr-views" role="group" aria-label="Technician Work Report views" data-capability="report_technician_work" data-capability-page="reports">'
      + '<button type="button" class="secondary-button twr-view" data-twr-view="detail" aria-pressed="true">Detailed Report</button>'
      + '<button type="button" class="secondary-button twr-view" data-twr-view="grades" aria-pressed="false">Grade A, B &amp; D Data</button></div>'
      + '<form id="twr-dates" class="report-filters twr-dates" aria-label="Work dates" data-capability="report_technician_work_search" data-capability-page="reports">'
      + '<label>From <input type="date" id="twr-from" required></label>'
      + '<label>To <input type="date" id="twr-to" required></label>'
      + '<button class="primary-button" type="submit">View report</button>'
      + '<div class="twr-presets"><button class="secondary-button" type="button" data-twr-cut="today">Today</button>'
      + '<button class="secondary-button" type="button" data-twr-cut="week">Last 7 days</button>'
      + '<button class="secondary-button" type="button" data-twr-cut="month">This month</button></div></form>'
      + '<p id="twr-grade-basis" hidden>Current GL Grade · UAE completion date. A phone completed by both Lab &amp; Glass and B-Dept counts in both rows. <strong id="twr-unique-phones"></strong> <span id="twr-average-days"></span></p>'
      + '<div class="twr-options"><label id="twr-detailed-options"><input type="checkbox" id="twr-include-zero" data-capability="report_technician_work" data-capability-page="reports"> Show technicians with no work</label>'
      + '<div class="twr-exports">' + ['view','pdf','excel'].map((kind,i) =>
        '<button type="button" class="secondary-button" data-twr-export="' + kind + '" data-capability="' + downloadCap
        + '" data-capability-page="reports" hidden>' + ['PDF View','Download PDF','Download Excel'][i] + '</button>').join('') + '</div></div>'
      + '<p id="twr-status" role="status" hidden></p><div id="twr-results" hidden>'
      + '<div class="report-table-wrap" id="twr-table-wrap" tabindex="0" role="region" aria-label="Technician work table">'
      + '<table class="report-table twr-matrix" id="twr-table" data-preserve-table-layout><thead></thead><tbody id="twr-rows"></tbody></table></div>'
      + '<div class="twr-pager" data-capability="report_technician_work" data-capability-page="reports"><button id="twr-prev" class="secondary-button" type="button">Previous</button>'
      + '<span id="twr-range" role="status"></span><button id="twr-next" class="secondary-button" type="button">Next</button></div></div>';
    root.insertAdjacentHTML('beforeend',
      '<dialog id="twr-grade-dialog" class="twr-grade-dialog" aria-labelledby="twr-grade-detail-title" data-capability="report_technician_work" data-capability-page="reports">'
      + '<header><div><h2 id="twr-grade-detail-title"></h2><p id="twr-grade-detail-dates"></p></div><button type="button" class="secondary-button" id="twr-grade-detail-close">Close</button></header>'
      + '<p id="twr-grade-detail-status" role="status"></p><div class="report-table-wrap" tabindex="0" role="region" aria-label="Completed work details">'
      + '<table class="report-table" data-no-serial><thead><tr><th scope="col">S.No</th><th scope="col">IMEI / Serial</th><th scope="col">Model</th><th scope="col">Grade</th><th scope="col">Technician / Department</th><th scope="col">Completed · UAE</th></tr></thead><tbody id="twr-grade-detail-rows"></tbody></table></div>'
      + '<div class="twr-pager"><button class="secondary-button" id="twr-grade-detail-prev" type="button">Previous</button><span id="twr-grade-detail-range" role="status"></span>'
      + '<button class="secondary-button" id="twr-grade-detail-next" type="button">Next</button></div></dialog>');
    target.replaceChildren(root);
    setRange(dateRange('today'));
    root.querySelectorAll('[data-twr-view]').forEach(button => button.addEventListener('click', () => {
      const nextView = button.dataset.twrView;
      if (nextView === view || !allowed()) return;
      view = nextView;
      offset = 0;
      root.querySelectorAll('[data-twr-view]').forEach(card=>{
        card.setAttribute('aria-pressed',String(card.dataset.twrView===view));
      });
      $('#twr-detailed-options').hidden = view !== 'detail';
      $('#twr-grade-basis').hidden = view !== 'grades';
      refresh();
    }));
    $('#twr-from').max = $('#twr-to').max = range[1];
    $('#twr-dates').addEventListener('submit', event => {
      event.preventDefault();
      if (busy || exporting || !dateAccess()) return;
      const from = $('#twr-from').value, to = $('#twr-to').value;
      if (!from || !to || from > to) {
        showStatus('Choose a From date on or before the To date.', true);
        return;
      }
      setRange([from, to]);
      refresh();
    });
    root.querySelectorAll('[data-twr-cut]').forEach(button => button.addEventListener('click', () => {
      if (busy || exporting || !dateAccess()) return;
      setRange(dateRange(button.dataset.twrCut));
      refresh();
    }));
    $('#twr-prev').addEventListener('click', () => { offset -= pageSize; refresh(); });
    $('#twr-next').addEventListener('click', () => { offset += pageSize; refresh(); });
    $('#twr-include-zero').addEventListener('change', event => {
      includeZero = event.target.checked;
      offset = 0;
      refresh();
    });
    $('#twr-table').tHead.addEventListener('click', event => {
      const button = event.target.closest('[data-twr-sort]');
      if (!button || !report || busy || exporting || !can(sortCap)) return;
      const index = Number(button.dataset.twrSort);
      if (view === 'grades') {
        const [kind] = gradeColumns[index];
        gradeSort = {kind,desc:gradeSort.kind===kind?!gradeSort.desc:kind!=='name'};
        offset = 0;
        refresh(index);
        return;
      }
      const {kind, key} = columnsFor(report)[index];
      const desc = sort.kind === kind && sort.key === key ? !sort.desc : kind !== 'name';
      sort = {kind, key, desc};
      offset = 0;
      refresh(index);
    });
    $('#twr-table').addEventListener('click', event => {
      const button = event.target.closest('[data-twr-credit]');
      if (button) openGradeDetails(button);
    });
    $('#twr-grade-detail-close').addEventListener('click', closeGradeDetails);
    $('#twr-grade-dialog').addEventListener('cancel', event => { event.preventDefault(); closeGradeDetails(); });
    $('#twr-grade-detail-prev').addEventListener('click', () => showGradeDetails(gradeDetail.offset-pageSize));
    $('#twr-grade-detail-next').addEventListener('click', () => showGradeDetails(gradeDetail.offset+pageSize));
    root.querySelectorAll('[data-twr-export]').forEach(button => {
      button.addEventListener('click', () => output(button.dataset.twrExport));
    });
    refresh();
  }

  for (const event of ['greenloop:office-locked', 'greenloop:signed-out', 'greenloop:permissions-changed']) {
    window.addEventListener(event, () => {
      if (event !== 'greenloop:permissions-changed' || !allowed()) {
        unmount();
      } else if (root) {
        if (!dateAccess() && (range[0] !== todayUae() || range[1] !== todayUae())) {
          setRange(dateRange('today'));
          refresh();
        } else if (!can(sortCap) && (sort !== defaultSort || gradeSort !== defaultGradeSort)) {
          sort = defaultSort;
          gradeSort = defaultGradeSort;
          offset = 0;
          refresh();
        } else {
          if (!can(downloadCap)) {
            window.GREENLOOP_REPORT_DOWNLOADS?.close();
            if (exporting) refresh();
          }
          applySortVisibility();
          controls();
        }
      }
    });
  }
  window.GREENLOOP_TECHNICIAN_WORK_REPORT = { mount, unmount, refresh };
})();
