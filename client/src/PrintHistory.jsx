import React,{useEffect,useState} from "react";
import {ChevronDown,ChevronRight,ChevronLeft,FileSpreadsheet,RefreshCw,LogOut,FilterX,ArchiveRestore} from "lucide-react";
import "./history.css";

const empty={q:"",op:"",store:"",market:"",from:"",to:"",page:1};
const choices={op:"Operador",store:"Loja",market:"Marketplace"};

async function request(api,params,signal) {
  const response=await fetch(api+"/api/history?"+new URLSearchParams(params),{credentials:"include",signal});
  if (!response.ok) {
    const data=await response.json().catch(()=>null);
    throw new Error(data?.error || "Não foi possível consultar o histórico.");
  }
  return params.format ? response.blob() : response.json();
}

export default function PrintHistory({api,logout,backup}) {
  const [filters,setFilters]=useState(empty);
  const [version,refresh]=useState(0);
  const [data,setData]=useState(null);
  const [detail,setDetail]=useState(null);
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [exporting,setExporting]=useState(false);
  const [restoring,setRestoring]=useState(false);
  function change(key,value){
    setFilters({...filters,page:1,[key]:value});
  }
  useEffect(()=>{
    const controller=new AbortController();
    setError(""); setBusy(true); setDetail(null);
    const timer=setTimeout(()=>{
      request(api,filters,controller.signal).then(setData).catch(e=>{
        if(!controller.signal.aborted){setError(e.message);setData(null);}
      }).finally(()=>{if(!controller.signal.aborted)setBusy(false);});
    },200);
    return ()=>{clearTimeout(timer); controller.abort();};
  },[filters,version,backup.revision]);

  async function exportExcel(){
    setExporting(true);setError("");
    try {
      const blob=await request(api,{...filters,format:"xlsx"});
      const a=document.createElement("a");
      a.href=URL.createObjectURL(blob);
      a.download="historico-impressoes.xlsx";
      document.body.append(a);a.click();a.remove();
      setTimeout(()=>URL.revokeObjectURL(a.href),60000);
    } catch(e){setError(e.message);}
    finally{setExporting(false);}
  }
  const stats=data?.stats || [];
  const total=field=>stats.reduce((n,r)=>n+r[field],0);
  const pages=Math.ceil(total("records")/20);
  return <section className="ledger">
    <header>
      <div><strong>JM MULTIMARCAS</strong><h1>Histórico de impressões</h1>
        <small>Gerações de PDF · Horário de Brasília</small></div>
      <div className="ledger-tools">
        <button title="Atualizar" aria-label="Atualizar" onClick={()=>refresh(v=>v+1)}><RefreshCw size={17}/></button>
        <button className="export" disabled={busy||exporting||!stats.length} onClick={exportExcel}><FileSpreadsheet size={18}/>{exporting?"Exportando…":"Exportar Excel"}</button>
        <button title="Sair" aria-label="Sair" onClick={logout}><LogOut size={17}/></button>
      </div>
    </header>
    <div className="ledger-filters">
      <label>Buscar pedido<input type="search" placeholder="ID ou rastreio" value={filters.q} onChange={e=>change("q",e.target.value)}/></label>
      {Object.entries(choices).map(([key,label])=><label key={key}>{label}
        <select value={filters[key]} onChange={e=>change(key,e.target.value)}>
          <option value="">Todos</option>
          {data?.options[key]?.map(s=><option key={s}>{s}</option>)}
        </select></label>)}
      {["from","to"].map(key=><label key={key}>{key==="from"?"De":"Até"}<input type="date" value={filters[key]} onChange={e=>change(key,e.target.value)}/></label>)}
      <button title="Limpar filtros" aria-label="Limpar filtros" onClick={()=>setFilters(empty)}><FilterX size={18}/></button>
    </div>
    {data && <div className="history-space">
      <span>Banco de dados · {(data.bytes/1e6).toFixed(1)} de {data.limit/1e6} MB (estimativa)</span>
      <meter aria-label="Armazenamento" value={data.bytes} max={data.limit} high={data.limit*.8} optimum={0}/>
      {backup.stamp>0 && <small>Backup local · {new Date(backup.stamp).toLocaleString("pt-BR")}</small>}
      {backup.stamp>0 && <button title="Restaurar backup local" aria-label="Restaurar backup local" disabled={restoring}
        onClick={async()=>{
          setRestoring(true);
          try {await backup.restore();} catch(e){setError(e.message);} finally{setRestoring(false);}
        }}><ArchiveRestore size={16}/>{restoring?"Restaurando…":null}</button>}
      {data.bytes>=data.limit*.8 && <strong role="alert">Uso de pelo menos 80%. Exporte o histórico e confira a cota no Neon.</strong>}
    </div>}
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">Consultando histórico…</p>}
    {!busy && data && (stats.length ? <>
      <div className="ledger-summary">
        {[["PDFs gerados",total("batches")],["Pedidos nos lotes",total("count")],["Unidades identificadas",stats.every(s=>s.units==null)?"—":total("units")],["Operadores",stats.length]].map(([key,value])=>
          <div key={key}><small>{key}</small><b>{value}</b></div>)}
      </div>
      <h2>Produtividade por operador</h2>
      {stats.map(s=><div className="op-stat" key={s.op}>
        <b>{s.op}</b><span><i style={{width:100*s.count/stats[0].count+"%"}}/></span>
        <small>{s.batches} PDF · {s.count} pedidos · {s.units??"—"} un.{s.partial?" (parcial)":""}</small>
      </div>)}
      <h2>Impressões por loja <small>({total("records")})</small></h2>
      <div className="ledger-scroll"><div className="ledger-table">
        <div className="ledger-row ledger-head">{["Data e hora","OP","Loja","Marketplace","Pedidos","Grupos","Unidades"].map(k=><span key={k}>{k}</span>)}</div>
        {data.rows.map(r=><React.Fragment key={r.id}>
          <button className="ledger-row" aria-expanded={detail===r.id} onClick={()=>setDetail(detail===r.id?null:r.id)}>
            <span>{r.stamp}</span><b>{r.op}</b><span>{r.store}</span><span>{r.market}</span>
            <b>{r.count}</b><span>{r.groups||"—"}</span><span>{r.units??"—"}</span>
            {detail===r.id?<ChevronDown size={18}/>:<ChevronRight size={18}/>}
          </button>
          {detail===r.id && <Orders api={api} id={r.id} search={filters.q}/>}
        </React.Fragment>)}
      </div></div>
      {pages>1 && <div className="ledger-tools">
        <button disabled={filters.page===1} aria-label="Anterior" onClick={()=>change("page",filters.page-1)}><ChevronLeft/></button>
        {filters.page} / {pages}
        <button disabled={filters.page===pages} aria-label="Próxima" onClick={()=>change("page",filters.page+1)}><ChevronRight/></button>
      </div>}
    </>:<p>Nenhuma impressão encontrada.</p>)}
  </section>;
}

function Orders({api,id,search}) {
  const [detail,setDetail]=useState(null);
  const [error,setError]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    request(api,{detail:id},controller.signal).then(setDetail).catch(e=>{if(!controller.signal.aborted)setError(e.message);});
    return ()=>controller.abort();
  },[api,id]);
  if(!detail)return <p>{error||"Carregando pedidos…"}</p>;
  const term=search.trim().toUpperCase();
  const orders=detail.orders.filter(o=>[o.orderId,o.tracking].some(v=>v.toUpperCase().includes(term)));
  return <div className="ledger-orders">
    <strong>{orders.length} de {detail.count} pedidos · {detail.products??"—"} produtos no lote</strong>
    <table><thead><tr>{["Página","ID do pedido","Rastreio","Grupo","Produtos","Unidades"].map(k=><th key={k}>{k}</th>)}</tr></thead>
      <tbody>{orders.map(o=><tr key={o.page}><td>{o.page}</td><td><b>{o.orderId||"Não identificado"}</b></td>
        <td>{o.tracking||"—"}</td><td>{o.group||"—"}</td><td>{o.products??"—"}</td><td>{o.units??"—"}</td></tr>)}</tbody>
    </table>
  </div>;
}
