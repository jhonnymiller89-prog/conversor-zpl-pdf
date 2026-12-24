import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowDownToLine,
  AlertTriangle,
  CheckCircle2,
  Eye,
  FileArchive,
  FileText,
  History,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  Pencil,
  Plus,
  RotateCw,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UploadCloud,
  UserRound,
  X
} from "lucide-react";
import "./styles.css";
import "./central.css";
import {BatchTable, DropZone, PrintOptions} from "./Central.jsx";
import PrintHistory from "./PrintHistory.jsx";
import {useHistoryBackup} from "./historyBackup.js";

const API_URL = import.meta.env.VITE_API_URL || "";
const BRAND_LOGO = "/assets/jm-cosmeticos-logo.png";
const isSheet = item => /\.xlsx$/i.test(item.file.name);
const PAGE_SIZES = [
  { value: "10x15", label: "10 x 15 cm" },
  { value: "10x10", label: "10 x 10 cm" },
  { value: "10x7", label: "10 x 7 cm" },
  { value: "10x5", label: "10 x 5 cm" }
];
const DENSITIES = [
  { value: "8", label: "203 dpi", hint: "Mais comum" },
  { value: "12", label: "300 dpi", hint: "Mais nítido" },
  { value: "24", label: "600 dpi", hint: "Alta definição" },
  { value: "6", label: "152 dpi", hint: "Legado" }
];
const ROTATIONS = ["0", "90", "180", "270"];
const SCALE_MODES = [
  { value: "fit", label: "Encaixar" },
  { value: "fill", label: "Preencher" },
  { value: "original", label: "Original" }
];
const DEFAULT_SETTINGS = {
  pageSize: "10x15",
  density: "8",
  rotation: "0",
  marginMm: 0,
  scaleMode: "fit"
};
const DEFAULT_TEMPLATE = {
  id: "jm-cosmeticos",
  name: "JM Cosméticos",
  mergePackingList: true,
  footer: {
    enabled: true,
    heightMm: 30,
    paddingMm: 3,
    showSku: true,
    showTotalItems: true,
    showQuantity: true,
    showMarker: true,
    marker: "✓",
    fontSize: "auto",
    lineSpacing: 1.08,
    textColor: "#111827"
  }
};
const FONT_SIZE_OPTIONS = [
  { value: "auto", label: "Automático" },
  { value: "small", label: "Pequeno" },
  { value: "medium", label: "Médio" },
  { value: "large", label: "Grande" }
];

