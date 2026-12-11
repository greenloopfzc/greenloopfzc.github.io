/* Scanner focus is local to the current empty field and authorized page. */
(function(root){
  'use strict';
  let live=true,epoch=0;
  const versions=new WeakMap(),scanner='.qc-bulk-imei,.final-row-imei,.qc-issuance-imei,#imei-query,#imei-1,.batch-row-imei';
  document.addEventListener('input',event=>{if(event.target.matches?.(scanner))versions.set(event.target,(versions.get(event.target)||0)+1);},true);
  for(const event of ['pagehide','greenloop:office-locked','greenloop:signed-out'])root.addEventListener(event,()=>{live=false;epoch++;});
  root.addEventListener('greenloop:permissions-changed',()=>{epoch++;});
  function available(input,allowed){return live&&input?.isConnected&&!input.disabled&&!input.closest('[hidden]')&&allowed()&&!input.closest('tr[data-completed="yes"],tr[data-saving="yes"]');}
  function focus(input,allowed=()=>true){
    if(!available(input,allowed)||document.querySelector('dialog[open]'))return;
    const active=document.activeElement;
    // Do not interrupt a deliberate grade/technician edit or a newer scan.
    if(active&&active!==input&&active!==document.body&&active!==document.documentElement&&!active.closest('dialog')&&!(active.matches(scanner)&&!active.value.trim()))return;
    input.focus();
  }
  async function notice({input,imei,reset,isCurrent=()=>true,allowed=()=>true,...details}){
    if(!available(input,allowed)||!isCurrent())return false;
    if(reset){if(input.value.trim()!==imei)return false;reset();input.value='';}
    const version=versions.get(input)||0,stamp=epoch,row=input.closest('tr'),load=row?.dataset.loadVersion,ticket=row?.dataset.ticket;
    const valid=()=>stamp===epoch&&available(input,allowed)&&!input.value.trim()&&(versions.get(input)||0)===version&&(!row||row.dataset.loadVersion===load&&row.dataset.ticket===ticket);
    const shown=await root.GREENLOOP_IMEI_STAGE_NOTICE.show({...details,imei,isCurrent:valid,onClose:()=>{if(valid())focus(input,allowed);}});
    if(!shown&&valid())focus(input,allowed);
    return shown;
  }
  function advance(input,action,allowed=()=>true){
    if(available(input,allowed)&&document.activeElement===input&&!document.querySelector('dialog[open]'))action();
  }
  function attachTray({body,selector,allowed,createRows,clearRow,setState,loadRow}){
    const pending=new Map();
    let draining=false,suffixField=null;
    const current=(row,entry)=>live&&epoch===entry.epoch&&allowed()&&row.isConnected&&pending.get(row)===entry;
    function blank(after){
      const inputs=[...body.querySelectorAll(selector)];
      const empty=input=>!input.value&&!input.disabled&&!input.readOnly;
      const next=inputs.slice(after?inputs.indexOf(after)+1:0).find(empty)||inputs.find(empty);
      if(next)return next;
      createRows(1);
      return body.lastElementChild.querySelector(selector);
    }
    async function drain(){
      if(draining)return;
      draining=true;
      try{
        while(pending.size){
          const group=[...pending].slice(0,100);
          const active=group.filter(([row,entry])=>current(row,entry));
          try{
            if(!active.length)continue;
            const valid=()=>active.some(([row,entry])=>current(row,entry));
            const identities=await root.GREENLOOP_IMEI_CANONICAL.resolve(active.map(([,entry])=>entry.imei),valid);
            await Promise.all(active.map(async ([row,entry])=>{
              if(!current(row,entry))return;
              const identity=identities.get(entry.imei);
              if(!identity){setState(row,'Phone check stopped. Press Enter to retry.','is-error');return;}
              const input=row.querySelector(selector);
              input.value=identity.imei;
              const duplicate=[...body.querySelectorAll(selector)].some(other=>{
                const otherRow=other.closest('tr');
                if(other===input||other.value!==identity.imei||otherRow.classList.contains('is-error'))return false;
                const queued=pending.get(otherRow);
                return !queued||queued.identity===identity.imei;
              });
              if(duplicate){setState(row,'Duplicate IMEI in this tray.','is-error');return;}
              entry.identity=identity.imei;
              row.dataset.loading='';
              try{await loadRow(row,{rapid:true,isCurrent:()=>current(row,entry)});}
              catch(error){if(current(row,entry))setState(row,error.message||'Could not load this phone. Press Enter to retry.','is-error');}
            }));
          }catch(error){
            for(const [row,entry] of active)if(current(row,entry))
              setState(row,error.message||'Could not check the phone identity. Press Enter to retry.','is-error');
          }finally{
            for(const [row,entry] of group){
              if(pending.get(row)!==entry)continue;
              pending.delete(row);
              row.dataset.loading='';
              row.querySelector(selector).readOnly=false;
            }
          }
        }
      }finally{draining=false;}
    }
    function accept(input){
      if(!available(input,allowed)||input.readOnly||!/^\d{15}$/.test(input.value))return false;
      const row=input.closest('tr');
      pending.set(row,{imei:input.value,epoch});
      input.readOnly=true;
      row.dataset.loading='yes';
      setState(row,'Loading…','is-loading');
      if(document.activeElement===input){suffixField=blank(input);suffixField.focus();}
      void drain();
      return true;
    }
    body.addEventListener('input',event=>{
      const input=event.target.closest(selector);
      if(!input||!allowed()||input.readOnly)return;
      if(input===suffixField)suffixField=null;
      input.value=input.value.replace(/\D/g,'').slice(0,15);
      clearRow(input.closest('tr'));
      accept(input);
    });
    body.addEventListener('pointerdown',()=>{suffixField=null;});
    body.addEventListener('keydown',event=>{
      const input=event.target.closest(selector);
      if(!input||!allowed())return;
      if((event.key==='Enter'||event.key==='Tab')&&input===suffixField&&!input.value){suffixField=null;event.preventDefault();return;}
      if(event.key==='Enter'||event.key==='Tab'&&input.readOnly){
        event.preventDefault();
        if(event.key==='Enter')accept(input);
      }
    });
    for(const type of ['pagehide','greenloop:signed-out','greenloop:office-locked','greenloop:permissions-changed']){
      root.addEventListener(type,()=>{
        for(const [row] of pending){
          row.dataset.loading='';
          row.querySelector(selector).readOnly=false;
          if(live&&allowed()&&row.isConnected)setState(row,'Phone check stopped. Press Enter to retry.','is-error');
        }
        pending.clear();
      });
    }
    return {
      get busy(){return pending.size>0;},
      scan(imei){
        if(!live||!allowed()||!/^\d{15}$/.test(imei))return false;
        const active=document.activeElement;
        const input=body.contains(active)&&active.matches(selector)&&!active.value&&!active.disabled?active:blank();
        input.value=imei;
        clearRow(input.closest('tr'));
        return accept(input);
      }
    };
  }
  root.GREENLOOP_SCAN_READY={focus,notice,advance,attachTray};
})(window);
