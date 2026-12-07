/* Keep the department's public name consistent, including legacy display text. */
(function(root){
  "use strict";
  const legacy=/\bframe[\s_\u2010-\u2015-]+(?:department|dept)\b/gi;
  const legacyDestination=/\b((?:sent|routed|returned|moved) to )frame\b(?=$|[.,;:!?])/gi;
  const display=value=>String(value??"").replace(legacy,"B-DEPT").replace(legacyDestination,"$1B-DEPT");
  root.GREENLOOP_B_DEPT_LABEL=display;

  const document=root.document;
  if(!document) return;
  const excluded="script, style, textarea, [contenteditable]:not([contenteditable='false'])";
  const attributes=["title","aria-label","aria-description","aria-valuetext","placeholder","alt","label"];

  function normalize(node){
    if(node.nodeType===3){
      const parent=node.parentElement;
      if(!parent || parent.closest(excluded)) return;
      const value=display(node.data);
      if(value===node.data) return;
      // An option without an explicit value submits its original label.
      const option=parent.closest("option");
      if(option && !option.hasAttribute("value")) option.value=option.value;
      node.data=value;
      return;
    }
    if(node.nodeType!==1 || node.closest(excluded)) return;
    for(const attr of attributes){
      const old=node.getAttribute(attr);
      if(old===null) continue;
      const value=display(old);
      if(value!==old) node.setAttribute(attr,value);
    }
  }

  function normalizeTree(node){
    normalize(node);
    if(node.nodeType!==1 || node.closest(excluded)) return;
    const { SHOW_ELEMENT, SHOW_TEXT, FILTER_REJECT, FILTER_ACCEPT }=root.NodeFilter;
    const walker=document.createTreeWalker(node,SHOW_ELEMENT|SHOW_TEXT,{
      acceptNode:child=>child.nodeType===1 && child.matches(excluded)?FILTER_REJECT:FILTER_ACCEPT
    });
    while(walker.nextNode()) normalize(walker.currentNode);
  }

  const observer=new MutationObserver(changes=>{
    for(const change of changes){
      if(change.type==="childList") change.addedNodes.forEach(normalizeTree);
      else normalize(change.target);
    }
  });
  normalizeTree(document.documentElement);
  observer.observe(document.documentElement,{
    subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:attributes
  });
})(typeof window!=="undefined"?window:globalThis);