function App() {
  const inputRef = useRef(null);
  const [files, setFiles] = useState([]);
  const [rawZpl, setRawZpl] = useState("");
  const [mode, setMode] = useState("upload");
  const [workspace, setWorkspace] = useState("converter");
  const showSettings = workspace === "settings";
  const showHistory = workspace === "history";
  const [operator,setOperator] = useState("");
  const [split,setSplit] = useState(false);
  const [progress,setProgress] = useState(null);
  const [includeReport,setIncludeReport] = useState(true);
  const sheets = files.filter(isSheet);
  const labels = files.filter(item=>!isSheet(item));
  const packing = sheets.length > 0;
  const [savedSettings, setSettings] = useState(loadStored("zpl-settings", DEFAULT_SETTINGS));
  const settings = packing ? DEFAULT_SETTINGS : savedSettings;
  const [template, setTemplate] = useState(loadStored("zpl-template", DEFAULT_TEMPLATE));
  const [profile, setProfile] = useState(loadStored("zpl-profile", { name: "" }));
  const [history, setHistory] = useState(loadStored("zpl-history", []));
  const [auth, setAuth] = useState({ status: "checking", user: null, error: "" });
  const backup=useHistoryBackup(API_URL,auth.status==="authenticated");
  const [isDragging, setIsDragging] = useState(false);
  const [isWorking, setIsWorking] = useState("");
  const converting = isWorking === "convert" || isWorking === "convert-single";
  const [error, setError] = useState("");
  const [analysis, setAnalysis] = useState(null);
  const [audit, setAudit] = useState(null);
  const revision = useRef(0);
  const ready = !!(labels.length || rawZpl.trim());
  const blocked = !ready || !analysis || (packing && (!audit || audit.issues.length > 0));
  useEffect(() => {
    if (!ready || auth.status !== "authenticated" || showSettings || showHistory || analysis || audit) return;
    const timer = setTimeout(analyzeInput, 350);
    return () => clearTimeout(timer);
  }, [files, rawZpl, template, savedSettings, auth.status,workspace]);
  const [previews, setPreviews] = useState([]);
  const [previewTotal,setPreviewTotal] = useState(0);
  const [selectedPreview, setSelectedPreview] = useState(null);
  const [printRequest, setPrintRequest] = useState(null);
  const [result, setResult] = useState(null);

  const hasInput = files.length > 0 || !!rawZpl.trim();
  useEffect(() => {
    checkSession();
  }, []);

  useEffect(() => {
    localStorage.setItem("zpl-settings", JSON.stringify(savedSettings));
  }, [savedSettings]);

  useEffect(() => {
    localStorage.setItem("zpl-template", JSON.stringify(template));
  }, [template]);

  useEffect(() => {
    localStorage.setItem("zpl-profile", JSON.stringify(profile));
  }, [profile]);

  useEffect(() => {
    localStorage.setItem("zpl-history", JSON.stringify(history));
  }, [history]);

  function resetSettings() {
    setSettings(DEFAULT_SETTINGS);
    setTemplate(DEFAULT_TEMPLATE);
    if (!packing) clearOutput();
  }

  function updateSetting(key, value) {
    setSettings((current) => ({ ...current, [key]: value }));
    if (!packing) clearOutput();
  }

  function updateTemplate(path, value) {
    setTemplate((current) => {
      if (path.startsWith("footer.")) {
        return {
          ...current,
          footer: {
            ...current.footer,
            [path.replace("footer.", "")]: value
          }
        };
      }

      return { ...current, [path]: value };
    });
    if (!packing) clearOutput();
  }

  async function selectFiles(fileList) {
    const incoming = Array.from(fileList || []);
    if (!incoming.length || converting) return;
    if (incoming.some(f=>!f.size || f.size>25*1024*1024 || !/\.(zpl|txt|zip|xlsx)$/i.test(f.name)))
      return setError("Use arquivos ZIP, ZPL, TXT ou XLSX não vazios de até 25 MB.");
    if (incoming.length>20) return setError("Selecione até 20 arquivos.");
    const current = revision.current;
    const accepted = [];
    try {
      for (const file of incoming) {
        const id = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))).join(".");
        if (current!==revision.current) return;
        if ([...accepted,...files].some(item=>item.id===id))
          return setError("Arquivo repetido: "+file.name+". A seleção anterior foi mantida.");
        accepted.push({id,file});
      }
    } catch {return setError("Não foi possível ler os arquivos. Tente novamente.");}
    const replace = files.length && accepted.some(isSheet) && accepted.some(item=>!isSheet(item));
    if (replace && !window.confirm("Substituir os arquivos atuais pelo novo conjunto?")) return;
    const next = replace ? accepted : [...files,...accepted];
    if (next.length>20) return setError("Limite de 20 arquivos por envio.");
    clearOutput();
    setFiles(next);
  }
  async function checkSession() {
    try {
      const response = await fetch(`${API_URL}/api/auth/session`, { credentials: "include" });
      const payload = await response.json();
      setAuth({
        status: payload.authenticated ? "authenticated" : "anonymous",
        user: payload.user || null,
        error: payload.configured ? "" : "Login ainda não configurado no servidor."
      });
    } catch {
      setAuth({ status: "anonymous", user: null, error: "Não foi possível verificar o login." });
    }
  }

  async function login(username, password) {
    setAuth((current) => ({ ...current, error: "" }));

    const response = await fetch(`${API_URL}/api/auth/login`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      throw new Error(payload?.error || "Não foi possível entrar.");
    }

    setAuth({ status: "authenticated", user: payload.user, error: "" });
  }

  async function logout() {
    await fetch(`${API_URL}/api/auth/logout`, { method: "POST", credentials: "include" }).catch(() => null);
    clearAll();
    setAuth({ status: "anonymous", user: null, error: "" });
  }

  async function analyzeInput() {
    if (packing) {
      setAudit(null);
      setPreviews([]);
      setResult(null);
    }
    const checkId = crypto.randomUUID();
    let active = true;
    let timer;
    async function poll() {
      if (!active || revision.current !== version) return;
      try {
        const response = await fetch(API_URL+"/api/analyze/"+checkId,{credentials:"include"});
        const value = await response.json();
        if (active && revision.current===version && Array.isArray(value)) setProgress(value);
      } catch { /* The analysis response is authoritative. */ }
      if (active) timer=setTimeout(poll,750);
    }
    const request = runRequest("analyze", "/api/analyze", async (response) => {
      const data = await response.json();
      if (!active || revision.current !== version) return;
      setAnalysis(data);
      setAudit(data.audit);
      setPreviews([]);
      setResult(null);
    },{checkId});
    const version = revision.current;
    if (packing) timer=setTimeout(poll,750);
    await request;
    active=false;
    clearTimeout(timer);
  }

  async function previewInput(sheetIndex) {
    await runRequest("preview", "/api/preview", async (response) => {
      const payload = await response.json();
      const list = payload.previews || [];
      setPreviewTotal(payload.previewTotal);
      setPreviews(list);
      setSelectedPreview(sheetIndex == null ? null : list[0]);
    },sheetIndex == null ? {} : {previewSheet:String(sheetIndex)});
  }
  async function convertInput(operator) {
    await runRequest("convert", "/api/convert", async (response) => {
      if (response.status === 202) {
        const payload = await response.json();
        await waitForConversionJob(payload.jobId, operator);
        return;
      }

      await savePdfResponse(response, operator);
    }, { operator });
  }

  async function convertSinglePreview(preview, operator) {
    await runRequest("convert-single", "/api/convert-label", async (response) => {
      const blob = await backup.pdfBlob(response);
      const downloadUrl = URL.createObjectURL(blob);
      const labelNumber = preview.globalIndex + 1;
      const nextResult = {
        url: downloadUrl,
        labelCount: "1",
        operator,
        sourceCount: "1",
        pageSize: response.headers.get("X-Page-Size") || currentPageSizeLabel(),
        name: `${preview.sourceName.replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "-")}-etiqueta-${labelNumber}-${settings.pageSize}.pdf`,
        createdAt: new Date().toLocaleString("pt-BR", {
          dateStyle: "short",
          timeStyle: "short"
        })
      };

      finishConversion(nextResult);
    }, { labelIndex: String(preview.globalIndex), operator });
  }

  async function waitForConversionJob(jobId, operator) {
    if (!jobId) throw new Error("Não foi possível iniciar a conversão do arquivo grande.");

    for (let attempt = 0; attempt < 180; attempt += 1) {
      await delay(2000);

      const statusResponse = await fetch(`${API_URL}/api/convert-jobs/${jobId}`, {
        credentials: "include"
      });
      const statusPayload = await statusResponse.json().catch(() => null);

      if (!statusResponse.ok) {
        throw new Error(statusPayload?.error || "Não foi possível consultar a conversão.");
      }

      if (statusPayload.status === "failed") {
        throw new Error(statusPayload.error || "Não foi possível gerar o PDF.");
      }

      setProgress([statusPayload.completed,statusPayload.labelsCount]);
      if (statusPayload.status !== "ready") continue;

      const downloadResponse = await fetch(`${API_URL}/api/convert-jobs/${jobId}/download`, {
        credentials: "include"
      });
      if (downloadResponse.status === 202) continue;

      if (!downloadResponse.ok) {
        const downloadPayload = await downloadResponse.json().catch(() => null);
        throw new Error(downloadPayload?.error || "O PDF ficou pronto, mas não foi possível baixar.");
      }

      await savePdfResponse(downloadResponse, operator);
      return;
    }

    throw new Error("A conversão demorou mais que o esperado. Tente novamente em instantes.");
  }

  async function savePdfResponse(response, operator) {
    const blob = await backup.pdfBlob(response);
    const downloadUrl = URL.createObjectURL(blob);
    const labelCount = response.headers.get("X-Label-Count") || "1";
    const sourceCount = response.headers.get("X-Source-Count") || "1";
    const finalPageSize = response.headers.get("X-Page-Size") || currentPageSizeLabel();
    const nextResult = {
      url: downloadUrl,
      labelCount,
      operator,
      sourceCount,
      pageSize: finalPageSize,
      name: response.headers.has("X-Archive") ? "etiquetas-por-loja.zip" : buildDownloadName(),
      createdAt: new Date().toLocaleString("pt-BR", {
        dateStyle: "short",
        timeStyle: "short"
      })
    };

    finishConversion(nextResult);
  }

  function finishConversion(nextResult) {
    triggerDownload(nextResult.url, nextResult.name);
    clearAll();
    setResult(nextResult);
    setHistory((current) => [nextResult, ...current].slice(0, 10));
  }

  async function runRequest(action, endpoint, onSuccess, extraFields = {}) {
    if (blocked && action !== "analyze") return;
    const current = ++revision.current;
    if (!hasInput) {
      setError("Envie arquivos ou cole um código ZPL para continuar.");
      return;
    }

    setIsWorking(action);
    setError("");

    try {
      let cached = action !== "analyze" && analysis?.batchId;
      const send = async fields => {
        const post = () => fetch(API_URL+endpoint,{method:"POST",credentials:"include",body:buildFormData(fields,cached)});
        const response = await post();
        if (response.status!==410 || !cached) return response;
        cached = null;
        return post();
      };
      let response = await send(extraFields);
      if (current !== revision.current) return;
      if (response.status === 409 && extraFields.operator) {
        const {error,repeats} = await response.json();
        if (packing && repeats && action==="convert") setAudit(prev=>({...prev,repeats}));
        if (!window.confirm(error)) return;
        response = await send({...extraFields,confirmReprint:"true"});
      }

      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (payload?.audit) {
          setAudit(payload.audit);
          setAnalysis(null);
          setPreviews([]);
          setResult(null);
          return;
        }
        throw new Error(payload?.error || "Não foi possível processar a solicitação.");
      }

      await onSuccess(response);
    } catch (requestError) {
      if (current === revision.current) setError(requestError.message);
    } finally {
      if (current === revision.current) {setIsWorking(""); setProgress(null);}
    }
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function buildFormData(extraFields = {},cached) {
    const formData = new FormData();
    formData.append("historyQueue","true");
    if (cached) formData.append("batchId",cached);
    else files.forEach(item=>formData.append("files",item.file));
    if (packing) {
      formData.append("split",String(split));
      formData.append("packing", "true");
      formData.append("includeReport", String(includeReport));
      if (analysis?.stores) {
        formData.append("stores", JSON.stringify(Object.fromEntries(
          analysis.stores.map(({id,name,marketplace}) => [id,{name,marketplace}])
        )));
      }
    } else if (!cached) formData.append("rawZpl", rawZpl);
    formData.append("pageSize", settings.pageSize);
    formData.append("density", settings.density);
    formData.append("rotation", settings.rotation);
    formData.append("marginMm", settings.marginMm);
    formData.append("scaleMode", settings.scaleMode);
    formData.append("templateJson", JSON.stringify(template));
    formData.append("mergePackingList", template.mergePackingList ? "true" : "false");
    Object.entries(extraFields).forEach(([key, value]) => formData.append(key, value));
    return formData;
  }

  function removeFile(id) {
    setFiles((current) => current.filter((item) => item.id !== id));
    clearOutput();
  }

  function clearAll() {
    setAudit(null);
    setIsDragging(false);
    setOperator("");
    setFiles([]);
    setRawZpl("");
    setError("");
    clearOutput();
    if (inputRef.current) inputRef.current.value = "";
  }

  function clearOutput() {
    revision.current++;
    setProgress(null);
    setIsWorking("");
    setAudit(null);
    setError("");
    setOperator("");
    setAnalysis(null);
    setPreviews([]);
    setSelectedPreview(null);
    setResult(null);
  }

  function updateStore(id, field, value) {
    setPreviews([]);
    setAnalysis(current => ({...current, stores:current.stores.map(store =>
      store.id === id ? {...store, [field]:value} : store)}));
    setResult(null);
  }

  function buildDownloadName() {
    if (files.length === 1 && !rawZpl.trim()) {
      return `${files[0].file.name.replace(/\.[^.]+$/, "") || "etiquetas"}-${settings.pageSize}.pdf`;
    }

    return `etiquetas-convertidas-${settings.pageSize}.pdf`;
  }

  function currentPageSizeLabel() {
    return PAGE_SIZES.find((item) => item.value === settings.pageSize)?.label || "10 x 15 cm";
  }

  if (auth.status === "checking") {
    return <LoadingScreen />;
  }

  if (auth.status !== "authenticated") {
    return <LoginScreen onLogin={login} error={auth.error} />;
  }

  return (
    <main className="page-shell central">
      <nav className="print-tabs" aria-label="Área de trabalho">
        <img src={BRAND_LOGO} alt="JM Cosméticos"/>
        <button aria-pressed={workspace === "converter"} onClick={() => setWorkspace("converter")}><FileText size={18}/>Conversor</button>
        <button disabled={!!isWorking} aria-pressed={showSettings} onClick={() => setWorkspace("settings")}><Settings2 size={18}/>Configurações</button>
        <button disabled={!!isWorking} aria-pressed={showHistory} onClick={() => setWorkspace("history")}><History size={18}/>Histórico de impressões</button>
        <button disabled={!!isWorking} onClick={logout}><LogOut size={17}/>Sair</button>
      </nav>
      {(backup.warning||backup.notice) && <div role="alert" className="history-warning">{backup.warning} {backup.notice}</div>}
      {showHistory && <><PrintHistory api={API_URL} logout={logout} backup={backup}/>
        <LocalPanel profile={profile} setProfile={setProfile} history={history} setHistory={setHistory}/></>}
      <section className="workspace" style={showHistory?{display:"none"}:undefined}>
        <section aria-label="Conversor de etiquetas ZPL para PDF">
          {showSettings && (
            <>
              <SettingsPanel settings={savedSettings} template={template}
                updateSetting={updateSetting} updateTemplate={updateTemplate} />
              <div className="settings-actions">
                <button className="ghost-button" onClick={resetSettings}>
                  <RotateCw size={17} aria-hidden="true" /> Restaurar padrões
                </button>
                <button className="primary-button" onClick={() => setWorkspace("converter")}>
                  Voltar ao conversor
                </button>
              </div>
            </>
          )}
          <div className="converter-content" hidden={showSettings}>
          <div className="batch-inputs" inert={converting}>
            <div className="central-title">
              <h1>Central de impressão</h1>
              {!hasInput && <button onClick={()=>setMode(mode==="upload"?"paste":"upload")}><FileText size={17}/>{mode==="upload"?"Colar ZPL":"Arquivos"}</button>}
              <button disabled={!hasInput} onClick={clearAll}><Trash2 size={17}/>Limpar lotes</button>
            </div>
            {mode==="upload" ? <DropZone {...{inputRef,isDragging,setIsDragging,selectFiles}}/> :
              <textarea className="zpl-editor" placeholder="Cole o código ZPL" value={rawZpl} onChange={e=>{clearOutput();setRawZpl(e.target.value);}}/>}
            {files.length>0 && <details open={!analysis}>
              <summary>{files.length} arquivo(s) · {formatBytes(files.reduce((n,f)=>n+f.file.size,0))}</summary>
              {files.map(item=><FileItem key={item.id} item={item} onRemove={()=>removeFile(item.id)}/>)}
            </details>}
            {packing && !ready && <p>Adicione as etiquetas deste lote.</p>}
          </div>
          {error && <div className="message error" role="alert">{error} {ready && !isWorking && <button onClick={analyzeInput}>Conferir novamente</button>}</div>}
          {isWorking && <div role="status" className="audit waiting"><LoaderCircle size={18} className="spin"/>
            {converting?"Gerando PDF":isWorking==="preview"?"Preparando prévia":"Conferindo lote"}…
            {progress && <><progress max={progress[1]} value={progress[0]}/> {progress.join(" / ")}</>}
          </div>}
          {packing && audit && audit.issues.length>0 && <AuditPanel audit={audit}/>}
          {analysis && packing && audit && !audit.issues.length && <>
            <BatchTable {...{analysis,sheets,labels,updateStore,previewInput,isWorking}} remove={ids=>{
              if (window.confirm("Remover este lote e seus arquivos?")) {clearOutput();setFiles(files.filter(f=>!ids.includes(f.id)));}
            }}/>
            {(audit.repeats===null || audit.repeats?.length>0) && <AuditPanel audit={audit}/>}
          </>}
          {analysis && !packing && <AnalysisPanel analysis={analysis}/>}

          {previews.length > 0 && (
            <PreviewPanel
              previews={previews}
              total={previewTotal || previews.length}
              limit={previews.length}
              onSelect={setSelectedPreview}
            />
          )}

          {result && (
            <div className="result-box" role="status">
              <CheckCircle2 size={24} aria-hidden="true" />
              <div>
                <strong>PDF gerado com sucesso. Pronto para um novo lote.</strong>
                <span>
                  {result.labelCount} {Number(result.labelCount) === 1 ? "etiqueta" : "etiquetas"} · {result.pageSize} · OP: {result.operator}
                </span>
              </div>
              <a className="download-button" href={result.url} download={result.name}>
                <ArrowDownToLine size={18}/> Baixar {result.name.endsWith(".zip")?"ZIP":"PDF"}
              </a>
            </div>
          )}

          <PrintOptions {...{operator,setOperator,packing,includeReport,setIncludeReport,split,setSplit,isWorking,blocked}}
            names={loadStored("jm-operators",["JOÃO","PEDRO","MILLER","RODRIGO"])}
            edit={()=>setPrintRequest({manage:true})} preview={()=>previewInput()} generate={()=>convertInput(operator)}/>
          </div>
        </section>
      </section>
      {selectedPreview && (
        <PreviewModal
          preview={selectedPreview}
          isGenerating={!!isWorking}
          onClose={() => setSelectedPreview(null)}
          onDownload={() => setPrintRequest({preview:selectedPreview})}
        />
      )}
      {printRequest && <OperatorDialog manage={printRequest.manage} onCancel={() => setPrintRequest(null)} onConfirm={operator => {
        setPrintRequest(null);
        if (printRequest.preview) convertSinglePreview(printRequest.preview, operator);
        else setOperator(operator);
      }} />}
    </main>
  );
}

