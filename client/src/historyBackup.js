import {useEffect,useState} from "react";

let database;
function store(mode,callback) {
  database ??= new Promise((resolve,reject)=>{
    const request=indexedDB.open("jm-ledger",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("receipts");
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  return database.then(db=>new Promise((resolve,reject)=>{
    const tx=db.transaction("receipts",mode);
    const result=callback(tx.objectStore("receipts"));
    tx.oncomplete=()=>resolve(result?.result);
    tx.onabort=()=>reject(tx.error);
  }));
}
const read=key=>store("readonly",s=>s.get(key));
const write=(key,value)=>store("readwrite",s=>s.put(value,key));
const pending=()=>store("readonly",s=>s.getAllKeys(IDBKeyRange.bound("pending:","pending;")));

async function backup(api) {
  const stamp=await read("stamp");
  if(stamp && Date.now()-stamp<86400000) return stamp;
  let after=await read("cursor") || "0";
  for(;;) {
    const response=await fetch(api+"/api/history/backup?after="+after,{credentials:"include"});
    if(!response.ok) throw Error();
    const rows=await response.json();
    if(rows.length) {
      after=rows.at(-1).cursor;
      await store("readwrite",s=>{
        for(const row of rows)s.put(row.token,"copy:"+row.cursor);
        s.put(after,"cursor");
      });
    }
    if(rows.length<25) break;
  }
  const now=Date.now();
  await write("stamp",now);
  return now;
}

export function useHistoryBackup(api,active) {
  const [warning,setWarning]=useState("");
  const [notice,setNotice]=useState("");
  const [stamp,setStamp]=useState(null);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    if(!active)return;
    let busy=false,closed=false;
    async function sync(){
      if(busy||closed)return;
      busy=true;
      try {
        const keys=await pending();
        for(const key of keys) {
          const token=await read(key);
          if(!token)continue;
          const res=await fetch(api+"/api/history/sync",{method:"POST",credentials:"include",
            headers:{"Content-Type":"application/json"},body:JSON.stringify({token})});
          if(!res.ok)throw Error();
          await store("readwrite",s=>s.delete(key));
          await write("stamp",0);
        }
        if(keys.length)setRevision(n=>n+1);
        setStamp(await backup(api));
        setWarning("");
      } catch {
        const count=await pending().then(keys=>keys.length).catch(()=>null);
        setWarning(count ? count+" PDF(s) com histórico pendente. Sincronização automática neste navegador." :
          "Backup ou histórico indisponível. A geração de PDFs continua liberada.");
      } finally {busy=false;}
    }
    sync();
    const timer=setInterval(sync,60000);
    window.addEventListener("online",sync);
    return ()=>{closed=true;clearInterval(timer);window.removeEventListener("online",sync);};
  },[api,active]);

  async function pdfBlob(response) {
    const blob=await response.blob();
    const size=Number(response.headers.get("X-History-Length"));
    if(response.headers.has("X-History-Unchecked"))setNotice("Não foi possível verificar pedidos duplicados nesta geração.");
    if(size){
      const token=await blob.slice(0,size).text();
      try {
        await write("pending:"+crypto.randomUUID(),token);
        setWarning("Histórico pendente. Mantenha este navegador aberto para sincronizar.");
      } catch {setNotice("PDF gerado sem registro: armazenamento local indisponível. Anote o lote.");}
      return blob.slice(size,blob.size,"application/pdf");
    }
    // Keep an encrypted copy of new batches without waiting for the daily check.
    write("stamp",0).catch(()=>setWarning("Backup local indisponível."));
    return blob;
  }
  async function restore() {
    if(!window.confirm("Reenviar os registros da cópia deste navegador? Os lotes existentes serão preservados."))return;
    const keys=await store("readonly",s=>s.getAllKeys(IDBKeyRange.bound("copy:","copy;")));
    for(const key of keys) {
      const token=await read(key);
      const res=await fetch(api+"/api/history/sync",{method:"POST",credentials:"include",
        headers:{"Content-Type":"application/json"},body:JSON.stringify({token})});
      if(!res.ok)throw Error("Recuperação incompleta. Verifique a conexão e a chave do backup.");
    }
    setRevision(n=>n+1);
    setNotice("Recuperação concluída. Registros conferidos: "+keys.length+".");
  }
  return {pdfBlob,warning,notice,stamp,revision,restore};
}
