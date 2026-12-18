(function (window) {
 'use strict';
 var state=null,token='',timer=null,pending=null,locked=false,generation=0,accessEpoch=0,failedChecks=0,reloading=false;
 var nativeFetch=window.fetch && window.fetch.bind(window);
 function config(){return window.GREENLOOP_CONFIG || window.GREENLOOP_TV_CONFIG || {};}
 function schedule(){
  window.clearTimeout(timer);
  if(!token||document.hidden||reloading)return;
  var interval=locked&&failedChecks
   ? Math.min(60000,5000*Math.pow(2,Math.min(Math.max(0,failedChecks-1),4)))+Math.floor(Math.random()*1000)
   : state&&state.mode==='office'?10000:60000;
  timer=window.setTimeout(function(){check(token,function(){});},interval);
 }
 function lock(message){
  if(locked){
   var status=document.querySelector('.office-lock-message');
   if(status&&message)status.textContent=message;
   return;
  }
  locked=true;generation++;accessEpoch++;
  window.clearTimeout(timer);
  if(window.GREENLOOP_GET_CLIENT){try{var client=window.GREENLOOP_GET_CLIENT();if(client.removeAllChannels)client.removeAllChannels();}catch(ignore){}}
  var event=document.createEvent('Event');event.initEvent('greenloop:office-locked',false,false);window.dispatchEvent(event);
  function paint(){
   if(!document.body||!locked)return;
   var shell=document.createElement('main');shell.className='office-access-lock';
   shell.innerHTML='<section class="office-access-lock-card"><span class="office-lock-icon" aria-hidden="true">&#128274;</span><p class="panel-kicker">GREENLOOP ACCESS</p><h1>Office access only</h1><p class="office-lock-message"></p><div><button type="button" class="primary-button office-recheck">Check connection</button><button type="button" class="secondary-button office-signout">Sign out</button></div></section>';
   shell.querySelector('.office-lock-message').textContent=message||'Please connect to the approved office network.';
   shell.querySelector('.office-recheck').onclick=function(){check(token,function(){});};
   shell.querySelector('.office-signout').onclick=function(){window.clearTimeout(timer);token='';try{api.reset();if(window.GREENLOOP_CLEAR_SESSION)window.GREENLOOP_CLEAR_SESSION();if(window.GREENLOOP_TV_API&&window.GREENLOOP_TV_API.logout)window.GREENLOOP_TV_API.logout(function(){});var c=window.GREENLOOP_GET_CLIENT&&window.GREENLOOP_GET_CLIENT();if(c)c.auth.signOut({scope:'local'});}catch(ignore){}window.location.replace('index.html');};
   while(document.body.firstChild)document.body.removeChild(document.body.firstChild);document.body.appendChild(shell);
  }
  if(document.body)paint();else document.addEventListener('DOMContentLoaded',paint);
  schedule();
 }
 function check(accessToken,callback){
  if(!callback)return new Promise(function(resolve){check(accessToken,resolve);});
  if(!accessToken||reloading){callback(false);return;}
  var callbacks=[callback];
  if(token!==accessToken){
   if(pending&&!locked&&pending.generation===generation)callbacks=pending.callbacks.splice(0).concat(callback);
   generation++;token=accessToken;failedChecks=0;
  }
  if(pending&&pending.generation===generation){pending.callbacks.push(callback);return;}
  window.clearTimeout(timer);
  var request={generation:generation,callbacks:callbacks};
  pending=request;
  var xhr=new window.XMLHttpRequest(),c=config();
  xhr.open('POST',String(c.supabaseUrl||'').replace(/\/$/,'')+'/rest/v1/rpc/get_my_office_access_v1',true);
  xhr.setRequestHeader('apikey',c.supabaseAnonKey||'');xhr.setRequestHeader('Authorization','Bearer '+token);xhr.setRequestHeader('Content-Type','application/json');xhr.timeout=10000;
  function done(value){
   if(pending!==request){request.callbacks.splice(0).forEach(function(fn){fn(false);});return;}
   pending=null;
   if(request.generation!==generation){
    // A newer token, sign-out, or an authoritative office lock invalidated this reply.
    request.callbacks.splice(0).forEach(function(fn){fn(false);});
    return;
   }
   if(!value||typeof value.allowed!=='boolean'||['anywhere','office'].indexOf(value.mode)<0){
    failedChecks++;
    lock('Office verification is temporarily unavailable. We will check again automatically.');
   }else{
    failedChecks=0;state=value;api.state=value;
    if(!value.allowed)lock(value.configured?'Please connect to the approved office network.':'Ask your administrator to verify the office network.');
    else if(locked){
     // Only a new server approval may reopen a previously locked page.
     reloading=true;window.location.reload();
    }
   }
   schedule();
   request.callbacks.splice(0).forEach(function(fn){fn(Boolean(value&&value.allowed===true&&!locked));});
  }
  xhr.onload=function(){var value;try{value=JSON.parse(xhr.responseText);}catch(ignore){}done(xhr.status===200?value:null);};xhr.onerror=xhr.ontimeout=function(){done(null);};xhr.send('{}');
 }
 function protectedUrl(url){var base=String(config().supabaseUrl||'').replace(/\/$/,'');return base&&url.indexOf(base+'/')===0&&/\/(rest|storage|functions)\/v1\//.test(url);}
 function denied(){return new Response(JSON.stringify({code:'42501',message:'Office access only. Please connect to the office network.',details:'GREENLOOP_OFFICE_ONLY'}),{status:403,headers:{'Content-Type':'application/json'}});}
 var api={check:check,lock:lock,reset:function(){generation++;accessEpoch++;token='';state=null;locked=false;failedChecks=0;reloading=false;pending=null;api.state=null;window.clearTimeout(timer);},state:null,fetch:nativeFetch&&function(input,options){
  var url=typeof input==='string'?input:input.url,protectedRequest=protectedUrl(url)&&url.indexOf('/rpc/get_my_office_access_v1')<0,stamp=accessEpoch;
  if(locked&&protectedRequest)return Promise.resolve(denied());
  return nativeFetch(input,options).then(function(response){
   if(protectedRequest&&(locked||stamp!==accessEpoch))return denied();
   if(protectedRequest&&response.status===403)return response.clone().json().catch(function(){return {};}).then(function(body){
    if(stamp!==accessEpoch)return denied();
    if(body.details==='GREENLOOP_OFFICE_ONLY'){lock(body.message);return denied();}
    return response;
   });
   return response;
  });
 }};
 window.GREENLOOP_OFFICE=api;
 window.addEventListener('focus',function(){if(token)check(token,function(){});});
 window.addEventListener('online',function(){if(token)check(token,function(){});});
 window.addEventListener('offline',function(){if(state&&state.mode==='office')lock('Connect to the office network to continue.');});
 document.addEventListener('visibilitychange',function(){if(!document.hidden&&token)check(token,function(){});else window.clearTimeout(timer);});
})(window);