function LoadingScreen() {
  return (
    <main className="auth-shell">
      <section className="auth-card">
        <LoaderCircle className="spin" size={28} aria-hidden="true" />
        <strong>Verificando acesso</strong>
      </section>
    </main>
  );
}

function LoginScreen({ onLogin, error }) {
  const [username, setUsername] = useState("jmcosmeticos");
  const [password, setPassword] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [localError, setLocalError] = useState("");

  async function handleSubmit(event) {
    event.preventDefault();
    setIsSubmitting(true);
    setLocalError("");

    try {
      await onLogin(username, password);
    } catch (loginError) {
      setLocalError(loginError.message);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className="auth-shell">
      <section className="auth-card" aria-label="Login do conversor ZPL">
        <img className="auth-logo" src={BRAND_LOGO} alt="JM Cosméticos" />
        <span className="eyebrow">Acesso privado</span>
        <div className="auth-title">
          <LockKeyhole size={26} aria-hidden="true" />
          <h1>Conversor ZPL JM</h1>
        </div>
        <p>Acesso interno da JM Cosméticos para conversão de etiquetas e apoio à expedição.</p>

        <form className="auth-form" onSubmit={handleSubmit}>
          <label>
            Usuário
            <input
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              required
            />
          </label>
          <label>
            Senha
            <input
              autoComplete="current-password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </label>
          {(localError || error) && <p className="message error">{localError || error}</p>}
          <button className="primary-button" type="submit" disabled={isSubmitting}>
            {isSubmitting ? <LoaderCircle className="spin" size={20} aria-hidden="true" /> : <LockKeyhole size={20} />}
            Entrar
          </button>
        </form>
        <p className="auth-note">
          Sistema privado e confidencial. Uso exclusivo para colaboradores autorizados.
        </p>
      </section>
    </main>
  );
}

function SettingsPanel({ settings, template, updateSetting, updateTemplate }) {
  return (
    <section className="options-panel" aria-label="Opções de conversão">
      <div className="section-title">
        <Settings2 size={19} aria-hidden="true" />
        <strong>Configurações de impressão</strong>
      </div>
      <span className="settings-scope">Arquivo e Colar ZPL · Salvo automaticamente neste navegador. Com planilha, o formato é fixo em 10 × 15 cm.</span>

      <div className="settings-grid">
        <label>
          Tamanho
          <select value={settings.pageSize} onChange={(event) => updateSetting("pageSize", event.target.value)}>
            {PAGE_SIZES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          Escala
          <select value={settings.scaleMode} onChange={(event) => updateSetting("scaleMode", event.target.value)}>
            {SCALE_MODES.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          Margem: {settings.marginMm} mm
          <input
            type="range"
            min="0"
            max="20"
            value={settings.marginMm}
            onChange={(event) => updateSetting("marginMm", event.target.value)}
          />
        </label>
      </div>

      <div className="density-group" role="group" aria-label="Resolução da impressora">
        {DENSITIES.map((item) => (
          <button
            key={item.value}
            className={settings.density === item.value ? "is-selected" : ""}
            onClick={() => updateSetting("density", item.value)}
            type="button"
          >
            <strong>{item.label}</strong>
            <span>{item.hint}</span>
          </button>
        ))}
      </div>

      <div className="rotation-group" role="group" aria-label="Rotação da etiqueta">
        {ROTATIONS.map((rotation) => (
          <button
            key={rotation}
            className={settings.rotation === rotation ? "is-selected" : ""}
            onClick={() => updateSetting("rotation", rotation)}
            type="button"
          >
            <RotateCw size={16} aria-hidden="true" />
            {rotation}°
          </button>
        ))}
      </div>

      <div className="template-panel">
        <div className="section-title">
          <SlidersHorizontal size={19} aria-hidden="true" />
          <strong>Template operacional</strong>
          <span>{template.name}</span>
        </div>

        <div className="toggle-grid">
          <label>
            <input
              type="checkbox"
              checked={template.mergePackingList !== false}
              onChange={(event) => updateTemplate("mergePackingList", event.target.checked)}
            />
            Unificar etiqueta + lista
          </label>
          <label>
            <input
              type="checkbox"
              checked={template.footer.enabled}
              onChange={(event) => updateTemplate("footer.enabled", event.target.checked)}
            />
            Rodapé automático
          </label>
          <label>
            <input
              type="checkbox"
              checked={template.footer.showSku}
              onChange={(event) => updateTemplate("footer.showSku", event.target.checked)}
            />
            Mostrar SKU
          </label>
          <label>
            <input
              type="checkbox"
              checked={template.footer.showTotalItems}
              onChange={(event) => updateTemplate("footer.showTotalItems", event.target.checked)}
            />
            Total de itens
          </label>
          <label>
            <input
              type="checkbox"
              checked={template.footer.showQuantity}
              onChange={(event) => updateTemplate("footer.showQuantity", event.target.checked)}
            />
            Quantidade
          </label>
          <label>
            <input
              type="checkbox"
              checked={template.footer.showMarker}
              onChange={(event) => updateTemplate("footer.showMarker", event.target.checked)}
            />
            Marcador
          </label>
        </div>

        <div className="settings-grid">
          <label>
            Fonte
            <select
              value={template.footer.fontSize}
              onChange={(event) => updateTemplate("footer.fontSize", event.target.value)}
            >
              {FONT_SIZE_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Altura do rodapé: {template.footer.heightMm} mm
            <input
              type="range"
              min="12"
              max="55"
              value={template.footer.heightMm}
              onChange={(event) => updateTemplate("footer.heightMm", Number(event.target.value))}
            />
          </label>
          <label>
            Espaçamento: {template.footer.lineSpacing}
            <input
              type="range"
              min="0.9"
              max="1.8"
              step="0.02"
              value={template.footer.lineSpacing}
              onChange={(event) => updateTemplate("footer.lineSpacing", Number(event.target.value))}
            />
          </label>
        </div>
      </div>
    </section>
  );
}

function AuditPanel({audit}) {
  const {labels,rows,matched,issues,repeats,excel} = audit;
  const [url,setUrl] = useState("");
  useEffect(()=>{
    if (!excel) return;
    const bytes = Uint8Array.from(atob(excel),c=>c.charCodeAt(0));
    const link = URL.createObjectURL(new Blob([bytes],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}));
    setUrl(link);
    return ()=>URL.revokeObjectURL(link);
  },[excel]);
  const invalid = issues.length > 0;
  const percent = Math.min(invalid ? 99.99 : 100, matched * 100 / Math.max(labels,rows));
  return <section className={"audit "+(invalid ? "invalid" : "valid")} aria-label="Conferência do lote">
    <header role="status">
      {invalid ? <AlertTriangle size={20}/> : <CheckCircle2 size={20}/>}
      <strong>{invalid ? "Impressão bloqueada" : "Lote compatível"}</strong>
      <b>{percent.toLocaleString("pt-BR",{maximumFractionDigits:2})}%</b>
    </header>
    <dl>
      <div><dt>Etiquetas</dt><dd>{labels}</dd></div>
      <div><dt>Pedidos na planilha</dt><dd>{rows}</dd></div>
      <div><dt>Correspondências</dt><dd>{matched}</dd></div>
    </dl>
    {invalid && <>
      <p>Sem pedido: {audit.missingRows} · Sem etiqueta: {audit.missingLabels} · Etiquetas repetidas: {audit.duplicates}</p>
      <ol>{issues.map((item,i)=><li key={i}>
        <strong>{item.reason}</strong>
        <div>{[item.number && "Etiqueta "+item.number,item.sheetIndex!=null && "Planilha "+(item.sheetIndex+1),item.row && "Linha "+item.row,
          item.orderId && "Pedido "+item.orderId,item.tracking].filter(Boolean).join(" · ")}</div>
      </li>)}</ol>
      {excel && url ? <a download="inconsistencias.xlsx" href={url}>
        <ArrowDownToLine size={17}/> Baixar inconsistências em Excel</a> : <p>Excel indisponível. Tente analisar novamente.</p>}
    </>}
    {repeats === null && <p className="waiting">Histórico indisponível. Reimpressões não verificadas.</p>}
    {repeats?.length > 0 && <details className="waiting">
      <summary>{repeats.length} de {labels} etiquetas já geradas</summary>
      <ol>{repeats.map(r=><li key={r.page}>
        <strong>{r.orderId || r.tracking || "Página "+r.page}</strong> · OP {r.op} · {r.stamp}
      </li>)}</ol>
    </details>}
    {repeats?.length === 0 && <p>Nenhuma impressão anterior encontrada.</p>}
  </section>;
}

function AnalysisPanel({ analysis }) {
  return (
    <section className="analysis-panel" aria-label="Resumo da análise">
      <div className="metric">
        <strong>{analysis.labelsCount}</strong>
        <span>etiqueta(s)</span>
      </div>
      <div className="metric">
        <strong>{analysis.sourcesCount}</strong>
        <span>origem(ns)</span>
      </div>
      <div className="source-list">
        {analysis.sources.slice(0, 4).map((source) => (
          <span key={source.name}>
            {source.name} - {source.labelsCount} etiqueta(s)
          </span>
        ))}
      </div>
      {analysis.warnings?.map((warning) => (
        <p className="message warning" key={warning}>
          {warning}
        </p>
      ))}
    </section>
  );
}

function PreviewPanel({ previews, total, limit, onSelect }) {
  return (
    <section className="preview-panel" aria-label="Pré-visualização das etiquetas">
      <div className="section-title">
        <Eye size={19} aria-hidden="true" />
        <strong>Pré-visualização</strong>
        <span>
          {previews.length} de {total} etiqueta(s)
          {total > previews.length ? `, limite ${limit}` : ""}
        </span>
      </div>
      <div className="preview-grid">
        {previews.map((preview, index) => (
          <button
            className="preview-card"
            key={`${preview.sourceName}-${preview.index}-${index}`}
            onClick={() => onSelect({ ...preview, globalIndex: preview.globalIndex ?? index })}
            type="button"
          >
            <PreviewImage preview={preview} index={index} />
            <span>
              {preview.sourceName} #{preview.index}
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function PreviewImage({ preview, index }) {
  if (preview.packing) {
    const {width,height,top,lines} = preview.packing;
    return <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Etiqueta ${index+1}`}
      style={{width:"100%",maxHeight:"68vh",background:"white",display:"block"}}>
      <image href={preview.image} width={width} height={top} />
      <path d={`M5 ${top} H${width-5}`} stroke="black" strokeWidth=".7"/>
      <path d={`M5 ${top+12} H${width-5}`} stroke="black" strokeWidth=".5"/>
      {lines.map((l,i) => <g key={i}>
        {l.badge && <rect x="5" y={top+l.y-1} width="30" height={l.size*1.15+2} />}
        <text x={l.x} y={top+l.y+l.size*.72} fill={l.badge?"white":"black"}
          fontFamily="Helvetica, Arial" fontSize={l.size} fontWeight={l.bold?700:400}>{l.text}</text>
      </g>)}
    </svg>;
  }
  if (!preview.productFooter?.lines?.length && !preview.productFooterImage) {
    return <img src={preview.image} alt={`Etiqueta ${index + 1}`} />;
  }

  return (
    <div className="preview-composed">
      <img src={preview.image} alt={`Etiqueta ${index + 1}`} />
      {preview.productFooter?.lines?.length ? (
        <div className="preview-footer">
          <strong>
            {preview.productFooter.skuCount ? `SKU: ${preview.productFooter.skuCount}` : ""}
            {preview.productFooter.skuCount && preview.productFooter.itemsCount ? " • " : ""}
            {preview.productFooter.itemsCount ? `ITENS: ${preview.productFooter.itemsCount}` : ""}
          </strong>
          {preview.productFooter.lines.slice(0, 4).map((item, itemIndex) => (
            <small key={`${item.text}-${itemIndex}`}>
              ✓ {item.quantity ? `${item.quantity}x ` : ""}
              {item.text}
            </small>
          ))}
        </div>
      ) : preview.productFooterImage ? (
        <div className="preview-footer preview-footer-image">
          <img src={preview.productFooterImage} alt={`Lista da etiqueta ${index + 1}`} />
        </div>
      ) : null}
    </div>
  );
}

function PreviewModal({ preview, isGenerating, onClose, onDownload }) {
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Etiqueta ampliada">
      <div className="preview-modal">
        <div className="modal-header">
          <div>
            <strong>Etiqueta #{preview.index}</strong>
            <span>{preview.sourceName}</span>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Fechar pré-visualização">
            <X size={18} />
          </button>
        </div>

        <div className="modal-image-frame">
          <PreviewImage preview={preview} index={preview.index - 1} />
        </div>

        <div className="modal-actions">
          <button className="secondary-button" onClick={onClose}>
            Voltar
          </button>
          <button className="primary-button" onClick={onDownload} disabled={isGenerating}>
            {isGenerating ? (
              <>
                <LoaderCircle className="spin" size={19} />
                Gerando
              </>
            ) : (
              <>
                <ArrowDownToLine size={19} />
                Gerar PDF desta etiqueta
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}

function OperatorDialog({onCancel, onConfirm, manage}) {
  const dialog = useRef(null);
  const [names, setNames] = useState(() => loadStored("jm-operators", ["JOÃO","PEDRO","MILLER","RODRIGO"]));
  const [selected, select] = useState("");
  const [editing, edit] = useState(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  function changeEditor(name) {
    edit(name);
    setDraft(name || "");
    select("");
    setError("");
  }

  function persist(next) {
    try {
      localStorage.setItem("jm-operators", JSON.stringify(next));
    } catch {
      setError("Não foi possível salvar os operadores neste navegador.");
      return;
    }
    setNames(next);
    changeEditor(null);
  }

  function save(event) {
    event.preventDefault();
    const name = draft.trim().normalize("NFC").replace(/ +/g," ").toUpperCase();
    if (!/^[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ0-9 .'-]{0,23}$/.test(name)) {
      return setError("Comece com uma letra e use até 24 caracteres.");
    }
    if (names.includes(name) && name !== editing) return setError("Operador já cadastrado.");
    persist(editing ? names.map(n => n === editing ? name : n) : [...names,name]);
  }

  return <dialog className="op-dialog" ref={dialog} aria-labelledby="op-heading" onCancel={onCancel}>
    <div className="op-row">
      <h2 id="op-heading">Quem vai imprimir?</h2>
      <button className="icon-button" aria-label="Fechar" title="Fechar" onClick={onCancel}><X size={18}/></button>
    </div>
    {editing !== null ? <form onSubmit={save}>
      <label>{editing ? "Editar operador" : "Novo operador"}
        <input autoFocus required maxLength={24} value={draft} onChange={e => setDraft(e.target.value)}/>
      </label>
      <div className="op-row">
        <button type="button" className="ghost-button" onClick={() => changeEditor(null)}>Cancelar</button>
        <button className="primary-button" type="submit">Salvar</button>
      </div>
    </form> : <>
      <div className="op-list">
        {names.map(name => <div className="op-row" key={name}>
          <label><input type="radio" name="operator" checked={selected === name} onChange={() => select(name)}/>{name}</label>
          <button className="icon-button" title={"Editar "+name} aria-label={"Editar "+name} onClick={() => changeEditor(name)}><Pencil size={16}/></button>
          <button className="icon-button" title={"Excluir "+name} aria-label={"Excluir "+name} onClick={() => {
            if (window.confirm("Excluir "+name+" deste navegador?")) persist(names.filter(n => n !== name));
          }}><Trash2 size={16}/></button>
        </div>)}
      </div>
      <button className="ghost-button" onClick={() => changeEditor("")}><Plus size={17}/>Novo operador</button>
      <button className="primary-button" disabled={!selected} onClick={() => onConfirm(selected)}>{manage?"Selecionar operador":"Confirmar e gerar PDF"}</button>
    </>}
    {error && <p role="alert">{error}</p>}
  </dialog>;
}

function LocalPanel({ profile, setProfile, history, setHistory }) {
  return (
    <section className="local-panel" aria-label="Painel local">
      <div className="section-title">
        <UserRound size={19} aria-hidden="true" />
        <strong>Painel local</strong>
      </div>
      <label>
        Nome do usuário
        <input
          value={profile.name}
          onChange={(event) => setProfile({ name: event.target.value })}
          placeholder="Seu nome ou empresa"
        />
      </label>
      <div className="mini-status">
        <History size={17} aria-hidden="true" />
        <span>{history.length} conversão(ões) salvas neste navegador</span>
      </div>
      {history.length > 0 && (
        <div className="history-list">
          {history.slice(0, 4).map((item) => (
            <a key={`${item.createdAt}-${item.name}`} href={item.url} download={item.name}>
              <span>{item.name}</span>
              <small>
                {item.operator && "OP: " + item.operator + " · "}{item.labelCount} etiqueta(s) - {item.createdAt}
              </small>
            </a>
          ))}
          <button className="ghost-button" onClick={() => setHistory([])}>
            <Trash2 size={16} aria-hidden="true" />
            Limpar histórico local
          </button>
        </div>
      )}
    </section>
  );
}

function FileItem({ item, onRemove }) {
  const Icon = item.file.name.toLowerCase().endsWith(".zip") ? FileArchive : FileText;

  return (
    <div className="file-card">
      <Icon size={24} aria-hidden="true" />
      <div>
        <strong>{item.file.name}</strong>
        <span>{formatBytes(item.file.size)}</span>
      </div>
      <button className="icon-button" onClick={onRemove} aria-label={`Remover ${item.file.name}`}>
        <X size={18} />
      </button>
    </div>
  );
}

function loadStored(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function triggerDownload(url, name) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function formatBytes(bytes) {
  if (!bytes) return "0 KB";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

createRoot(document.getElementById("root")).render(<App />);
