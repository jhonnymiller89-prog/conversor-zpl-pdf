import React from "react";
import {UploadCloud, FolderOpen, Store, FileText, FileSpreadsheet, Eye, X, Pencil, Check, ShieldCheck, ArrowDownToLine} from "lucide-react";

export function DropZone({inputRef,isDragging,setIsDragging,selectFiles}) {
  return <>
    <input hidden type="file" multiple accept=".zip,.txt,.zpl,.xlsx" ref={inputRef}
      onChange={e=>{selectFiles(e.target.files);e.target.value="";}}/>
    <button className={"central-drop"+(isDragging?" active":"")} onClick={()=>inputRef.current.click()}
      onDragOver={e=>{e.preventDefault();setIsDragging(true);}} onDragLeave={()=>setIsDragging(false)}
      onDrop={e=>{e.preventDefault();setIsDragging(false);selectFiles(e.dataTransfer.files);}}>
      <UploadCloud size={40}/><span><strong>Arraste as etiquetas e planilhas aqui</strong>ZIP, ZPL, TXT e XLSX</span>
      <b><FolderOpen size={19}/>Selecionar arquivos</b>
    </button>
  </>;
}

export function BatchTable({analysis,sheets,labels,updateStore,previewInput,isWorking,remove}) {
  const {links,stores,labelsCount}=analysis;
  return <section className="central-box">
    <h2>Conferência automática</h2>
    <div className="central-row green" role="status"><Check size={20}/>{sheets.length+labels.length} arquivos processados <b>100%</b></div>
    <progress max={labelsCount} value={analysis.audit.matched}/>
    <div className="batch-scroll">
      <table><thead><tr>{["Loja","Marketplace","Etiquetas","Planilha","Status",""].map(h=><th key={h}>{h}</th>)}</tr></thead>
      <tbody>{sheets.map(({id,file},i)=>{
        const rows=links.filter(l=>l.sheetIndex===i);
        const names=stores.filter(s=>rows.some(r=>r.storeId===s.id));
        const sources=new Set(rows.map(r=>r.fileIndex));
        const shared=links.some(l=>l.sheetIndex!==i && sources.has(l.fileIndex));
        const display=key=>[...new Set(names.map(s=>s[key]||"A confirmar"))].join(", ");
        return <tr key={id}>
          <td><Store size={17}/> <strong>{display("name")}</strong><small title={file.name}>Lote {i+1} · {file.name}</small></td>
          <td>{display("marketplace")}</td>
          <td title={[...sources].map(j=>labels[j].file.name).join(", ")}><FileText size={17}/> {rows.length}</td>
          <td title={file.name}><FileSpreadsheet size={17}/> {rows.length}</td>
          <td><span className="compatible"><Check size={15}/> Compatível</span></td>
          <td><button title={"Visualizar lote "+(i+1)} disabled={!!isWorking} onClick={()=>previewInput(i)}><Eye size={19}/></button>
            <button title={shared?"Arquivo compartilhado entre lotes":"Remover lote "+(i+1)} disabled={shared||!!isWorking}
              onClick={()=>remove([id,...Array.from(sources,j=>labels[j].id)])}><X size={19}/></button></td>
        </tr>;
      })}</tbody></table>
    </div>
    <div className="central-row"><ShieldCheck className="green" size={20}/>Sem duplicatas no lote
      <b>{sheets.length} {sheets.length===1?"lote":"lotes"} · {labelsCount} pedidos</b></div>
    <details open={stores.some(s=>!s.name||!s.marketplace)}>
      <summary>Conferir remetentes e editar lojas</summary>
      {stores.map(store=><div key={store.id} className="report-store">
        <strong>{store.orders} pedido(s) · {store.source}</strong>
        {store.image && <img src={store.image} alt="Remetente original"/>}
        <label>Loja<input type="text" disabled={!!isWorking} maxLength={60} value={store.name} onChange={e=>updateStore(store.id,"name",e.target.value)}/></label>
        <label>Marketplace<input type="text" disabled={!!isWorking} maxLength={30} value={store.marketplace} onChange={e=>updateStore(store.id,"marketplace",e.target.value)}/></label>
      </div>)}
    </details>
  </section>;
}

export function PrintOptions({names,operator,setOperator,edit,packing,includeReport,setIncludeReport,split,setSplit,isWorking,blocked,preview,generate}) {
  return <section className="central-box" inert={!!isWorking}>
    <div className="choice-columns">
      <div><h2>Operador <button title="Gerenciar operadores" onClick={edit}><Pencil size={15}/></button></h2>
        <div className="choice-row">{names.map(name=><label key={name}><input type="radio" name="op" checked={operator===name} onChange={()=>setOperator(name)}/>{name}</label>)}</div>
      </div>
      {packing && <div><h2>Formato de saída</h2>
        <div className="choice-row">
          <label><input type="radio" name="split" checked={!split} onChange={()=>setSplit(false)}/>PDF único</label>
          <label><input type="radio" name="split" checked={split} onChange={()=>setSplit(true)}/>Um PDF por loja</label>
        </div>
      </div>}
    </div>
    <div className="central-actions">
      {packing && <label><input type="checkbox" checked={includeReport} onChange={e=>setIncludeReport(e.target.checked)}/>Incluir relatório por loja</label>}
      <button className="secondary-button" disabled={blocked||!!isWorking} onClick={preview}><Eye size={19}/>Pré-visualizar</button>
      <button className="primary-button" disabled={!operator||blocked||!!isWorking} onClick={generate}><ArrowDownToLine size={19}/>Gerar PDF e baixar</button>
    </div>
  </section>;
}
