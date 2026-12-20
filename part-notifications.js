(() => {
  "use strict";
  if (window.GREENLOOP_NOTIFICATIONS_STARTED) return;
  window.GREENLOOP_NOTIFICATIONS_STARTED = true;

  const config = window.GREENLOOP_CONFIG || {};
  const stages = [
    {file:'stock-entry.html',key:'stock_received',page:'stock_received',label:'Stock Received',unit:'phones received'},
    {file:'imei-entry.html',key:'imei_entry',page:'imei_entry',label:'IMEI Entry',unit:'phones awaiting IMEI entry'},
    {file:'initial-qc.html',key:'initial_qc',page:'initial_qc',label:'Initial QC',unit:'phones awaiting inspection'},
    {file:'qc-issuance.html',key:'qc_issuance',page:'qc_issuance',label:'Lab & Glass Issuance',unit:'phones awaiting issuance'},
    {file:'rma.html',key:'rma',page:'stock_received',label:'RMA',unit:'RMA phones at GreenLoop'},
    {file:'stock-return.html',key:'supplier_returns',page:'supplier_returns',label:'Return/Replacement',unit:'phones awaiting supplier return'},
    {file:'laboratory.html',key:'lab_glass',page:'lab_glass',label:'Lab & Glass',unit:'pending phones'},
    {file:'parts.html',key:'parts',page:'parts',label:'Parts',unit:'phones awaiting parts issue or return review'},
    {file:'final-qc.html',key:'final_qc',page:'final_qc',label:'Final QC',unit:'phones awaiting Final QC'},
    {file:'laboratory.html#frame',key:'frame',page:'frame_department',label:'B-DEPT',unit:'pending phones'},
    {file:'ready-stock.html',key:'ready_stock',page:'ready_stock',label:'Ready Stock',unit:'available ready phones'},
    {file:'export-box.html',key:'box_entry',page:'export_boxes',label:'Box Entry',unit:'draft or recheck boxes'},
    {file:'accounts.html',key:'accounts',page:'accounts',label:'Accounts',unit:'boxes awaiting verification'},
    {file:'stock-exported.html',key:'stock_exported',page:'stock_exported',label:'Stock Exported',unit:'exported phones'},
    {file:'ready-stock-journey.html',key:'stock_journey',page:'ready_stock_journey',label:'Stock Journey',unit:'recorded phones'}
  ];
  const pendingPartsStage = {
    file: 'pending-for-parts.html', key: 'pending_for_parts', page: 'lab_glass',
    label: 'Pending for Parts', unit: 'phones pending for parts'
  };
  let supabaseClient;
  let inFlight = false, locked = false, pageHidden = false, epoch = 0;
  let refreshButton, userId = null;
  let autoPickTimer;
  let manualImeiAction = false;
  let pendingPartsInFlight = false, pendingPartsQueued = false, pendingPartsRevision = 0;

  function getClient() {
    if (!supabaseClient && window.supabase && config.supabaseUrl && config.supabaseAnonKey) {
      supabaseClient = window.GREENLOOP_GET_CLIENT();
    }
    return supabaseClient;
  }

  function findSidebarLink(fileName) {
    const wanted = new URL(fileName, window.location.href);
    return [...document.querySelectorAll(".sidebar-nav a")].find((link) => {
      const url = new URL(link.href, window.location.href);
      return url.pathname === wanted.pathname && url.hash === wanted.hash;
    });
  }

  function updateDashboardGreeting() {
    const heading = [...document.querySelectorAll("h1")].find((item) => /good\s+(morning|afternoon|evening|night)/i.test(item.textContent));
    if (!heading) return;
    const hourPart = new Intl.DateTimeFormat("en-US", {
      hour: "2-digit",
      hourCycle: "h23",
      timeZone: "Asia/Dubai"
    }).formatToParts(new Date()).find((part) => part.type === "hour");
    const hour = Number(hourPart?.value || 0);
    const greeting = hour >= 5 && hour < 12 ? "Good morning" : hour < 17 && hour >= 12 ? "Good afternoon" : hour < 22 && hour >= 17 ? "Good evening" : "Good night";
    const name = heading.textContent.replace(/good\s+(morning|afternoon|evening|night)\s*,?\s*/i, "").replace(/\.$/, "").trim() || "Admin";
    heading.textContent = `${greeting}, ${name}.`;
  }

  function createBadge(stage) {
    const link = findSidebarLink(stage.file);
    if (!link) return null;
    const badgeKey = stage.badgeKey || stage.key;
    let badge = link.querySelector(`[data-workflow-badge="${badgeKey}"]`);
    if (badge) return badge;
    badge = document.createElement("span");
    badge.dataset.workflowBadge = badgeKey;
    badge.hidden = true;
    Object.assign(badge.style, {
      minWidth: "22px", height: "22px", marginLeft: "auto", border: "2px solid white",
      borderRadius: "999px", padding: "0 6px", color: "white", background: "#dc2f25",
      boxShadow: "0 2px 7px rgba(160,25,18,.35)", fontSize: "11px", fontWeight: "800",
      lineHeight: "18px", textAlign: "center", flexShrink: "0", boxSizing: "border-box", whiteSpace: "nowrap"
    });
    link.appendChild(badge);
    return badge;
  }

  function hideAllBadges() {
    document.querySelectorAll('[data-workflow-badge],[data-accounts-pending-badge]').forEach(badge=>{badge.hidden=true;badge.textContent='';});
  }

  async function withDeadline(promise) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Notification request timed out')), 10000);
      })]);
    } finally { window.clearTimeout(timer); }
  }

  function markPendingPartsStale() {
    const badge = findSidebarLink(pendingPartsStage.file)?.querySelector('[data-workflow-badge="pending_for_parts"]');
    if (badge && !badge.hidden) {
      badge.dataset.countState = 'stale';
      badge.title = 'Last shown count · update unavailable';
      badge.setAttribute('aria-label', badge.title);
    }
  }

  async function refreshPendingPartsCount() {
    if (pendingPartsInFlight || locked || pageHidden || !userId) return;
    const badge = createBadge(pendingPartsStage);
    if (!badge) return;
    if (window.GREENLOOP_CAN?.('view', pendingPartsStage.page) !== true) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    const client = getClient();
    if (!client) return;
    pendingPartsInFlight = true;
    const requestEpoch = epoch, revision = pendingPartsRevision, requestUser = userId;
    const current = () => requestEpoch === epoch && revision === pendingPartsRevision
      && requestUser === userId && !locked && !pageHidden
      && window.GREENLOOP_CAN?.('view', pendingPartsStage.page) === true;
    try {
      // Reuse the page's authorized, bounded reader and its complete total.
      // The shared client coalesces concurrent first-page reads with the table.
      const {data, error} = await withDeadline(client.rpc('get_lab_parts_holds_v1', {p_offset: 0}));
      if (!current()) return;
      if (error) throw error;
      if (data?.offset !== 0 || !Number.isSafeInteger(data.total) || data.total < 0
          || !Number.isFinite(Date.parse(data.as_of)) || !Array.isArray(data.rows)
          || data.rows.length !== Math.min(50, data.total)
          || data.rows.some(row => !row || typeof row.id !== 'string' || !row.id)
          || new Set(data.rows.map(row => row.id)).size !== data.rows.length) {
        throw new Error('Invalid Pending for Parts count');
      }
      setBadge(badge, data.total, pendingPartsStage.unit, true);
    } catch (_) {
      if (current()) markPendingPartsStale();
    } finally {
      pendingPartsInFlight = false;
      if (pendingPartsQueued) {
        pendingPartsQueued = false;
        void refreshPendingPartsCount();
      }
    }
  }

  async function refreshCounts() {
    if (locked || pageHidden || inFlight) return;
    inFlight = true;
    if (refreshButton) refreshButton.disabled = true;
    try {
      await window.GREENLOOP_ACCESS_READY;
      if (locked || pageHidden) return;
      const client = getClient();
      if (!client) return;
      const requestEpoch = epoch;
      const { data: sessionData } = await withDeadline(client.auth.getSession());
      if (requestEpoch !== epoch || locked || pageHidden) return;
      const nextUser = sessionData?.session?.user?.id || null;
      if (nextUser !== userId) hideAllBadges();
      userId = nextUser;
      if (!userId) return;
      void refreshPendingPartsCount();
      const { data, error } = await withDeadline(client.rpc('get_sidebar_notification_counts_v1'));
      if (requestEpoch !== epoch || locked || pageHidden) return;
      if (error) throw error;
      const counts = Array.isArray(data) ? data[0] : data;
      if (!counts || typeof counts !== 'object' || Array.isArray(counts) ||
          Object.values(counts).some(n => !Number.isSafeInteger(n) || n < 0)) {
        throw new Error('Invalid sidebar counts');
      }
      renderCounts(counts);
      document.dispatchEvent(new CustomEvent('greenloop:sidebar-counts-snapshot', { detail: { counts: { ...counts } } }));
    } catch (_) {
      document.querySelectorAll('[data-workflow-badge],[data-accounts-pending-badge]').forEach(badge => {
        if (badge.dataset.workflowBadge === pendingPartsStage.key) return;
        if (!badge.hidden) {
          badge.dataset.countState = 'stale';
          badge.title = 'Last shown count · update unavailable';
        }
      });
    } finally {
      inFlight = false;
      if (refreshButton) refreshButton.disabled = locked;
    }
  }

  function setBadge(badge,count,title,showZero=false){
    badge.dataset.countState='ready';badge.textContent=String(count);badge.hidden=count===0&&!showZero;badge.title=`${count} ${title}`;badge.setAttribute('aria-label',badge.title);
  }
  function renderCounts(counts){
    for(const stage of stages){
      const badge=createBadge(stage);if(!badge)continue;
      if(window.GREENLOOP_CAN?.('view',stage.page)!==true||!Object.hasOwn(counts,stage.key)){badge.hidden=true;badge.textContent='';continue;}
      setBadge(badge,counts[stage.key],stage.unit);
    }
    const card=document.querySelector('[data-accounts-view="verify"]');
    if(card){
      let badge=card.querySelector('[data-accounts-pending-badge]');
      if(!badge){badge=document.createElement('span');badge.className='accounts-pending-badge';badge.dataset.accountsPendingBadge='';badge.hidden=true;card.appendChild(badge);}
      if(window.GREENLOOP_CAN?.('view','accounts')===true&&Object.hasOwn(counts,'accounts'))setBadge(badge,counts.accounts,'boxes awaiting verification');
      else{badge.hidden=true;badge.textContent='';}
    }
  }

  function markManualImeiAction(event) {
    if (!event.isTrusted) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.matches("input[id*='imei'], input[placeholder*='IMEI'], #pending-imei-select, #lab-step-select, #final-qc-step-select, #glass-step-select, #frame-step-select")) manualImeiAction = true;
  }

  function clearAutomaticImeiSelection() {
    if (manualImeiAction) return;
    document.querySelectorAll("#pending-imei-select, #lab-step-select, #final-qc-step-select, #glass-step-select, #frame-step-select").forEach((dropdown) => {
      if (dropdown.options.length > 0 && dropdown.dataset.userSelected !== "true") dropdown.selectedIndex = 0;
    });
    document.querySelectorAll("input[id*='imei'][data-auto-picked='true']").forEach((input) => {
      input.value = "";
      input.removeAttribute("data-auto-picked");
    });
  }

  function startManualImeiOnlyMode() {
    ["keydown", "input", "change", "paste"].forEach((name) => document.addEventListener(name, markManualImeiAction, true));
    let checksRemaining = 40;
    window.clearInterval(autoPickTimer);
    autoPickTimer = window.setInterval(() => {
      clearAutomaticImeiSelection();
      checksRemaining -= 1;
      if (checksRemaining <= 0 || manualImeiAction) window.clearInterval(autoPickTimer);
    }, 250);
  }

  function initialize() {
    updateDashboardGreeting();
    startManualImeiOnlyMode();
    const nav = document.querySelector('.sidebar-nav');
    if (nav) {
      refreshButton = document.createElement('button');
      refreshButton.type = 'button';
      refreshButton.className = 'nav-item';
      refreshButton.setAttribute('data-search-read-only', '');
      refreshButton.title = 'Refresh sidebar counts';
      refreshButton.innerHTML = '<span class="nav-icon" aria-hidden="true">↻</span>Refresh sidebar counts';
      refreshButton.addEventListener('click', () => {
        if (locked || pageHidden || inFlight) return;
        document.dispatchEvent(new Event('greenloop:refresh-sidebar-counts'));
        void refreshCounts();
      });
      nav.appendChild(refreshButton);
    }
    window.addEventListener('greenloop:permissions-changed', () => {
      epoch++; pendingPartsRevision++; pendingPartsQueued = false; hideAllBadges();
    });
    document.addEventListener('greenloop:notifications-changed', () => {
      pendingPartsRevision++;
      markPendingPartsStale();
      if (pendingPartsInFlight) pendingPartsQueued = true;
      else void refreshPendingPartsCount();
    });
    window.addEventListener('greenloop:office-locked', () => {
      locked = true;
      epoch++;
      pendingPartsQueued = false;
      hideAllBadges();
      if (refreshButton) refreshButton.disabled = true;
    });
    window.addEventListener('greenloop:signed-out', () => {
      epoch++; userId = null; pendingPartsQueued = false; hideAllBadges();
    });
    getClient()?.auth?.onAuthStateChange?.((event, session) => {
      const nextUser = session?.user?.id || null;
      if (event === 'SIGNED_OUT' || (userId && userId !== nextUser)) {
        epoch++;
        pendingPartsQueued = false;
        hideAllBadges();
      }
      userId = nextUser;
    });
    window.addEventListener('pagehide', () => {
      pageHidden = true;
      epoch++;
      pendingPartsQueued = false;
      hideAllBadges();
      window.clearInterval(autoPickTimer);
    });
    window.addEventListener('pageshow', event => {
      pageHidden = false;
      if (event.persisted) void refreshCounts();
    });
    void refreshCounts();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initialize);
  else initialize();
})();
