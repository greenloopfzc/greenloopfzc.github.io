(function(root){
  'use strict';
  const loads=new Map(),clean=v=> (root.GREENLOOP_WORKFLOW_LABEL?.(v) ?? String(v??'')).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,''),xml=v=>clean(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
  const date=v=>v?new Date(v).toLocaleDateString('en-GB',{timeZone:'Asia/Dubai',day:'2-digit',month:'short',year:'numeric'}):'Not recorded';
  function library(name,path){if(root[name])return Promise.resolve(root[name]);if(!loads.has(name))loads.set(name,new Promise((resolve,reject)=>{const s=document.createElement('script');s.src=path;s.onload=()=>root[name]?resolve(root[name]):reject(Error('Export library unavailable.'));s.onerror=()=>{loads.delete(name);s.remove();reject(Error('Export library could not load. Retry.'));};document.head.append(s);}));return loads.get(name);}
  function check(allowed){if(!allowed())throw Error('Report access or selection changed. Reload and retry.');}
  // Two identical complete reads detect changes between paginated requests. Never export a partial page.
  let accessEpoch=0;
  async function collect(fetchPage,allowed){
    const epoch=accessEpoch,permit=allowed;allowed=()=>epoch===accessEpoch&&permit();
    async function read(){let rows=[],total=null,metadata;do{check(allowed);const page=await fetchPage(rows.length);check(allowed);if(!Array.isArray(page?.rows)||!Number.isSafeInteger(Number(page.total))||Number(page.total)<0)throw Error('Invalid report response.');if(total!==null&&total!==Number(page.total))throw Error('Stock changed during download. Retry.');total=Number(page.total);metadata=page;if(!page.rows.length&&rows.length<total)throw Error('Incomplete report. Retry.');rows.push(...page.rows);if(rows.length>total)throw Error('Invalid report row count.');}while(rows.length<total);return {...metadata,rows};}
    const a=await read(),b=await read();if(JSON.stringify(a.rows)!==JSON.stringify(b.rows)||JSON.stringify(a.totals)!==JSON.stringify(b.totals)||a.names_allowed!==b.names_allowed)throw Error('Stock changed during download. Retry.');return b;
  }
  function validate(r){if(!r||!Array.isArray(r.headers)||r.headers[0]!=='S.No'||!Array.isArray(r.rows)||r.rows.some(row=>row.length!==r.headers.length)||(r.footerRow&&r.footerRow.length!==r.headers.length))throw Error('Invalid report columns.');}
  async function pdf(r){
    validate(r);const lib=await library('PDFLib','js/vendor/pdf-lib-1.17.1.min.js'),doc=await lib.PDFDocument.create(),font=await doc.embedFont(lib.StandardFonts.Helvetica),bold=await doc.embedFont(lib.StandardFonts.HelveticaBold);
    const [W,H]=r.pdfPortrait===true?[595.28,841.89]:[841.89,595.28];
    const M=25,available=W-M*2;
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d'),pages=[];
    let page,y,widths;
    const fixed=[0,1,2],maxItems=10,sections=[];
    for(const group of r.pdfColumnGroups||[]){
      for(let i=0;i<group.columns.length;i+=maxItems){
        const label=group.columns.length>maxItems
          ? group.label+' ('+(i+1)+'-'+Math.min(i+maxItems,group.columns.length)+' of '+group.columns.length+')'
          : group.label;
        sections.push({label,indices:[...fixed,...group.columns.slice(i,i+maxItems)]});
      }
    }
    if(!sections.length){
      const indices=r.headers.map((_,i)=>i);
      for(const group of r.pdfRowGroups||[]) sections.push({...group,indices});
      if(!sections.length) sections.push({label:'',indices});
    }
    for(const table of r.appendixTables||[]){
      validate(table);
      sections.push({label:table.title,indices:table.headers.map((_,i)=>i),rows:table.rows,table});
    }
    const singlePage=r.pdfSinglePage===true&&sections.length===1;
    let size=singlePage?8.6:7,line=singlePage?9.2:10;
    doc.setTitle(clean(r.title));doc.setAuthor('Greenloop FZC');
    function measure(s,n=size){if(r.wrapWords){try{return Math.max(font.widthOfTextAtSize(s,n),bold.widthOfTextAtSize(s,n));}catch(_){}}ctx.font=n+'px Arial';return ctx.measureText(s).width;}
    function wrap(v,w,n=size){if(r.wrapWords){const result=[];for(const para of clean(v).split('\n')){let current='';for(const word of para.split(/\s+/)){if(measure(word,n)>w){if(current){result.push(current);current='';}for(const ch of word){if(current&&measure(current+ch,n)>w){result.push(current);current='';}current+=ch;}}else if(current&&measure(current+' '+word,n)>w){result.push(current);current=word;}else current+=(current?' ':'')+word;}result.push(current);}return result;}const lines=[];for(const para of clean(v).split('\n')){let s='';for(const ch of para){if(s&&measure(s+ch,n)>w){lines.push(s);s='';}s+=ch;}lines.push(s);}return lines;}
    function text(v,x,top,n=size,heavy=false,color=lib.rgb(.14,.23,.25)){const s=clean(v).replace(/[–—‑]/g,'-'),face=heavy?bold:font;try{face.encodeText(s);page.drawText(s,{x,y:top-n,size:n,font:face,color});}catch(_){canvas.width=Math.ceil(measure(s,n)*2+4);canvas.height=Math.ceil(n*3);ctx.font=(heavy?'bold ':'')+(n*2)+'px Arial';ctx.fillStyle='#233b40';ctx.textBaseline='top';ctx.fillText(s,0,0);pages.push({page,data:canvas.toDataURL('image/png'),x,y:top-n*1.5,width:canvas.width/2,height:canvas.height/2});}}
    function cells(values,height,header=false){let x=M;values.forEach((parts,i)=>{page.drawRectangle({x,y:y-height,width:widths[i],height,color:header?lib.rgb(.87,.94,.90):lib.rgb(1,1,1),borderColor:lib.rgb(.78,.84,.86),borderWidth:.4});parts.forEach((v,j)=>text(v,x+(widths[i]-measure(clean(v)))/2,y-(height-parts.length*line)/2-j*line,size,header));x+=widths[i];});y-=height;}
    for(const {label,indices,rows:sectionRows=r.rows,table=r} of sections){
      const headers=indices.map(i=>table.headers[i]);
      const weights=Array.isArray(table.columnWeights)&&table.columnWeights.length===table.headers.length
        &&table.columnWeights.every(n=>Number.isFinite(n)&&n>0)
        ?indices.map(i=>table.columnWeights[i])
        :headers.map((h,i)=>i===0?.48:table.pdfColumnGroups&&i===1?1.85
          :/IMEI|Batch|Invoice|Supplier|Customer|Code|Date|Received|Exported/.test(h)?1.5:1);
      const sum=weights.reduce((a,b)=>a+b,0);
      widths=weights.map(v=>available*v/sum);
      const summaryLines=[r.subtitle||'',...(table.summaryRows||[]),...(label?[label]:[])]
        .flatMap(summary=>wrap(summary,available,8).map(text=>({text,heavy:!!label&&summary===label})));
      const startPage=()=>{
        page=doc.addPage([W,H]);
        text('GREENLOOP FZC',M,H-(singlePage?16:20),singlePage?13:16,true);
        text(r.title,M,H-(singlePage?34:43),singlePage?11:12,true);
        text('Date: '+date(new Date())+' | '+sectionRows.length+' records',M,H-(singlePage?49:63),8);
        y=H-(singlePage?62:80);
        for(const summary of summaryLines){text(summary.text,M,y,8,summary.heavy);y-=11;}
      };
      const rows=table.footerRow?[...sectionRows,table.footerRow]:sectionRows;
      const wrapCells=values=>values.map((v,i)=>wrap(v,widths[i]-8));
      const lineCount=cells=>Math.max(...cells.map(c=>c.length));
      if(singlePage){
        const layout=()=>[wrapCells(headers),...rows.map(row=>wrapCells(indices.map(i=>row[i])))];
        const height=(grid,padding)=>grid.reduce((sum,row)=>sum+lineCount(row)*line+padding,0);
        const original=layout(),room=H-62-summaryLines.length*11-34;
        let padding=1.55;
        const scale=Math.min(1,room/height(original,padding));
        if(scale<=0)throw Error('The PDF report heading is too tall to fit.');
        if(size*scale>=(r.pdfMinFontSize??0)){
          startPage();
          size*=scale;
          line*=scale;
          padding*=scale;
          const rewrapped=layout();
          const grid=height(rewrapped,padding)<=room?rewrapped:original;
          grid.forEach((row,i)=>cells(row,lineCount(row)*line+padding,
            i===0||(i===grid.length-1&&!!table.footerRow)));
          continue;
        }
      }
      const rowPadding=singlePage&&r.pdfMinFontSize?4:10;
      const startTablePage=()=>{
        startPage();
        const heads=wrapCells(headers);
        cells(heads,lineCount(heads)*line+rowPadding,true);
      };
      startTablePage();
      for(const [index,row] of rows.entries()){
        const parts=indices.map((i,j)=>wrap(row[i],widths[j]-8)),count=Math.max(...parts.map(v=>v.length));
        let pos=0;
        while(pos<count){
          let fit=Math.floor((y-35-rowPadding)/line);
          if(fit<1||(pos===0&&count<=40&&count>fit)){startTablePage();fit=Math.floor((y-35-rowPadding)/line);}
          const take=Math.min(count-pos,fit);
          cells(parts.map(v=>v.slice(pos,pos+take)),take*line+rowPadding,index===sectionRows.length);
          pos+=take;
          if(pos<count)startTablePage();
        }
      }
    }
    for(const item of pages){const image=await doc.embedPng(item.data);item.page.drawImage(image,item);}const all=doc.getPages();all.forEach((p,i)=>{page=p;text('Page '+(i+1)+' of '+all.length,M,22,8);});return {bytes:await doc.save(),filename:filename(r,'pdf')};
  }
  const filename=(r,ext)=>'Greenloop-'+clean(r.title).replace(/[^a-z0-9_-]+/gi,'-')+'.'+ext;
  async function excel(r){
    validate(r);const Zip=await library('JSZip','js/vendor/jszip-3.10.1.min.js'),zip=new Zip(),ns='http://schemas.openxmlformats.org/',letter=i=>{let s='';for(i++;i;i=Math.floor((i-1)/26))s=String.fromCharCode(65+(i-1)%26)+s;return s;};
    function writeSheet(r,id){
      const summaryRows=r.summaryRows||[],headerRow=4+summaryRows.length,lastColumn=letter(r.headers.length-1);
      const layoutRows=[[r.title],[r.subtitle||''],['Date: '+date(new Date())],...summaryRows.map(value=>[value]),r.headers,...r.rows,...(r.footerRow?[r.footerRow]:[])];
      const rows=layoutRows.map((row,i)=>{
        const rowNumber=i+1,bold=rowNumber===1||rowNumber===headerRow||(r.footerRow&&rowNumber===layoutRows.length);
        const attributes=summaryRows.length&&rowNumber<headerRow?' ht="30" customHeight="1"':'';
        return '<row r="'+rowNumber+'"'+attributes+'>'+row.map((v,j)=>rowNumber>headerRow&&r.numericColumns?.includes(j)&&typeof v==='number'&&Number.isFinite(v)
          ? '<c r="'+letter(j)+rowNumber+'" t="n" s="'+(bold?1:0)+'"><v>'+v+'</v></c>'
          : '<c r="'+letter(j)+rowNumber+'" t="inlineStr" s="'+(bold?1:0)+'"><is><t xml:space="preserve">'+xml(v)+'</t></is></c>').join('')+'</row>';
      }).join('');
      const merged=r.sheetName||summaryRows.length?'<mergeCells count="'+(headerRow-1)+'">'+layoutRows.slice(0,headerRow-1)
        .map((_,i)=>'<mergeCell ref="A'+(i+1)+':'+lastColumn+(i+1)+'"/>').join('')+'</mergeCells>':'';
      zip.file('xl/worksheets/sheet'+id+'.xml','<worksheet xmlns="'+ns+'spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="'+headerRow+'" topLeftCell="A'+(headerRow+1)+'" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>'+r.headers.map((h,i)=>'<col min="'+(i+1)+'" max="'+(i+1)+'" width="'+(r.columnWidths?.[i]??(i===0?8:/IMEI|Batch|Supplier|Customer|Invoice/.test(h)?28:19))+'" customWidth="1"/>').join('')+'</cols><sheetData>'+rows+'</sheetData><autoFilter ref="A'+headerRow+':'+lastColumn+(r.rows.length+headerRow)+'"/>'+merged+'</worksheet>');
    }
    const sheets=[r,...(r.appendixTables||[])]
      .map((table,i)=>({id:i+1,name:i===0?'Report':table.sheetName,table}));
    for(const {id,table} of sheets){
      validate(table);
      writeSheet(id===1?table:{subtitle:r.subtitle,...table},id);
    }
    zip.file('[Content_Types].xml','<Types xmlns="'+ns+'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'+sheets.map(({id})=>'<Override PartName="/xl/worksheets/sheet'+id+'.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('')+'<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
    zip.file('_rels/.rels','<Relationships xmlns="'+ns+'package/2006/relationships"><Relationship Id="rId1" Type="'+ns+'officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    zip.file('xl/workbook.xml','<workbook xmlns="'+ns+'spreadsheetml/2006/main" xmlns:r="'+ns+'officeDocument/2006/relationships"><sheets>'+sheets.map(({id,name})=>'<sheet name="'+xml(name)+'" sheetId="'+id+'" r:id="rId'+id+'"/>').join('')+'</sheets></workbook>');
    zip.file('xl/_rels/workbook.xml.rels','<Relationships xmlns="'+ns+'package/2006/relationships">'+sheets.map(({id})=>'<Relationship Id="rId'+id+'" Type="'+ns+'officeDocument/2006/relationships/worksheet" Target="worksheets/sheet'+id+'.xml"/>').join('')+'<Relationship Id="rId'+(sheets.length+1)+'" Type="'+ns+'officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
    zip.file('xl/styles.xml','<styleSheet xmlns="'+ns+'spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" horizontal="center" vertical="center"/></xf><xf fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf></cellXfs></styleSheet>');
    return {bytes:await zip.generateAsync({type:'uint8array'}),filename:filename(r,'xlsx')};
  }
  let preview=null;
  function close(){if(preview){preview.dialog.remove();URL.revokeObjectURL(preview.url);preview=null;}}
  function download(url,name,page,cap){const a=document.createElement('a');a.href=url;a.download=name;a.dataset.capability=cap;a.dataset.capabilityPage=page;document.body.append(a);a.click();a.remove();}
  async function output(kind,r,allowed,page,cap){const epoch=accessEpoch,permit=allowed;allowed=()=>epoch===accessEpoch&&permit();check(allowed);const f=await (kind==='excel'?excel:pdf)(r);check(allowed);const url=URL.createObjectURL(new Blob([f.bytes],{type:kind==='excel'?'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'application/pdf'}));if(kind!=='view'){download(url,f.filename,page,cap);setTimeout(()=>URL.revokeObjectURL(url),30000);return;}close();const dialog=document.createElement('dialog');dialog.style.cssText='width:94vw;max-width:1200px;height:90vh;padding:16px';const heading=document.createElement('h2');heading.textContent=r.title+' — PDF View';const save=document.createElement('button');save.textContent='Download PDF';save.className='primary-button';save.dataset.capability=cap;save.dataset.capabilityPage=page;save.onclick=()=>{if(allowed())download(url,f.filename,page,cap);else close();};const exit=document.createElement('button');exit.textContent='Close';exit.className='secondary-button';exit.dataset.searchReadOnly='';exit.onclick=close;const frame=document.createElement('iframe');frame.title=r.title+' PDF';frame.src=url;frame.style.cssText='display:block;width:100%;height:75%;margin-top:12px;border:0';dialog.append(heading,save,exit,frame);dialog.addEventListener('cancel',e=>{e.preventDefault();close();});document.body.append(dialog);preview={dialog,url};dialog.showModal();}
  function buttons(attribute,page,cap){if(!root.GREENLOOP_CAN?.(cap,page))return '';return ['view','pdf','excel'].map((kind,i)=>'<button type="button" class="secondary-button" '+attribute+'="'+kind+'" data-capability="'+cap+'" data-capability-page="'+page+'">'+['PDF View','Download PDF','Download Excel'][i]+'</button>').join('');}
  function boxReport(data){const names=root.GREENLOOP_CAN_VIEW_PARTNER_NAMES===true;return {title:'Export Data - '+data.box.box_number,subtitle:'Customer: '+(names?data.box.customer_name||data.box.customer_code||'Not recorded':data.box.customer_code||'Not recorded'),headers:['S.No','IMEI','Model','GB','Grade','Color','Supplier code',...(names?['Supplier']:[]),'Stock / Batch No','Invoice','Date Received'],rows:data.lines.map((r,i)=>[r.serial_no||i+1,r.imei,r.model,r.storage_gb,r.final_grade,r.color,root.GREENLOOP_SUPPLIER_RECEIPT_LABEL?.(r.supplier_code,r.receipt_quantity,null)||r.supplier_code,...(names?[r.supplier_name]:[]),root.GREENLOOP_BATCH_LABEL?.(r.batch_number,r)||r.batch_number,r.invoice_number,date(r.received_at)])};}
  for(const e of ['greenloop:office-locked','greenloop:signed-out','greenloop:permissions-changed'])root.addEventListener(e,()=>{accessEpoch++;close();});
  root.GREENLOOP_REPORT_DOWNLOADS={date,collect,pdf,excel,output,buttons,boxReport,close};
})(window);
