/* Google Drive storage. This browser remembers the access grant until Google's expiry. */
const Drive = (()=>{
  const api='https://www.googleapis.com/drive/v3', upload='https://www.googleapis.com/upload/drive/v3';
  const sessionKey='momoLibraryDriveSession',legacyKey='momoDriveTabSession';
  let token=null, expires=0, folder=null, index=new Map();
  function readSession(storage,key){
    try{return JSON.parse(storage.getItem(key))}catch{return null}
  }
  function saveSession(){
    localStorage.setItem(sessionKey,JSON.stringify({token,expires,folder}));
    try{sessionStorage.removeItem(legacyKey)}catch{}
  }
  function resetSession(){
    token=null;expires=0;folder=null;index.clear();
    try{sessionStorage.removeItem(legacyKey)}catch{}
  }
  function clearSession(force=false){
    try{
      if(force||readSession(localStorage,sessionKey)?.token===token)localStorage.removeItem(sessionKey);
    }catch{}
    resetSession();
  }
  async function resume(){
    const shared=readSession(localStorage,sessionKey);
    const saved=shared??readSession(sessionStorage,legacyKey);
    if(!saved?.token||!saved.folder||!(Date.now()<saved.expires)){
      if(shared&&readSession(localStorage,sessionKey)?.token===shared.token)clearSession(true);
      else resetSession();
      return false;
    }
    ({token,expires,folder}=saved);
    try{
      await refresh();
      if(!shared)try{saveSession()}catch{}
      return true;
    }catch{
      resetSession();
      return false;
    }
  }
  const q=s=>"'"+String(s).replaceAll('\\','\\\\').replaceAll("'","\\'")+"'";
  const url=(base,path,params={})=>base+path+'?'+new URLSearchParams(params);
  const connected=()=>!!token&&Date.now()<expires&&!!folder;
  async function call(base,path,params={},options={}){
    if(!token||Date.now()>=expires)throw Error('Google Drive에 다시 연결하세요.');
    const r=await fetch(url(base,path,params),{...options,credentials:'omit',headers:{...options.headers,Authorization:'Bearer '+token}});
    if(r.status===401){clearSession();throw Error('Google Drive 연결이 만료되었습니다. 다시 로그인하세요.');}
    if(!r.ok){let d;try{d=await r.json()}catch{}throw Error(d?.error?.message||'Google Drive 오류 ('+r.status+')');}return r;
  }
  async function list(query){let files=[],pageToken;do{const p={q:query,fields:'nextPageToken,files(id,name,mimeType,appProperties,version,shared,ownedByMe)',pageSize:'1000',spaces:'drive'};if(pageToken)p.pageToken=pageToken;const d=await (await call(api,'/files',p)).json();files.push(...d.files);pageToken=d.nextPageToken;}while(pageToken);return files;}
  async function refresh(){if(!folder)throw Error('Google Drive 연결이 필요합니다.');const metadata=await (await call(api,'/files/'+folder,{fields:'id,ownedByMe,shared,trashed'})).json();if(!metadata.ownedByMe||metadata.shared||metadata.trashed)throw Error('비공개 개인 폴더만 사용할 수 있습니다.');const fs=await list(q(folder)+' in parents and trashed=false');index=new Map(fs.filter(f=>f.appProperties?.momoKey).map(f=>[f.appProperties.momoKey,f]));}
  async function connect(clientId){
    if(!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId))throw Error('올바른 웹 OAuth 클라이언트 ID를 입력하세요.');
    if(!window.google?.accounts?.oauth2)throw Error('Google 로그인 라이브러리를 불러오지 못했습니다. 다시 시도하세요.');
    const response=await new Promise((resolve,reject)=>{const client=google.accounts.oauth2.initTokenClient({client_id:clientId,scope:'https://www.googleapis.com/auth/drive.file',include_granted_scopes:false,callback:r=>r.error?reject(Error(r.error_description||r.error)):resolve(r),error_callback:e=>reject(Error(e.message||e.type||'Google 로그인 창 오류'))});client.requestAccessToken({prompt:'select_account'});});
    token=response.access_token;expires=Date.now()+Number(response.expires_in||3600)*1000-30000;folder=null;index.clear();
    try{const fs=await list("trashed=false and mimeType='application/vnd.google-apps.folder' and appProperties has { key='momoLibrary' and value='v1' }");if(fs.length>1)throw Error('모모 라이브러리 폴더가 여러 개입니다. 중복 폴더를 확인하세요.');
      if(fs.length){if(!fs[0].ownedByMe||fs[0].shared)throw Error('공유된 폴더는 사용할 수 없습니다.');folder=fs[0].id;}
      else {const r=await call(api,'/files',{fields:'id'}, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'모모 라이브러리',mimeType:'application/vnd.google-apps.folder',appProperties:{momoLibrary:'v1'}})});folder=(await r.json()).id;}
      await refresh();try{saveSession()}catch{}return folder;
    }catch(e){clearSession();throw e;}
  }
  function disconnect(){clearSession(true);}
  async function uploadLarge(path,method,meta,blob){
    const init=await call(upload,path,{uploadType:'resumable',fields:'id,name,mimeType,version,appProperties'},{
      method,headers:{'Content-Type':'application/json','X-Upload-Content-Type':blob.type,'X-Upload-Content-Length':String(blob.size)},
      body:JSON.stringify(meta)
    });
    const location=init.headers.get('Location');
    if(!location||new URL(location).origin!==new URL(upload).origin)throw Error('Google Drive 업로드 세션을 열지 못했습니다.');
    let offset=0, failures=0, probe=false;
    while(failures<4){
      if(!connected())throw Error('Google Drive에 다시 연결하세요.');
      const range=probe?'bytes */'+blob.size:'bytes '+offset+'-'+(blob.size-1)+'/'+blob.size;
      const response=await fetch(location,{
        method:'PUT',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Range':range,'Content-Type':blob.type},
        body:probe?undefined:blob.slice(offset,blob.size,blob.type)
      }).catch(()=>null);
      if(response?.ok)return response.json();
      if(response?.status===308){
        const received=response.headers.get('Range')?.match(/^bytes=0-(\d+)$/);
        const next=received?Number(received[1])+1:0;
        failures=next>offset?0:failures+1;
        if(next>=blob.size)throw Error('Google Drive 업로드 완료를 확인하지 못했습니다.');
        offset=next;probe=false;
        continue;
      }
      if(response&&response.status<500){
        if(response.status===401)clearSession();
        throw Error('Google Drive 업로드 실패 ('+response.status+'). 다시 연결하거나 저장 공간을 확인하세요.');
      }
      failures++;
      probe=true;
      await new Promise(resolve=>setTimeout(resolve,250*2**failures));
    }
    throw Error('Google Drive 연결이 불안정합니다. 원본 파일을 다시 저장해 주세요.');
  }
  const bucket={
    async get(key){const f=index.get(key);if(!f)return null;const r=await call(api,'/files/'+f.id,{alt:'media'});const blob=await r.blob();return {etag:String(f.version),json:()=>blob.text().then(JSON.parse),body:blob.stream(),writeHttpMetadata(h){h.set('content-type',f.mimeType||blob.type||'application/octet-stream')}};},
    async list({prefix='',cursor}={}){await refresh();const keys=[...index.keys()].filter(k=>k.startsWith(prefix)).sort();const start=Number(cursor||0),end=start+1000;return {objects:keys.slice(start,end).map(key=>({key})),truncated:keys.length>end,cursor:String(end)};},
    async put(key,value,opts={}){const f=index.get(key);if(opts.onlyIf?.etagMatches&&String(f?.version)!==opts.onlyIf.etagMatches)return null;if(opts.onlyIf?.etagDoesNotMatch==='*'&&f)return null;
      const type=opts.httpMetadata?.contentType||'application/json',extension=key.startsWith('character/')?'.charx':key.startsWith('documents/')?'.bin':type.startsWith('image/')?'.'+type.split('/')[1].replace('jpeg','jpg'):'.json';
      const name=key==='metadata/catalog.json'?'카테고리와 태그.json':key.replace('/','-')+extension;
      const meta={name,mimeType:type,appProperties:{momoKey:key}};if(!f)meta.parents=[folder];
      const path='/files'+(f?'/'+f.id:''),method=f?'PATCH':'POST';
      const payload=value instanceof Blob?value:new Blob([value],{type});
      let data;
      if(payload.size>5*1024*1024){
        data=await uploadLarge(path,method,meta,payload);
      }else{
        const boundary='momo_'+crypto.randomUUID();
        const body=new Blob(['--'+boundary+'\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n',JSON.stringify(meta),'\r\n--'+boundary+'\r\nContent-Type: '+type+'\r\n\r\n',payload,'\r\n--'+boundary+'--\r\n']);
        const r=await call(upload,path,{uploadType:'multipart',fields:'id,name,mimeType,version,appProperties'}, {method,headers:{'Content-Type':'multipart/related; boundary='+boundary},body});
        data=await r.json();
      }
      index.set(key,data);
      return data;
    },
    async delete(keys){for(const key of Array.isArray(keys)?keys:[keys]){const f=index.get(key);if(!f)continue;await call(api,'/files/'+f.id,{}, {method:'PATCH',headers:{'Content-Type':'application/json'},body:'{"trashed":true}'});index.delete(key);}}
  };
  globalThis.addEventListener?.('storage',event=>{
    if(event.key!==sessionKey||!token)return;
    const updated=readSession(localStorage,sessionKey);
    if(!updated||updated.folder!==folder){
      resetSession();
      globalThis.dispatchEvent(new Event('momo-drive-disconnected'));
    }
  });
  return {bucket,connect,resume,disconnect,connected,refresh,folder:()=>folder};
})();
export {Drive};
