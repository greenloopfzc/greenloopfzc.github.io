(() => {
  "use strict";
  const clean = value => value == null ? "" : String(value).trim();
  const widgets = new WeakMap();
  let sequence = 0;
  function fields(item) {
    return [item.identifier,item.device_number,item.imei_1,item.imei_2,item.serial_number,item.job_number,
      item.invoice_number,item.batch_number,item.supplier_code,
      window.GREENLOOP_CAN_VIEW_PARTNER_NAMES ? item.supplier_name : "",item.brand,item.model,item.color,item.storage_gb,item.region,item.specification_region,item.current_status,
      ...(Array.isArray(item.search_values)?item.search_values:[])];
  }
  function localLookup(items, query) {
    const ids=window.GREENLOOP_BULK_IMEI?.list(query);
    if(ids)return {items:items.filter(item=>ids.some(id=>fields(item).some(v=>String(v??'').includes(id)))),has_more:false,exact_match:false};
    const term = clean(query).toLocaleLowerCase();
    if (!term) return {items:[],has_more:false,exact_match:false};
    const ranked = items.map((item,index) => {
      const values = fields(item).map(value=>clean(value).toLocaleLowerCase()).filter(Boolean);
      return {item,index,rank:values.includes(term)?0:values.some(value=>value.startsWith(term))?1:values.some(value=>value.includes(term))?2:3};
    }).filter(row=>row.rank<3).sort((a,b)=>a.rank-b.rank || a.index-b.index);
    const exact = ranked.some(row=>row.rank===0);
    return {items:ranked.filter(row=>!exact || row.rank===0).map(row=>row.item),has_more:false,exact_match:exact};
  }
  async function rpc(name,args) {
    await window.GREENLOOP_ACCESS_READY;await window.GREENLOOP_STOCK?.ready();
    if (window.GREENLOOP_CAN_SEARCH === false && name !== "get_search_receipt_returns_v1") throw new Error("Your account does not have IMEI Search permission.");
    let timeout;
    try {
      const response = await Promise.race([
        window.GREENLOOP_GET_CLIENT().rpc(name,args),
        new Promise((_,reject)=>{ timeout=setTimeout(()=>reject(new Error("Search is taking too long. Please try again.")),20000); })
      ]);
      if (response.error) {
        if (["PGRST202","42883"].includes(response.error.code)) throw new Error("The Search update needs to be installed. Contact your administrator.");
        throw new Error(response.error.message || "Search could not be loaded.");
      }
      const raw=response.data;
      return (Array.isArray(raw) ? raw[0]?.[name] || raw[0] : raw) || {};
    } finally { clearTimeout(timeout); }
  }
  async function lookup(query,offset=0) {
    const ids=window.GREENLOOP_BULK_IMEI?.list(query);if(!ids)return rpc("search_greenloop_records_v1",{p_query:clean(query),p_offset:offset,p_limit:12});
    const results=new Array(ids.length);let next=0;async function worker(){while(next<ids.length){const i=next++;const d=await rpc("search_greenloop_records_v1",{p_query:ids[i],p_offset:0,p_limit:12});results[i]=d.items||[];}}
    await Promise.all(Array.from({length:Math.min(4,ids.length)},worker));
    const items=results.flat().filter((item,i,all)=>all.findIndex(v=>v.kind===item.kind&&String(v.id||v.identifier)===String(item.id||item.identifier))===i);
    return {items,has_more:false,exact_match:false,next_offset:items.length};
  }
  function openRecord(item) {
    const target=item.kind==="box" ? "q="+encodeURIComponent(item.box_number) : item.kind==="receipt" ? `receipt=${encodeURIComponent(item.id)}` : `q=${encodeURIComponent(item.imei_1 || item.serial_number || item.identifier || item.device_number)}`;
    window.location.assign(`imei-search.html?${target}`);
  }
  function textElement(tag,className,value) {
    const element=document.createElement(tag); element.className=className; element.textContent=clean(value); return element;
  }
  function describe(item) {
    if(item.kind==="box")return {title:item.box_number,meta:window.GREENLOOP_IMEI_BOX_HISTORY.status(item.state),detail:item.first_verified_at?"First exported · "+window.GREENLOOP_IMEI_BOX_HISTORY.time(item.first_verified_at):""};
    const receipt=item.kind==="receipt";
    const serial=item.kind==='device'&&!item.imei_1?clean(item.serial_number):'';
    return {
      title:serial || item.title || (receipt ? item.invoice_number || item.batch_number || item.identifier : item.imei_1 || item.device_number || item.identifier),
      meta:[receipt ? "Stock Received" : item.kind==="return" ? "Stock Return" : "Device",receipt ? item.batch_number : item.device_number,
        [item.brand,item.model,item.storage_gb ? `${item.storage_gb} GB` : "",item.color].filter(Boolean).join(" · ")].filter(Boolean).join(" · "),
      detail:[!receipt ? item.invoice_number : "",!receipt && !serial && item.serial_number ? `SN ${item.serial_number}` : "",item.job_number,item.supplier_code,window.GREENLOOP_CAN_VIEW_PARTNER_NAMES ? item.supplier_name : ""].filter(Boolean).join(" · ")
    };
  }
  function attach(input,options={}) {
    if (!input) return null;
    if (widgets.has(input)) return widgets.get(input);
    const id=`gl-record-search-${++sequence}`;
    const panel=textElement("div","gl-record-search-list",""); panel.id=id; panel.hidden=true;
    const list=textElement("div","gl-record-search-options",""); list.id=`${id}-options`; list.setAttribute("role","listbox"); list.setAttribute("aria-label","Matching records");
    const status=textElement("div","gl-record-search-status",""); status.setAttribute("role","status"); status.setAttribute("aria-live","polite");
    const more=textElement("button","gl-record-search-more","Show more matches"); more.type="button"; more.dataset.searchReadOnly="true"; more.hidden=true;
    panel.append(status,list,more); document.body.append(panel);
    input.setAttribute("role","combobox"); input.setAttribute("aria-autocomplete","list"); input.setAttribute("aria-controls",list.id); input.setAttribute("aria-expanded","false"); input.autocomplete="off";
    let timer,version=0,active=-1,items=[],nextOffset=0,lastQuery="",busy=false,destroyed=false,composing=false,exactFlight,lookupRequest;
    const listeners=[];
    const listen=(target,event,handler,settings)=>{target.addEventListener(event,handler,settings);listeners.push(()=>target.removeEventListener(event,handler,settings));};
    function position() {
      if(panel.hidden)return;
      const rect=input.getBoundingClientRect();
      const width=Math.min(Math.max(rect.width,360),window.innerWidth-24);
      panel.style.width=`${width}px`; panel.style.left=`${Math.max(12,Math.min(rect.left,window.innerWidth-width-12))}px`;
      const below=window.innerHeight-rect.bottom-12,above=rect.top-12;
      const up=below<230 && above>below;
      panel.style.maxHeight=`${Math.max(100,Math.min(410,up?above:below))}px`;
      panel.style.top=up ? "auto" : `${rect.bottom+6}px`;
      panel.style.bottom=up ? `${window.innerHeight-rect.top+6}px` : "auto";
    }
    function show() {panel.hidden=false;input.setAttribute("aria-expanded","true");position();}
    function close() {++version;clearTimeout(timer);lookupRequest?.abort();lookupRequest=null;busy=false;panel.hidden=true;input.setAttribute("aria-expanded","false");input.removeAttribute("aria-activedescendant");active=-1;}
    function select(index) {
      const item=items[index]; if(!item)return;
      ++version;clearTimeout(timer);busy=false;close();
      (options.onSelect || openRecord)(item);
    }
    function highlight(index) {
      active=index;
      [...list.children].forEach((element,i)=>element.setAttribute("aria-selected",String(i===active)));
      const element=list.children[active];
      if(element){input.setAttribute("aria-activedescendant",element.id);element.scrollIntoView({block:"nearest"});}
      else input.removeAttribute("aria-activedescendant");
    }
    const key=item=>item.kind+":"+(item.id||item.identifier);
    function render(selected) {
      list.replaceChildren();active=-1;input.removeAttribute("aria-activedescendant");
      items.forEach((item,index)=>{
        const row=textElement("div","gl-record-search-option","");row.id=`${id}-${index}`;row.setAttribute("role","option");row.setAttribute("aria-selected","false");
        const info=(options.describe||describe)(item);
        row.append(textElement("strong","",info.title),textElement("span","",info.meta));
        if(info.detail)row.append(textElement("small","",info.detail));
        row.addEventListener("mousedown",event=>event.preventDefault());row.addEventListener("click",()=>select(index));list.append(row);
      });
      window.GREENLOOP_HIGHLIGHTS?.show(list,lastQuery);
      if(selected!==null&&selected!==undefined){
        const index=items.findIndex(item=>key(item)===selected);
        if(index>=0)highlight(index);
      }
    }
    async function search({append=false,selectExact=false}={}) {
      clearTimeout(timer);
      const term=clean(input.value); if(!term){++version;close();return;}
      if(!append&&selectExact&&/^\d{15}$/.test(term)&&typeof options.onExactIdentifier==='function'&&window.GREENLOOP_CAN_SEARCH!==false){
        // Share only a running report read. A scanner's trailing Enter or a
        // simultaneous form submit must not start the same history twice.
        if(exactFlight?.term===term)return exactFlight.promise;
        close();
        const flight={term};exactFlight=flight;
        flight.promise=Promise.resolve().then(()=>{
          if(destroyed||exactFlight!==flight||clean(input.value)!==term||window.GREENLOOP_CAN_SEARCH===false)return;
          return options.onExactIdentifier(term);
        }).finally(()=>{if(exactFlight===flight)exactFlight=null;});
        return flight.promise;
      }
      const currentVersion=++version;
      lookupRequest?.abort();
      const request=new AbortController();
      lookupRequest=request;
      if(!append){items=[];list.replaceChildren();active=-1;input.removeAttribute("aria-activedescendant");nextOffset=0;}
      lastQuery=term;busy=true;more.hidden=true;status.textContent="Searching…";show();
      const previous=items;
      const stillCurrent=()=>!destroyed&&currentVersion===version&&clean(input.value)===term;
      function showItems(incoming,keepSelection) {
        const selected=keepSelection&&items[active]?key(items[active]):null;
        const seen=new Set();
        items=[...previous,...incoming].filter(item=>{
          const identity=key(item);
          if(seen.has(identity))return false;
          seen.add(identity);return true;
        });
        render(selected);
      }
      const progress=options.progressive?incoming=>{
        if(!stillCurrent())return;
        showItems(incoming,true);
        status.textContent="Searching more records…";
        show();
      }:undefined;
      try {
        const data=await (options.lookup || lookup)(term,append?nextOffset:0,request.signal,progress);
        if(!stillCurrent())return;
        const incoming=Array.isArray(data?.items)?data.items:[];
        nextOffset=Number(data?.next_offset) || previous.length+incoming.length;
        busy=false;showItems(incoming,options.progressive);more.hidden=!data?.has_more;
        status.textContent=data?.notice||(items.length ? `${items.length}${data?.has_more?"+":""} matching record${items.length===1 && !data?.has_more?"":"s"} · choose one to open` : "No matching records found.");
        if(selectExact && options.selectExactMatch!==false && data?.exact_match && items.length===1){select(0);return items[0];}
        show();return data;
      } catch(error) {
        if(destroyed || currentVersion!==version || clean(input.value)!==term)return;
        busy=false;items=[];render();more.hidden=true;status.textContent=error.message || "Search failed. Please try again.";show();
      }finally{if(lookupRequest===request)lookupRequest=null;}
    }
    function inputChanged(event){
      ++version;clearTimeout(timer);busy=false;items=[];close();
      // Every new edit also invalidates the page's history generation, even
      // when the user pastes the same number again while it is still loading.
      const term=clean(input.value);exactFlight=null;
      if(composing||event?.isComposing||!term)return;
      // Only opted-in report fields auto-open complete IMEIs. Partial and
      // non-IMEI searches, and other search widgets, keep their dropdown.
      if(options.autoExactIdentifier&&/^\d{15}$/.test(term)&&typeof options.onExactIdentifier==='function'&&window.GREENLOOP_CAN_SEARCH!==false){void search({selectExact:true});return;}
      timer=setTimeout(()=>search(),250);
    }
    listen(input,"compositionstart",()=>{composing=true;clearTimeout(timer);close();});
    listen(input,"compositionend",event=>{composing=false;inputChanged(event);});
    listen(input,"input",inputChanged);
    listen(input,"keydown",event=>{
      if(composing||event.isComposing)return;
      if(event.key==="Escape"){++version;clearTimeout(timer);close();return;}
      if(event.key==="Tab"){++version;clearTimeout(timer);close();return;}
      if(event.key==="ArrowDown" || event.key==="ArrowUp") {
        event.preventDefault();if(panel.hidden){search();return;}
        if(items.length)highlight(active<0 ? (event.key==="ArrowDown"?0:items.length-1) : (active+(event.key==="ArrowDown"?1:-1)+items.length)%items.length);return;
      }
      if(event.key==="Enter") {
        event.preventDefault();event.stopImmediatePropagation();
        if(!panel.hidden && active>=0 && (!busy||options.progressive))select(active);
        else search({selectExact:true});
      }
    },true);
    listen(more,"click",()=>{if(!busy && clean(input.value)===lastQuery)search({append:true});});
    listen(document,"pointerdown",event=>{if(event.target!==input && !panel.contains(event.target)){++version;clearTimeout(timer);close();}});
    listen(window,"resize",position);listen(window,"scroll",position,true);
    for(const name of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])listen(window,name,()=>{exactFlight=null;close();});
    const removalObserver=new MutationObserver(()=>{if(!input.isConnected)api.destroy();});
    const api={search,close,destroy(){if(destroyed)return;destroyed=true;++version;clearTimeout(timer);lookupRequest?.abort();lookupRequest=null;removalObserver.disconnect();listeners.forEach(remove=>remove());panel.remove();widgets.delete(input);["role","aria-autocomplete","aria-controls","aria-expanded","aria-activedescendant"].forEach(name=>input.removeAttribute(name));}};
    removalObserver.observe(document.body,{childList:true,subtree:true});
    widgets.set(input,api);return api;
  }
  window.GREENLOOP_RECORD_SEARCH={attach,lookup,localLookup,openRecord,rpc,describe};
  window.dispatchEvent(new CustomEvent("greenloop:record-search-ready"));
})();
