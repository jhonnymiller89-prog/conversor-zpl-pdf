import AdmZip from "adm-zip";
import { attachPacking, auditExcel, drawPacking, layoutPacking, tracking } from "./packing.js";
import { registerHistory, checkHistory, saveHistory, previousPrints } from "./history.js";
import { drawReport } from "./report.js";
import { identifyStore, readStores, validateStore } from "./stores.js";
import cors from "cors";
import express from "express";
import multer from "multer";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import PDFKitDocument from "pdfkit";
import {
  PDFDocument as PDFLibDocument,
  StandardFonts,
  clip,
  degrees,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
  rgb
} from "pdf-lib";

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientDistPath = path.resolve(__dirname, "../../client/dist");
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 25 * 1024 * 1024,
    files: 20
  }
});

const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || "127.0.0.1";
const AUTH_COOKIE_NAME = "zpl_session";
const AUTH_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const AUTH_USER = process.env.APP_USER || "jmcosmeticos";
const AUTH_PASSWORD = process.env.APP_PASSWORD || "";
const AUTH_SECRET = process.env.SESSION_SECRET || AUTH_PASSWORD || randomBytes(32).toString("hex");
const CM_TO_POINTS = 28.3464567;
const MM_TO_POINTS = 2.83464567;
const MAX_FAST_PREVIEW_LABELS = 200;
const MAX_EXTERNAL_PREVIEW_LABELS = 24;
const ASYNC_CONVERT_LABEL_THRESHOLD = 80;
const JOB_TTL_MS = 15 * 60 * 1000;
const LABELARY_MIN_INTERVAL_MS = 450;
const LABELARY_MAX_ATTEMPTS = 4;
const LABEL_PRESETS = {
  "10x15": { label: "10 x 15 cm", widthCm: 10, heightCm: 15, labelarySize: "3.94x5.91" },
  "10x10": { label: "10 x 10 cm", widthCm: 10, heightCm: 10, labelarySize: "3.94x3.94" },
  "10x7": { label: "10 x 7 cm", widthCm: 10, heightCm: 7, labelarySize: "3.94x2.76" },
  "10x5": { label: "10 x 5 cm", widthCm: 10, heightCm: 5, labelarySize: "3.94x1.97" }
};
const ALLOWED_DENSITIES = new Set(["6", "8", "12", "24"]);
const ALLOWED_ROTATIONS = new Set(["0", "90", "180", "270"]);
const ALLOWED_SCALE_MODES = new Set(["fit", "fill", "original"]);
const PRODUCT_FONT_SIZES = {
  auto: { label: "Automático", min: 6, max: 9 },
  small: { label: "Pequeno", min: 6, max: 7 },
  medium: { label: "Médio", min: 7, max: 9 },
  large: { label: "Grande", min: 8, max: 11 }
};
const DEFAULT_TEMPLATE = {
  id: "jm-cosmeticos",
  name: "JM Cosméticos",
  protectedArea: { xMm: 0, yMm: 0, widthMm: 100, heightMm: 120 },
  footer: {
    enabled: true,
    heightMm: 30,
    gapMm: 0,
    paddingMm: 3,
    showSku: true,
    showTotalItems: true,
    showQuantity: true,
    showMarker: true,
    marker: "✓",
    fontSize: "auto",
    lineSpacing: 1.08,
    align: "left",
    textColor: "#111827"
  }
};
let lastLabelaryRequestAt = 0;
let ocrWorkerPromise = null;
const conversionJobs = new Map();

app.use(cors({ origin: process.env.CLIENT_ORIGIN || "http://localhost:5173", credentials: true,
  exposedHeaders:["X-Archive","X-History-Length","X-History-Unchecked","X-Label-Count","X-Page-Size","X-Source-Count"] }));
app.use(express.json({ limit: "2mb" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/auth/session", (req, res) => {
  const session = getSession(req);
  res.json({
    authenticated: Boolean(session),
    user: session?.user || null,
    configured: Boolean(AUTH_PASSWORD)
  });
});

app.post("/api/auth/login", (req, res) => {
  if (!AUTH_PASSWORD) {
    res.status(503).json({ error: "Login ainda não configurado no servidor." });
    return;
  }

  const username = String(req.body?.username || "").trim();
  const password = String(req.body?.password || "");

  if (!safeEqual(username, AUTH_USER) || !safeEqual(password, AUTH_PASSWORD)) {
    res.status(401).json({ error: "Usuário ou senha inválidos." });
    return;
  }

  const token = createSessionToken({ user: AUTH_USER, exp: Date.now() + AUTH_SESSION_TTL_MS });
  res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions());
  res.json({ authenticated: true, user: AUTH_USER });
});

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie(AUTH_COOKIE_NAME, getAuthCookieOptions());
  res.json({ authenticated: false });
});

app.use("/api", requireAuth);
registerHistory(app,sendError);

const checks = new Map();
app.get("/api/analyze/:id",(req,res)=>{
  const check = checks.get(req.params.id);
  res.set("Cache-Control","no-store");
  res.json(check?.owner===signValue(req.headers.cookie) ? check.progress : null);
});

app.post("/api/analyze", upload.array("files", 20), async (req, res) => {
  const id = req.body.checkId;
  if (typeof id==="string" && /^[a-f0-9-]{36}$/.test(id)) {
    const check = {owner:signValue(req.headers.cookie),progress:null};
    checks.set(id,check);
    res.once("close",()=>checks.delete(id));
    req.onProgress = (done,total)=>{check.progress=[done,total];};
  }
  try {
    const payload = await buildLabelPayload(req);
    if (payload.audit) payload.audit.repeats = await previousPrints(payload).catch(()=>null);
    res.json(toAnalysis(payload));
  } catch (error) {
    if (error.audit) {
      try {
        const excel = await auditExcel(error.audit.issues);
        error.audit.excel = excel.toString("base64");
      } catch { console.error("Falha ao exportar conferência"); }
    }
    sendError(res, error);
  }
});

app.post("/api/preview", upload.array("files", 20), async (req, res) => {
  try {
    const settings = getConversionSettings(req.body);
    const payload = await buildLabelPayload(req);
    const previewLimit = getPreviewLimit(payload.labels);
    const selection = payload.labels.filter(l=>req.body.previewSheet == null ||
      l.sheetIndex === Number(req.body.previewSheet));
    const labelsToPreview = selection.slice(0, previewLimit);
    const previews = [];

    for (const label of labelsToPreview) {
      const globalIndex = payload.labels.indexOf(label);
      const pngBytes = await renderZplToPng(label.zpl, settings);
      const footerPngBytes = label.productFooterZpl ? await renderZplToPng(label.productFooterZpl, settings) : null;
      const shouldUseEmbeddedFooter = hasEmbeddedZplGraphic(label.productFooterZpl);
      const imageProductFooter =
        footerPngBytes && !shouldUseEmbeddedFooter ? await extractProductsFromChecklistImage(footerPngBytes) : null;
      const previewFooterPngBytes =
        footerPngBytes && (shouldUseEmbeddedFooter || !imageProductFooter?.lines?.length)
          ? await prepareChecklistFooterImage(footerPngBytes, label.productFooterZpl)
          : null;

      previews.push({
        packing: label.packing,
        sheetIndex: label.sheetIndex,
        globalIndex,
        sourceName: label.sourceName,
        index: label.index,
        productFooter: imageProductFooter || label.productFooter,
        productFooterImage: previewFooterPngBytes
          ? `data:image/png;base64,${Buffer.from(previewFooterPngBytes).toString("base64")}`
          : null,
        image: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`
      });
    }

    res.json({
      ...toAnalysis(payload),
      previewLimit,
      previewTotal:selection.length,
      previews
    });
  } catch (error) {
    sendError(res, error);
  }
});

app.post("/api/convert", upload.array("files", 20), async (req, res) => {
  try {
    const settings = getConversionSettings(req.body);
    const payload = await buildLabelPayload(req);

    await checkHistory(payload);
    if (payload.labels.length >= ASYNC_CONVERT_LABEL_THRESHOLD) {
      const job = createConversionJob(payload, settings);
      res.status(202).json({
        jobId: job.id,
        labelsCount: payload.labels.length,
        message: "Arquivo grande recebido. O PDF está sendo preparado para download."
      });
      return;
    }

    const pdfBytes = await createPdfBytes(payload, settings);
    sendPdf(res, pdfBytes, payload, settings);
  } catch (error) {
    sendError(res, error);
  }
});

app.get("/api/convert-jobs/:jobId", (req, res) => {
  const job = conversionJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "Conversão não encontrada ou expirada. Gere o PDF novamente." });
    return;
  }

  res.json({
    status: job.status,
    completed: job.payload.completed || 0,
    labelsCount: job.labelsCount,
    error: job.error || null
  });
});

app.get("/api/convert-jobs/:jobId/download", (req, res) => {
  const job = conversionJobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "Conversão não encontrada ou expirada. Gere o PDF novamente." });
    return;
  }

  if (job.status === "failed") {
    res.status(422).json({ error: job.error || "Não foi possível gerar o PDF." });
    return;
  }

  if (job.status !== "ready" || !job.pdfBytes) {
    res.status(202).json({ status: job.status });
    return;
  }

  sendPdf(res, job.pdfBytes, job.payload, job.settings);
});

app.post("/api/convert-label", upload.array("files", 20), async (req, res) => {
  try {
    const settings = getConversionSettings(req.body);
    const payload = await buildLabelPayload(req);
    const labelIndex = Math.floor(clampNumber(Number(req.body?.labelIndex ?? 0), 0, payload.labels.length - 1));
    const label = payload.labels[labelIndex];
    const single = { ...payload, labels: [label], report: null };
    await checkHistory(single);
    const pdfBytes = await createPdfBytes(single, settings);
    const safeBaseName = payload.baseName.replace(/[^\w.-]+/g, "-");
    const labelNumber = labelIndex + 1;

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeBaseName || "etiqueta"}-${settings.pageSize}-etiqueta-${labelNumber}.pdf"`
    );
    res.setHeader("X-Label-Count", "1");
    res.setHeader("X-Source-Count", "1");
    res.setHeader("X-Page-Size", settings.preset.label);
    deliver(res,pdfBytes,single,req.body.historyQueue==="true");
  } catch (error) {
    sendError(res, error);
  }
});

function createConversionJob(payload, settings) {
  cleanupConversionJobs();

  const job = {
    id: randomUUID(),
    status: "processing",
    labelsCount: payload.labels.length,
    payload,
    settings,
    pdfBytes: null,
    error: null,
    createdAt: Date.now()
  };

  conversionJobs.set(job.id, job);

  setImmediate(async () => {
    try {
      job.pdfBytes = await createPdfBytes(payload, settings);
      job.status = "ready";
    } catch (error) {
      console.error(error);
      job.error =
        error?.publicMessage ||
        "Não foi possível gerar o PDF grande agora. Tente novamente em instantes.";
      job.status = "failed";
    }
  });

  return job;
}

// Keep the vertical caption outside the carrier image, using existing whitespace first.
const OP_GUTTER = 16;
const OP_SIZE = 8;

function operatorCaption(operator, now) {
  const options = {timeZone:"America/Sao_Paulo"};
  const date = now.toLocaleDateString("pt-BR", {...options,day:"2-digit",month:"2-digit"});
  const time = now.toLocaleTimeString("pt-BR", {...options,hour:"2-digit",minute:"2-digit"});
  return `OP: ${operator} | ${date} | ${time}`;
}

async function createPdfBytes(payload, settings) {
  const now = new Date();
  let bytes;
  if (payload.split && payload.stores.length > 1) {
    const zip = new AdmZip();
    for (const [i,store] of payload.stores.entries()) {
      const labels = payload.labels.filter(label => label.storeId === store.id);
      const groups = layoutPacking(labels,labels.map(label=>({label,items:label.history.items})));
      const part = {...payload,labels,stores:[store],report:payload.report ? groups : null};
      zip.addFile(`${i+1}-${store.name.replace(/[^\p{L}\d_-]+/gu,"-")}.pdf`,await renderPdf(part,settings,now));
      payload.completed = (payload.completed || 0) + labels.length;
      const record = payload.records.find(r=>r.store===store.name && r.market===store.marketplace);
      const byOrder = new Map(record.orders.map(o=>[o.tracking,o]));
      record.orders = labels.map((l,index)=>({...byOrder.get(l.history.tracking),page:index+1,group:l.history.group}));
    }
    bytes = zip.toBuffer();
  } else bytes = await renderPdf(payload, settings, now);
  await saveHistory(payload, now);
  return bytes;
}

async function renderPdf(payload, settings, now) {
  const caption = operatorCaption(payload.operator, now);
  if (canUseStreamedPdf(payload, settings)) {
    return createStreamedPdfBytes(payload, settings, caption, now);
  }

  const pdf = await PDFLibDocument.create();
  const font = await pdf.embedFont(StandardFonts.HelveticaBold);
  const size = Math.min(OP_SIZE, settings.pdfHeight * 0.55 / font.widthOfTextAtSize(caption, 1));

  for (const label of payload.labels) {
    const pngBytes = await renderZplToPng(label.zpl, settings);
    const image = await pdf.embedPng(pngBytes);
    const page = pdf.addPage([settings.pdfWidth, settings.pdfHeight]);
    await drawLabelPage(pdf, page, image, settings, label);
    page.drawText(caption, {
      x: 9 + size * 0.35, y: (settings.pdfHeight - font.widthOfTextAtSize(caption, size)) / 2,
      rotate: degrees(90), font, size
    });
  }

  return Buffer.from(await pdf.save());
}

function canUseStreamedPdf(payload, settings) {
  if (settings.rotation !== 0) return false;

  return payload.labels.every(
    (label) =>
      !label.productFooterZpl &&
      !label.productFooter?.lines?.length &&
      hasEmbeddedZplGraphic(label.zpl)
  );
}

async function createStreamedPdfBytes(payload, settings, caption, now) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const doc = new PDFKitDocument({
      autoFirstPage: false,
      compress: true,
      bufferPages: false
    });

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));

    (async () => {
      try {
        for (const label of payload.labels) {
          const pngBytes = await renderZplToPng(label.zpl, settings);
          doc.addPage({
            size: [settings.pdfWidth, settings.pdfHeight],
            margin: 0
          });
          if (label.packing) drawPacking(doc, pngBytes, label.packing, OP_GUTTER);
          else drawStreamedLabelImage(doc, pngBytes, settings);
          doc.save().translate(9, settings.pdfHeight / 2).rotate(-90).fillColor("black")
            .font("Helvetica-Bold").fontSize(1);
          doc.fontSize(Math.min(OP_SIZE, settings.pdfHeight * 0.55 / doc.widthOfString(caption)));
          doc.text(caption, -doc.widthOfString(caption)/2, -doc.currentLineHeight()/2, {lineBreak:false});
          doc.restore();
          payload.completed = (payload.completed || 0) + 1;
        }

        if (payload.report) {
          for (const store of payload.stores) {
            drawReport(doc, payload.report.filter(g => g.storeId === store.id), settings, store, payload.operator, now);
          }
        }
        doc.end();
      } catch (error) {
        reject(error);
      }
    })();
  });
}

function drawStreamedLabelImage(doc, imageBytes, settings) {
  const embeddedImage = decodePngSize(imageBytes);
  const pageWidth = settings.pdfWidth;
  const pageHeight = settings.pdfHeight;
  const margin = settings.marginPoints;
  const targetWidth = Math.max(pageWidth - margin - Math.max(margin, OP_GUTTER), 1);
  const targetHeight = Math.max(pageHeight - margin * 2, 1);
  const fitScale = Math.min(targetWidth / embeddedImage.width, targetHeight / embeddedImage.height);
  const fillScale = Math.max(targetWidth / embeddedImage.width, targetHeight / embeddedImage.height);
  const scale = Math.min(settings.scaleMode === "fill" ? fillScale : fitScale, targetWidth / embeddedImage.width);
  const drawWidth = embeddedImage.width * scale;
  const drawHeight = embeddedImage.height * scale;
  const left = Math.max(OP_GUTTER, (pageWidth - drawWidth) / 2);
  const top = margin + (targetHeight - drawHeight) / 2;

  doc.image(Buffer.from(imageBytes), left, top, {
    width: drawWidth,
    height: drawHeight
  });
}

function decodePngSize(imageBytes) {
  const buffer = Buffer.from(imageBytes);
  if (buffer.length < 24 || buffer.toString("ascii", 12, 16) !== "IHDR") {
    throw new Error("Imagem PNG inválida.");
  }

  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

function sendPdf(res, pdfBytes, payload, settings) {
  const safeBaseName = payload.baseName.replace(/[^\w.-]+/g, "-");
  const archive = payload.split && payload.stores.length > 1;
  res.setHeader("Content-Type", archive ? "application/zip" : "application/pdf");
  if (archive) res.setHeader("X-Archive","zip");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${safeBaseName || "etiquetas"}-${settings.pageSize}.${archive?"zip":"pdf"}"`
  );
  res.setHeader("X-Label-Count", String(payload.labels.length));
  res.setHeader("X-Source-Count", String(payload.sources.length));
  res.setHeader("X-Page-Size", settings.preset.label);
  deliver(res,pdfBytes,payload,payload.queue);
}

function deliver(res,bytes,payload,queue) {
  res.set("Cache-Control","no-store");
  if(payload.unchecked) res.set("X-History-Unchecked","true");
  if(payload.pending && queue) {
    // Prefix the receipt only for clients that understand this framing.
    res.set("Content-Type","application/octet-stream");
    res.set("X-History-Length",String(payload.pending.length));
    return res.send(Buffer.concat([Buffer.from(payload.pending),Buffer.from(bytes)]));
  }
  res.send(Buffer.from(bytes));
}

function cleanupConversionJobs() {
  const expiresBefore = Date.now() - JOB_TTL_MS;

  for (const [jobId, job] of conversionJobs.entries()) {
    if (job.createdAt < expiresBefore) conversionJobs.delete(jobId);
  }
}

function requireAuth(req, res, next) {
  if (!AUTH_PASSWORD) {
    res.status(503).json({ error: "Login ainda não configurado no servidor." });
    return;
  }

  if (getSession(req)) {
    next();
    return;
  }

  res.status(401).json({ error: "Faça login para acessar o conversor." });
}

function getSession(req) {
  const token = parseCookies(req.headers.cookie)[AUTH_COOKIE_NAME];
  return verifySessionToken(token);
}

function createSessionToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = signValue(body);
  return `${body}.${signature}`;
}

function verifySessionToken(token) {
  if (!token || !token.includes(".")) return null;

  const [body, signature] = token.split(".");
  if (!body || !signature || !safeEqual(signature, signValue(body))) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!payload?.user || !payload?.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function signValue(value) {
  return createHmac("sha256", AUTH_SECRET).update(value).digest("base64url");
}

function parseCookies(cookieHeader = "") {
  return String(cookieHeader)
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)
    .reduce((cookies, item) => {
      const separator = item.indexOf("=");
      if (separator < 0) return cookies;
      cookies[decodeURIComponent(item.slice(0, separator))] = decodeURIComponent(item.slice(separator + 1));
      return cookies;
    }, {});
}

function getAuthCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: AUTH_SESSION_TTL_MS,
    path: "/"
  };
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  const length = Math.max(leftBuffer.length, rightBuffer.length);
  const leftPadded = Buffer.concat([leftBuffer, Buffer.alloc(length - leftBuffer.length)]);
  const rightPadded = Buffer.concat([rightBuffer, Buffer.alloc(length - rightBuffer.length)]);

  return timingSafeEqual(leftPadded, rightPadded) && leftBuffer.length === rightBuffer.length;
}

app.use(express.static(clientDistPath));

app.get("*", (_req, res) => {
  res.sendFile(path.join(clientDistPath, "index.html"));
});

// Short-lived, session-bound source data. Never cache print approval or history checks.
const prepared = new Map();
function remember(req, input) {
  const size = input.sources.reduce((sum,s)=>sum+s.content.length,0);
  if (size > 12_000_000) return;
  const key = randomUUID();
  prepared.set(key,{input,size,owner:signValue(req.headers.cookie)});
  let total = 0;
  for (const [id,item] of [...prepared].reverse()) {
    total += item.size;
    if (total > 24_000_000 || prepared.size > 8 && id === prepared.keys().next().value) prepared.delete(id);
  }
  setTimeout(()=>prepared.delete(key), 10*60_000).unref();
  return key;
}

async function buildLabelPayload(req) {
  let operator;
  if (req.path === "/api/convert" || req.path === "/api/convert-label") {
    operator = typeof req.body.operator === "string" ? req.body.operator.trim().normalize("NFC").toUpperCase() : "";
    if (!/^[A-ZÀ-ÖØ-Þ][A-ZÀ-ÖØ-Þ0-9 .'-]{0,23}$/.test(operator)) {
      const message = "Selecione um operador válido para gerar o PDF.";
      throw Object.assign(new Error(message), {statusCode:400, publicMessage:message});
    }
  }
  const options = getPayloadOptions(req.body);
  const packing = req.body?.packing === "true";
  if (req.body.batchId) {
    const cached = prepared.get(req.body.batchId);
    if (!cached || cached.owner !== signValue(req.headers.cookie) || cached.input.packing !== packing) {
      throw Object.assign(new Error(),{statusCode:410,publicMessage:"Lote expirado. Confira novamente."});
    }
    return compose(req,cached.input,operator,req.body.batchId);
  }
  const files = [], sheets = [];
  for (const file of req.files || []) {
    if (packing && /\.xlsx$/i.test(file.originalname)) sheets.push(file.buffer);
    else files.push(file);
  }
  if (packing) {
    options.mergePackingList = false;
    if (!sheets.length) {
      throw Object.assign(new Error(), {statusCode:400, publicMessage:"Selecione a planilha .xlsx."});
    }
  }
  const sources = [
    ...files.flatMap((file,fileIndex)=>extractSources(file).map(source=>({...source,fileIndex}))),
    ...extractRawZplSources(req.body?.rawZpl)
  ];

  if (!sources.length) {
    const error = new Error("Envie arquivos ou cole um código ZPL para continuar.");
    error.statusCode = 400;
    error.publicMessage = error.message;
    throw error;
  }

  const labels = sources.flatMap((source, sourceIndex) => {
    const printable = normalizeSourceLabels(source, options);
    for (const label of printable) {
      label.sourceIndex = sourceIndex;
      label.fileIndex = source.fileIndex;
    }
    source.labelsCount = printable.length;
    return printable;
  });

  if (labels.length === 0) {
    const error = new Error("Nenhuma etiqueta ZPL válida foi encontrada.");
    error.statusCode = 400;
    error.publicMessage = "Nenhuma etiqueta ZPL válida foi encontrada. Verifique se o conteúdo possui ^XA e ^XZ.";
    throw error;
  }

  const samples = new Map();
  const pack = packing ? await attachPacking(labels, sheets, decodeEmbeddedZplGraphic,
    (image, label) => identifyStore(samples, image, (label.sourceIndex+1) + ". " + label.sourceName),req.onProgress) : null;
  if (!packing && new Set(labels.map(l=>l.zpl)).size !== labels.length) {
    throw Object.assign(new Error(),{statusCode:422,publicMessage:"Etiqueta repetida no lote. Confira os arquivos."});
  }
  if (!packing && (operator || req.path === "/api/analyze")) {
    for (const label of labels) {
      const image = decodeEmbeddedZplGraphic(label.zpl);
      if (image) label.storeId = identifyStore(samples,image,label.sourceName);
      label.history = {
        tracking:tracking(image) || "",
        orderId:label.zpl.match(/\^FD(?:ID\s+(?:do\s+)?)?Pedido\s*:\s*([\w-]+)\s*\^FS/i)?.[1] || ""
      };
    }
  }
  const stores = samples.size ? await readStores(samples, JSON.parse(req.body.stores || "{}")) : [];
  const input = {packing,labels,sources,stores,audit:pack?.audit};
  const batchId = req.path === "/api/analyze" ? remember(req,input) : undefined;
  return compose(req,input,operator,batchId);
}

function compose(req,input,operator,batchId) {
  const {sources,packing:pack} = input;
  const labels = input.labels.map(l=>({...l,history:l.history && {...l.history}}));
  const fields = JSON.parse(req.body.stores || "{}");
  let stores = input.stores.map(s=>validateStore({...s,name:fields[s.id]?.name ?? s.name,
    marketplace:fields[s.id]?.marketplace ?? s.marketplace}));
  if (pack) {
    // Keep preview and individual downloads in the same order as the full PDF.
    const byName = new Map();
    const aliases = new Map();
    const uniqueStores = stores.filter(store => {
      if (!store.name || !store.marketplace) return true;
      const key = JSON.stringify([store.name, store.marketplace]);
      const first = byName.get(key);
      if (!first) {
        byName.set(key, store);
        return true;
      }
      if (operator) first.orders += store.orders;
      aliases.set(store.id, first.id);
      return false;
    });
    if (operator) stores = uniqueStores;
    for (const label of labels) label.storeId = aliases.get(label.storeId) ?? label.storeId;
  }
  const groups = pack && layoutPacking(labels, labels.map(label=>({label,items:label.history.items})));
  const split = pack && req.path === "/api/convert" && req.body.split === "true";
  const report = req.body?.includeReport === "false" || req.path === "/api/convert-label" ? null : groups;
  if ((report || split) && req.path === "/api/convert" && stores.some(s => !s.name || !s.marketplace)) {
    const message = "Clique em Analisar e confirme a loja e o marketplace de cada origem antes de gerar o relatório.";
    throw Object.assign(new Error(message), {statusCode:400, publicMessage:message});
  }
  const baseName =
    sources.length === 1 && sources[0].name !== "ZPL colado"
      ? sources[0].name.replace(/\.[^.]+$/, "")
      : "etiquetas-convertidas";

  return {
    audit:input.audit && {...input.audit}, batchId, split,
    links:input.labels.map(({fileIndex,sheetIndex,storeId})=>({fileIndex,sheetIndex,storeId})),
    baseName,
    report, stores, operator, confirmed:req.body.confirmReprint === "true",queue:req.body.historyQueue==="true",
    labels,
    sources,
    warnings: buildWarnings(sources, labels)
  };
}

function getPayloadOptions(body) {
  return {
    mergePackingList: body?.mergePackingList !== "false"
  };
}

function toAnalysis(payload) {
  return {
    batchId:payload.batchId, links:payload.links,
    audit:payload.audit,
    stores: payload.stores,
    labelsCount: payload.labels.length,
    sourcesCount: payload.sources.length,
    sources: payload.sources.map((source) => ({
      name: source.name,
      labelsCount: source.labelsCount,
      size: source.content.length
    })),
    warnings: payload.warnings
  };
}

function extractRawZplSources(rawZpl) {
  if (!rawZpl || !String(rawZpl).trim()) return [];

  return [
    {
      name: "ZPL colado",
      content: String(rawZpl)
    }
  ];
}

function extractSources(file) {
  const originalName = file.originalname || "arquivo";
  const extension = originalName.toLowerCase().split(".").pop();

  if (extension === "zip") {
    const zip = new AdmZip(file.buffer);
    return zip
      .getEntries()
      .filter((entry) => !entry.isDirectory)
      .filter((entry) => /\.(zpl|txt)$/i.test(entry.entryName))
      .map((entry) => {
        const content = entry.getData().toString("utf8");
        return {
          name: entry.entryName,
          content
        };
      });
  }

  if (!["zpl", "txt"].includes(extension)) {
    const error = new Error("Formato não aceito. Use arquivos .zpl, .txt ou .zip.");
    error.statusCode = 400;
    error.publicMessage = error.message;
    throw error;
  }

  const content = file.buffer.toString("utf8");
  return [
    {
      name: originalName,
      content
    }
  ];
}

function extractPrintableLabels(content) {
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const matches = [...normalized.matchAll(/\^XA[\s\S]*?\^XZ/gim)];
  const labels = [];
  let previousEnd = 0;

  for (const match of matches) {
    const label = match[0].trim();
    const localPrefix = normalized.slice(previousEnd, match.index).trim();
    previousEnd = match.index + match[0].length;

    if (!isPrintableLabel(label)) continue;

    const zpl = localPrefix ? `${localPrefix}\n${label}` : label;

    labels.push({
      zpl,
      productFooter: hasEmbeddedZplGraphic(zpl) ? null : extractProductFooter(localPrefix, label)
    });
  }

  return labels;
}

function normalizeSourceLabels(source, options = { mergePackingList: true }) {
  const entries = extractPrintableLabels(source.content);
  const shouldMergeImageChecklist = options.mergePackingList && shouldMergePairedChecklist(source, entries);
  const labels = [];

  if (shouldMergeImageChecklist) {
    for (let index = 0; index < entries.length; index += 2) {
      const labelEntry = entries[index];
      const checklistEntry = entries[index + 1];

      labels.push({
        zpl: labelEntry.zpl,
        productFooter: labelEntry.productFooter,
        productFooterZpl: checklistEntry?.zpl || null,
        sourceName: source.name,
        index: labels.length + 1
      });
    }

    return labels;
  }

  return entries.map((entry, index) => ({
    zpl: entry.zpl,
    productFooter: entry.productFooter,
    productFooterZpl: null,
    sourceName: source.name,
    index: index + 1
  }));
}

function shouldMergePairedChecklist(source, entries) {
  if (entries.length < 2 || entries.length % 2 !== 0) return false;
  if (entries.some((entry) => entry.productFooter?.lines?.length)) return false;

  return /(lista|list|checklist|packing|produto|pedido|romaneio|separacao|separação)/i.test(source.name);
}

function isPrintableLabel(label) {
  const withoutWhitespace = label.replace(/\s+/g, "");
  const deletesResource = /\^ID/i.test(withoutWhitespace);
  const hasPrintableCommand = /\^(FO|FT|GB|GC|GD|GE|A[A-Z0-9]?|B[A-Z0-9]|XG|GF|FD)/i.test(
    withoutWhitespace
  );

  return hasPrintableCommand && !deletesResource;
}

function buildWarnings(sources, labels) {
  const warnings = [];
  const emptySources = sources.filter((source) => source.labelsCount === 0);

  if (emptySources.length) {
    warnings.push(`${emptySources.length} origem(ns) sem etiquetas imprimíveis.`);
  }

  if (labels.length > 100) {
    warnings.push("Arquivos com muitas etiquetas podem demorar mais para converter.");
  }

  return warnings;
}

function getPreviewLimit(labels) {
  const canRenderLocally = labels.every((label) => hasEmbeddedZplGraphic(label.zpl));
  return canRenderLocally ? MAX_FAST_PREVIEW_LABELS : MAX_EXTERNAL_PREVIEW_LABELS;
}

function getConversionSettings(body) {
  if (body?.packing === "true") body = {pageSize:"10x15"};
  const pageSize = LABEL_PRESETS[body?.pageSize] ? body.pageSize : "10x15";
  const density = ALLOWED_DENSITIES.has(String(body?.density)) ? String(body.density) : "8";
  const rotation = ALLOWED_ROTATIONS.has(String(body?.rotation)) ? Number(body.rotation) : 0;
  const scaleMode = ALLOWED_SCALE_MODES.has(String(body?.scaleMode)) ? body.scaleMode : "fit";
  const marginMm = clampNumber(Number(body?.marginMm ?? 0), 0, 20);
  const preset = LABEL_PRESETS[pageSize];
  const template = getTemplateSettings(body);

  return {
    pageSize,
    density,
    rotation,
    scaleMode,
    marginPoints: marginMm * MM_TO_POINTS,
    preset,
    template,
    pdfWidth: preset.widthCm * CM_TO_POINTS,
    pdfHeight: preset.heightCm * CM_TO_POINTS,
    labelaryUrl: `https://api.labelary.com/v1/printers/${density}dpmm/labels/${preset.labelarySize}/0/`
  };
}

async function drawLabelPage(pdf, page, image, settings, label) {
  const hasProductFooter = Boolean(
    settings.template.footer.enabled && (label.productFooter?.lines?.length || label.productFooterZpl)
  );

  if (!hasProductFooter) {
    drawLabelImage(page, image, settings, null);
    return;
  }

  drawLabelImage(page, image, settings, getProtectedAreaForLabel(label, settings));

  if (label.productFooterZpl) {
    const footerPngBytes = await renderZplToPng(label.productFooterZpl, settings);
    const shouldUseEmbeddedFooter = hasEmbeddedZplGraphic(label.productFooterZpl);
    const imageProductFooter = shouldUseEmbeddedFooter ? null : await extractProductsFromChecklistImage(footerPngBytes);

    if (imageProductFooter?.lines?.length) {
      await drawProductFooter(pdf, page, imageProductFooter, settings);
      return;
    }

    const preparedFooterPngBytes = await prepareChecklistFooterImage(footerPngBytes, label.productFooterZpl);
    const preparedFooterImage = await pdf.embedPng(preparedFooterPngBytes);
    drawImageFooter(page, preparedFooterImage, settings, label);
    return;
  }

  await drawProductFooter(pdf, page, label.productFooter, settings);
}

function getProtectedAreaForLabel(label, settings) {
  if (!label.productFooterZpl) return settings.template.protectedArea;

  return {
    ...settings.template.protectedArea,
    xMm: 2,
    yMm: 2,
    widthMm: 96,
    heightMm: clampNumber(150 - getFooterHeightMm(label, settings) - 2, 118, 150)
  };
}

function drawLabelImage(page, image, settings, area) {
  const pageWidth = settings.pdfWidth;
  const pageHeight = settings.pdfHeight;
  const margin = settings.marginPoints;
  const areaX = area ? area.xMm * MM_TO_POINTS : 0;
  const areaY = area ? area.yMm * MM_TO_POINTS : 0;
  const areaWidth = area ? area.widthMm * MM_TO_POINTS : pageWidth;
  const areaHeight = area ? area.heightMm * MM_TO_POINTS : pageHeight;
  const contentWidth = Math.max(pageWidth - margin * 2, 1);
  const contentHeight = Math.max(pageHeight - margin * 2, 1);
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  const rotated = settings.rotation === 90 || settings.rotation === 270;
  const imageBoxWidth = rotated ? sourceHeight : sourceWidth;
  const imageBoxHeight = rotated ? sourceWidth : sourceHeight;
  const leftLimit = Math.max(OP_GUTTER, margin + areaX);
  const targetWidth = Math.max(Math.min(areaWidth, contentWidth, pageWidth - margin - leftLimit), 1);
  const targetHeight = Math.max(Math.min(areaHeight, contentHeight), 1);
  const fitScale = Math.min(targetWidth / imageBoxWidth, targetHeight / imageBoxHeight);
  const fillScale = Math.max(targetWidth / imageBoxWidth, targetHeight / imageBoxHeight);
  const selectedScaleMode = area ? "fit" : settings.scaleMode;
  const scale = Math.min(selectedScaleMode === "fill" ? fillScale : fitScale, targetWidth / imageBoxWidth);
  const drawWidth = sourceWidth * scale;
  const drawHeight = sourceHeight * scale;
  const boxWidth = imageBoxWidth * scale;
  const boxHeight = imageBoxHeight * scale;
  const left = Math.max(leftLimit, margin + areaX + (Math.min(areaWidth, contentWidth) - boxWidth) / 2);
  const bottom = pageHeight - margin - areaY - targetHeight + (targetHeight - boxHeight) / 2;

  if (settings.rotation === 90) {
    page.drawImage(image, {
      x: left + boxWidth,
      y: bottom,
      width: drawWidth,
      height: drawHeight,
      rotate: degrees(90)
    });
    return;
  }

  if (settings.rotation === 180) {
    page.drawImage(image, {
      x: left + boxWidth,
      y: bottom + boxHeight,
      width: drawWidth,
      height: drawHeight,
      rotate: degrees(180)
    });
    return;
  }

  if (settings.rotation === 270) {
    page.drawImage(image, {
      x: left,
      y: bottom + boxHeight,
      width: drawWidth,
      height: drawHeight,
      rotate: degrees(270)
    });
    return;
  }

  page.drawImage(image, {
    x: left,
    y: bottom,
    width: drawWidth,
    height: drawHeight
  });
}

function drawImageFooter(page, image, settings, label) {
  const footer = settings.template.footer;
  const footerHeight = getFooterHeightMm(label, settings) * MM_TO_POINTS;
  const padding = footer.paddingMm * MM_TO_POINTS;
  const targetWidth = Math.max(settings.pdfWidth - padding * 2, 1);
  const targetHeight = Math.max(footerHeight - padding * 2, 1);
  const scale = Math.min(targetWidth / image.width, targetHeight / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  const left = padding + (targetWidth - drawWidth) / 2;
  const bottom = padding + (targetHeight - drawHeight) / 2;

  page.drawRectangle({
    x: 0,
    y: 0,
    width: settings.pdfWidth,
    height: footerHeight,
    color: rgb(1, 1, 1),
    borderColor: rgb(0.78, 0.82, 0.88),
    borderWidth: 0.6
  });

  page.pushOperators(
    pushGraphicsState(),
    rectangle(padding, padding, targetWidth, targetHeight),
    clip(),
    endPath()
  );

  try {
    page.drawImage(image, {
      x: left,
      y: bottom,
      width: drawWidth,
      height: drawHeight
    });
  } finally {
    page.pushOperators(popGraphicsState());
  }
}

function getFooterHeightMm(label, settings) {
  if (label.productFooterZpl) return 26;
  return Number(settings.template.footer.heightMm) || DEFAULT_TEMPLATE.footer.heightMm;
}

async function drawProductFooter(pdf, page, productFooter, settings) {
  const template = settings.template;
  const footer = template.footer;
  const regularFont = await pdf.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdf.embedFont(StandardFonts.HelveticaBold);
  const footerHeight = footer.heightMm * MM_TO_POINTS;
  const padding = footer.paddingMm * MM_TO_POINTS;
  const x = padding;
  const y = padding;
  const width = settings.pdfWidth - padding * 2;
  const height = Math.min(footerHeight, settings.pdfHeight - padding * 2);
  const color = hexToRgb(footer.textColor);
  const headerParts = [];

  if (footer.showSku && productFooter.skuCount) headerParts.push(`SKU: ${productFooter.skuCount}`);
  if (footer.showTotalItems && productFooter.itemsCount) headerParts.push(`ITENS: ${productFooter.itemsCount}`);

  page.drawRectangle({
    x: 0,
    y: 0,
    width: settings.pdfWidth,
    height: footerHeight,
    color: rgb(1, 1, 1),
    borderColor: rgb(0.78, 0.82, 0.88),
    borderWidth: 0.6
  });

  const lines = buildFooterLines(productFooter, footer);
  const fontSize = pickFooterFontSize(lines, width, height, regularFont, boldFont, footer, headerParts.length > 0);
  const lineHeight = fontSize * footer.lineSpacing;
  let cursorY = y + height - fontSize - 2;

  if (headerParts.length) {
    page.drawText(toPdfSafeText(headerParts.join(" - ")), {
      x,
      y: cursorY,
      size: fontSize + 0.8,
      font: boldFont,
      color
    });
    cursorY -= lineHeight + 2;
  }

  for (const line of lines) {
    for (const wrapped of wrapText(line, width, regularFont, fontSize)) {
      if (cursorY < y) return;
      page.drawText(toPdfSafeText(wrapped), {
        x,
        y: cursorY,
        size: fontSize,
        font: regularFont,
        color
      });
      cursorY -= lineHeight;
    }
  }
}

function buildFooterLines(productFooter, footer) {
  return productFooter.lines.map((item) => {
    const parts = [];
    if (footer.showMarker && footer.marker) parts.push("-");
    if (footer.showQuantity && item.quantity) parts.push(`${item.quantity}x`);
    parts.push(item.text);
    return parts.join(" ");
  });
}

function pickFooterFontSize(lines, width, height, regularFont, boldFont, footer, hasHeader) {
  const sizeRange = PRODUCT_FONT_SIZES[footer.fontSize] || PRODUCT_FONT_SIZES.auto;

  for (let size = sizeRange.max; size >= sizeRange.min; size -= 0.5) {
    const lineHeight = size * footer.lineSpacing;
    const wrappedCount = lines.reduce((sum, line) => sum + wrapText(line, width, regularFont, size).length, 0);
    const headerHeight = hasHeader ? lineHeight + 2 : 0;
    const totalHeight = headerHeight + wrappedCount * lineHeight;
    const longestHeader = hasHeader ? boldFont.widthOfTextAtSize("SKU: 999 • ITENS: 999", size + 0.8) : 0;

    if (totalHeight <= height && longestHeader <= width) return size;
  }

  return sizeRange.min;
}

function wrapText(text, width, font, size) {
  const words = toPdfSafeText(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;

    if (font.widthOfTextAtSize(candidate, size) <= width) {
      current = candidate;
      continue;
    }

    if (current) lines.push(current);
    current = word;
  }

  if (current) lines.push(current);
  return lines.length ? lines : [String(text)];
}

function extractProductFooter(prefix, label) {
  const candidates = [
    ...extractPlainProductLines(prefix),
    ...extractPlainProductLines(label),
    ...extractFdFields(label)
  ];
  const usable = normalizeProductCandidates(candidates);

  if (!usable.lines.length) return null;
  return usable;
}

function extractPlainProductLines(text) {
  return String(text)
    .replace(/:Z64:[A-Za-z0-9+/=\s]+:[A-F0-9]{4}/gim, " ")
    .replace(/~DGR:[\s\S]*?(?=\^XA|$)/gim, " ")
    .replace(/\^[A-Z0-9@]{1,3}[^~^]*/gim, "\n")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function extractFdFields(text) {
  const fields = [];
  for (const match of String(text).matchAll(/\^FD([\s\S]*?)\^FS/gim)) {
    const value = match[1].replace(/\^FH\\?/gi, "").replace(/\\[0-9A-F]{2}/gi, " ").trim();
    if (value) fields.push(value);
  }
  return fields;
}

function normalizeProductCandidates(candidates) {
  const cleaned = candidates
    .flatMap((line) => String(line).split(/\r?\n+/))
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .filter((line) => !/^\^|^~|Z64:|DEMO\.GRF/i.test(line));
  const headerIndex = cleaned.findIndex((line) => /\b(SKU|ITENS?|QTD|QUANTIDADE|PRODUTOS?)\b/i.test(line));
  const productLike = cleaned.filter((line) => isProductLine(line));
  const selected = headerIndex >= 0 ? cleaned.slice(headerIndex, headerIndex + 30) : productLike;
  const header = selected.find((line) => /\b(SKU|ITENS?)\b/i.test(line)) || "";
  const lines = selected
    .filter((line) => line !== header)
    .filter((line) => isProductLine(line))
    .map(parseProductLine);
  const uniqueLines = dedupeProducts(lines);

  return {
    skuCount: extractHeaderNumber(header, /SKU\s*:?\s*(\d+)/i) || uniqueLines.length || null,
    itemsCount:
      extractHeaderNumber(header, /ITENS?\s*:?\s*(\d+)/i) ||
      uniqueLines.reduce((sum, item) => sum + (item.quantity || 1), 0) ||
      null,
    lines: uniqueLines
  };
}

async function extractProductsFromChecklistImage(pngBytes) {
  try {
    const text = await recognizeTextFromImage(pngBytes);
    return normalizeOcrProductText(text);
  } catch (error) {
    console.warn("OCR indisponível ou sem leitura útil:", error?.message || error);
    return null;
  }
}

async function recognizeTextFromImage(pngBytes) {
  const worker = await getOcrWorker();
  const variants = await buildOcrImageVariants(pngBytes);
  let bestText = "";
  let bestScore = 0;

  for (const variant of variants) {
    const result = await worker.recognize(Buffer.from(variant));
    const text = result?.data?.text || "";
    const score = scoreOcrText(text);

    if (score > bestScore) {
      bestText = text;
      bestScore = score;
    }
  }

  return bestText;
}

async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = createOcrWorker();
  }

  return ocrWorkerPromise;
}

async function createOcrWorker() {
  const { createWorker } = await import("tesseract.js");

  try {
    return await createWorker("por");
  } catch {
    return createWorker("eng");
  }
}

async function buildOcrImageVariants(pngBytes) {
  const variants = [Buffer.from(pngBytes)];

  try {
    const { default: sharp } = await import("sharp");
    const rotations = [90, 270, 180];

    for (const rotation of rotations) {
      const rotated = await sharp(Buffer.from(pngBytes)).rotate(rotation).png().toBuffer();
      variants.push(rotated);

      const metadata = await sharp(rotated).metadata();
      if (metadata.width && metadata.height) {
        const cropTop = Math.floor(metadata.height * 0.52);
        const cropHeight = metadata.height - cropTop;
        if (cropHeight > 20) {
          variants.push(
            await sharp(rotated)
              .extract({ left: 0, top: cropTop, width: metadata.width, height: cropHeight })
              .resize({ width: Math.max(metadata.width * 2, 1200), withoutEnlargement: false })
              .grayscale()
              .png()
              .toBuffer()
          );
        }
      }
    }
  } catch (error) {
    console.warn("Pré-processamento de OCR indisponível:", error?.message || error);
  }

  return dedupeBuffers(variants).slice(0, 6);
}

async function prepareChecklistFooterImage(pngBytes, zpl = "") {
  try {
    const { default: sharp } = await import("sharp");
    const embeddedFooter = await extractEmbeddedChecklistTable(zpl, sharp);
    if (embeddedFooter) return embeddedFooter;

    const source = Buffer.from(pngBytes);
    const candidates = [];

    for (const rotation of [0, 90, 270, 180]) {
      const rotated = await sharp(source)
        .rotate(rotation)
        .flatten({ background: "#ffffff" })
        .png()
        .toBuffer();
      const trimmed = await cropImageToInk(rotated);
      if (trimmed) candidates.push(trimmed);

      const metadata = await sharp(rotated).metadata();
      if (metadata.width && metadata.height && metadata.height > 40) {
        for (const start of [0.28, 0.4, 0.52, 0.64]) {
          const cropTop = Math.floor(metadata.height * start);
          const cropHeight = metadata.height - cropTop;
          if (cropHeight <= 20) continue;

          const partial = await sharp(rotated)
            .extract({ left: 0, top: cropTop, width: metadata.width, height: cropHeight })
            .png()
            .toBuffer();
          const partialTrimmed = await cropImageToInk(partial);
          if (partialTrimmed) candidates.push(partialTrimmed);
        }
      }
    }

    const ranked = [];
    for (const candidate of dedupeBuffers(candidates)) {
      const metadata = await sharp(candidate).metadata();
      if (!metadata.width || !metadata.height) continue;
      const ink = await getInkStats(candidate);
      if (ink.darkPixels < 80) continue;
      ranked.push({
        buffer: candidate,
        score: scoreFooterImageCandidate(metadata.width, metadata.height, ink.darkPixels)
      });
    }

    ranked.sort((a, b) => b.score - a.score);
    return ranked[0] ? await orientFooterImage(ranked[0].buffer) : Buffer.from(pngBytes);
  } catch (error) {
    console.warn("Recorte do checklist indisponível:", error?.message || error);
    return Buffer.from(pngBytes);
  }
}

async function extractEmbeddedChecklistTable(zpl, sharp) {
  const image = decodeEmbeddedZplGraphic(zpl);
  if (!image) return null;

  const landscape = await sharp(image.rgba, {
    raw: {
      width: image.width,
      height: image.height,
      channels: 4
    }
  })
    .rotate(90)
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();
  const metadata = await sharp(landscape).metadata();
  if (!metadata.width || !metadata.height) return landscape;

  const tableCrop = {
    left: Math.floor(metadata.width * 0.025),
    top: Math.floor(metadata.height * 0.275),
    width: Math.floor(metadata.width * 0.95),
    height: Math.floor(metadata.height * 0.17)
  };

  const compactTable = await cropCompactChecklistTable(landscape, metadata, sharp);
  if (compactTable) return compactTable;

  return cropAndPadImage(landscape, tableCrop, sharp);
}

async function cropCompactChecklistTable(imageBytes, metadata, sharp) {
  const tableTop = Math.floor(metadata.height * 0.275);
  const tableHeight = Math.floor(metadata.height * 0.17);
  const productCrop = safeCrop(metadata, {
    left: Math.floor(metadata.width * 0.025),
    top: tableTop,
    width: Math.floor(metadata.width * 0.425),
    height: tableHeight
  });
  const variationCrop = safeCrop(metadata, {
    left: Math.floor(metadata.width * 0.455),
    top: tableTop,
    width: Math.floor(metadata.width * 0.31),
    height: tableHeight
  });
  const quantityCrop = safeCrop(metadata, {
    left: Math.floor(metadata.width * 0.775),
    top: tableTop,
    width: Math.floor(metadata.width * 0.052),
    height: tableHeight
  });

  if (!productCrop || !variationCrop || !quantityCrop) return null;

  const productColumn = await sharp(imageBytes).extract(productCrop).png().toBuffer();
  const variationColumn = await sharp(imageBytes).extract(variationCrop).png().toBuffer();
  const quantityColumn = await sharp(imageBytes).extract(quantityCrop).png().toBuffer();
  const gap = 8;
  const width = productCrop.width + variationCrop.width + quantityCrop.width + gap * 2;
  const height = Math.max(productCrop.height, variationCrop.height, quantityCrop.height);

  const compact = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: "#ffffff"
    }
  })
    .composite([
      { input: productColumn, left: 0, top: 0 },
      { input: variationColumn, left: productCrop.width + gap, top: 0 },
      { input: quantityColumn, left: productCrop.width + variationCrop.width + gap * 2, top: 0 }
    ])
    .png()
    .toBuffer();

  return sharp(compact)
    .trim({ background: "#ffffff", threshold: 12 })
    .extend({ top: 8, bottom: 8, left: 8, right: 8, background: "#ffffff" })
    .png()
    .toBuffer();
}

async function cropAndPadImage(imageBytes, crop, sharp) {
  return sharp(imageBytes)
    .extract(crop)
    .trim({ background: "#ffffff", threshold: 12 })
    .extend({ top: 8, bottom: 8, left: 8, right: 8, background: "#ffffff" })
    .png()
    .toBuffer();
}

function safeCrop(metadata, crop) {
  const left = clampNumber(crop.left, 0, metadata.width - 1);
  const top = clampNumber(crop.top, 0, metadata.height - 1);
  const width = clampNumber(crop.width, 1, metadata.width - left);
  const height = clampNumber(crop.height, 1, metadata.height - top);

  if (width < 2 || height < 2) return null;
  return { left, top, width, height };
}

function decodeEmbeddedZplGraphic(zpl) {
  const match = String(zpl).match(/~DGR:[^,]+,(\d+),(\d+),:Z64:([A-Za-z0-9+/=\s]+):[A-F0-9]{4}/i);
  if (!match) return null;

  try {
    const totalBytes = Number(match[1]);
    const rowBytes = Number(match[2]);
    const compressed = Buffer.from(match[3].replace(/\s+/g, ""), "base64");
    const bitmap = zlib.inflateSync(compressed);
    const height = Math.floor(totalBytes / rowBytes);
    const width = rowBytes * 8;
    const gray = Buffer.alloc(width * height, 255);
    const rgba = Buffer.alloc(width * height * 4, 255);

    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const byte = bitmap[y * rowBytes + (x >> 3)];
        const isBlack = (byte >> (7 - (x & 7))) & 1;
        const color = isBlack ? 0 : 255;
        gray[y * width + x] = color;
        const offset = (y * width + x) * 4;
        rgba[offset] = color;
        rgba[offset + 1] = color;
        rgba[offset + 2] = color;
        rgba[offset + 3] = 255;
      }
    }

    return { width, height, gray, rgba };
  } catch (error) {
    console.warn("Não foi possível decodificar a imagem ZPL do checklist:", error?.message || error);
    return null;
  }
}

function hasEmbeddedZplGraphic(zpl) {
  return /~DGR:[^,]+,\d+,\d+,:Z64:/i.test(String(zpl || ""));
}

async function orientFooterImage(imageBytes) {
  const { default: sharp } = await import("sharp");
  const oriented = [];

  for (const rotation of [180, 0, 90, 270]) {
    const buffer = await sharp(imageBytes)
      .rotate(rotation)
      .flatten({ background: "#ffffff" })
      .png()
      .toBuffer();
    const metadata = await sharp(buffer).metadata();
    const ink = await getInkStats(buffer);
    if (!metadata.width || !metadata.height || ink.darkPixels < 80) continue;

    oriented.push({
      buffer,
      score: scoreFinalFooterOrientation(metadata.width, metadata.height, ink, rotation)
    });
  }

  oriented.sort((a, b) => b.score - a.score);
  return oriented[0]?.buffer || imageBytes;
}

async function cropImageToInk(imageBytes) {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(imageBytes)
    .flatten({ background: "#ffffff" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bounds = getInkBounds(data, info.width, info.height);

  if (!bounds || bounds.darkPixels < 80) return null;

  const padding = 8;
  const left = Math.max(bounds.minX - padding, 0);
  const top = Math.max(bounds.minY - padding, 0);
  const right = Math.min(bounds.maxX + padding, info.width - 1);
  const bottom = Math.min(bounds.maxY + padding, info.height - 1);

  return sharp(imageBytes)
    .extract({
      left,
      top,
      width: Math.max(right - left + 1, 1),
      height: Math.max(bottom - top + 1, 1)
    })
    .flatten({ background: "#ffffff" })
    .png()
    .toBuffer();
}

async function getInkStats(imageBytes) {
  const { default: sharp } = await import("sharp");
  const { data, info } = await sharp(imageBytes)
    .flatten({ background: "#ffffff" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return getInkBounds(data, info.width, info.height) || { darkPixels: 0 };
}

function getInkBounds(data, width, height) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  let darkPixels = 0;

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = data[y * width + x];
      if (value > 210) continue;

      darkPixels += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (!darkPixels) return null;
  return { minX, minY, maxX, maxY, darkPixels };
}

function scoreFooterImageCandidate(width, height, darkPixels) {
  const ratio = width / Math.max(height, 1);
  const area = width * height;
  const wideBonus = ratio >= 1.8 ? 800000 : 0;
  const tableRatioBonus = ratio >= 2.5 && ratio <= 9 ? 500000 : 0;
  const veryTallPenalty = ratio < 1.2 ? 900000 : 0;

  return darkPixels * 10 + area + wideBonus + tableRatioBonus - veryTallPenalty;
}

function scoreFinalFooterOrientation(width, height, ink, rotation) {
  const ratio = width / Math.max(height, 1);
  const wideScore = ratio >= 1 ? ratio * 100000 : -500000;
  const centeredInkScore = (ink.maxY - ink.minY + 1) / Math.max(height, 1);
  const upsideDownPenalty = ink.minY < height * 0.08 ? 80000 : 0;
  const knownChecklistBonus = rotation === 180 ? 90000 : 0;

  return wideScore + centeredInkScore * 50000 + ink.darkPixels + knownChecklistBonus - upsideDownPenalty;
}

function scoreOcrText(text) {
  const normalized = normalizeOcrProductText(text);
  if (!normalized?.lines?.length) return 0;

  return (
    normalized.lines.length * 10 +
    normalized.lines.reduce((sum, item) => sum + Math.min(item.text.length, 80), 0)
  );
}

function normalizeOcrProductText(text) {
  const lines = String(text)
    .split(/\r?\n+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const productHeaderIndex = lines.findIndex((line) => /produto/i.test(line));
  const candidateLines = (productHeaderIndex >= 0 ? lines.slice(productHeaderIndex + 1) : lines)
    .filter((line) => !isOcrNoiseLine(line))
    .map(parseOcrProductLine)
    .filter((item) => item.text.length >= 4);
  const products = dedupeProducts(candidateLines).slice(0, 12);

  if (!products.length) return null;

  return {
    skuCount: products.length,
    itemsCount: products.reduce((sum, item) => sum + (item.quantity || 1), 0),
    lines: products
  };
}

function isOcrNoiseLine(line) {
  return (
    /^(shopee|checklist|id pedido|pedido|nf|série|serie|emissão|emissao|sku|qnt|quantidade|variação|variacao)$/i.test(
      line
    ) ||
    /atenção|atencao|vendedor|pacote|controle/i.test(line) ||
    /^[\W_]+$/.test(line) ||
    /^\d+$/.test(line)
  );
}

function parseOcrProductLine(line) {
  const withoutPrefix = line
    .replace(/^[✓✔*\-•\s]+/, "")
    .replace(/^\d+\s*[-.)]?\s*/, "")
    .trim();
  const quantityMatch =
    withoutPrefix.match(/(?:^|\s)(\d+)\s*x\s+(.+)/i) || withoutPrefix.match(/(.+?)\s+(\d+)\s*$/);

  if (quantityMatch?.[2] && /^\d+$/.test(quantityMatch[2])) {
    return {
      quantity: Number(quantityMatch[2]),
      text: quantityMatch[1].trim()
    };
  }

  if (quantityMatch?.[1] && quantityMatch?.[2]) {
    return {
      quantity: Number(quantityMatch[1]),
      text: quantityMatch[2].trim()
    };
  }

  return {
    quantity: null,
    text: withoutPrefix
  };
}

function isProductLine(line) {
  return /^(✓|✔|-|\*)\s*\S+/.test(line) || /^\d+\s*x\s+\S+/i.test(line);
}

function parseProductLine(line) {
  const withoutMarker = line.replace(/^(✓|✔|-|\*)\s*/, "").trim();
  const quantityMatch = withoutMarker.match(/^(\d+)\s*x\s+(.+)/i);

  if (quantityMatch) {
    return {
      quantity: Number(quantityMatch[1]),
      text: quantityMatch[2].trim()
    };
  }

  return {
    quantity: null,
    text: withoutMarker
  };
}

function dedupeProducts(lines) {
  const seen = new Set();
  return lines.filter((line) => {
    const key = `${line.quantity || ""}:${line.text}`.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupeBuffers(buffers) {
  const seen = new Set();

  return buffers.filter((buffer) => {
    const key = `${buffer.length}:${buffer.subarray(0, 24).toString("base64")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractHeaderNumber(header, pattern) {
  const match = String(header).match(pattern);
  return match ? Number(match[1]) : null;
}

function getTemplateSettings(body) {
  const clientTemplate = parseTemplate(body?.templateJson);
  const template = mergeTemplate(DEFAULT_TEMPLATE, clientTemplate);
  const footer = template.footer;

  footer.heightMm = clampNumber(Number(footer.heightMm), 12, 55);
  footer.gapMm = clampNumber(Number(footer.gapMm), 0, 8);
  footer.paddingMm = clampNumber(Number(footer.paddingMm), 1, 8);
  footer.lineSpacing = clampNumber(Number(footer.lineSpacing), 0.9, 1.8);
  footer.fontSize = PRODUCT_FONT_SIZES[footer.fontSize] ? footer.fontSize : "auto";
  footer.marker = String(footer.marker || "✓").slice(0, 2);
  footer.textColor = /^#[0-9a-f]{6}$/i.test(footer.textColor) ? footer.textColor : "#111827";

  template.protectedArea = {
    xMm: 0,
    yMm: 0,
    widthMm: 100,
    heightMm: clampNumber(150 - footer.heightMm - footer.gapMm, 80, 150)
  };

  return template;
}

function parseTemplate(templateJson) {
  if (!templateJson) return null;

  try {
    return JSON.parse(String(templateJson));
  } catch {
    return null;
  }
}

function mergeTemplate(base, override) {
  if (!override || typeof override !== "object") return structuredClone(base);

  return {
    ...base,
    ...override,
    protectedArea: {
      ...base.protectedArea,
      ...(override.protectedArea || {})
    },
    footer: {
      ...base.footer,
      ...(override.footer || {})
    }
  };
}

function hexToRgb(hex) {
  const normalized = /^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : "111827";
  const value = Number.parseInt(normalized, 16);
  return rgb(((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255);
}

function toPdfSafeText(text) {
  return String(text)
    .replace(/[✓✔]/g, "-")
    .replace(/[•]/g, "-")
    .replace(/[^\x20-\x7eÀ-ÿ]/g, "");
}

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

async function renderZplToPng(zpl, settings) {
  const embeddedImage = decodeEmbeddedZplGraphic(zpl);
  if (embeddedImage) {
    return encodeGrayscalePng(embeddedImage.width, embeddedImage.height, embeddedImage.gray);
  }

  let lastErrorDetails = "";

  for (let attempt = 1; attempt <= LABELARY_MAX_ATTEMPTS; attempt += 1) {
    await waitForLabelarySlot();

    const formData = new FormData();
    formData.append("file", new Blob([zpl], { type: "text/plain" }), "label.zpl");

    const response = await fetch(settings.labelaryUrl, {
      method: "POST",
      headers: {
        Accept: "image/png"
      },
      body: formData
    });

    if (response.ok) {
      return new Uint8Array(await response.arrayBuffer());
    }

    lastErrorDetails = await response.text().catch(() => "");

    if (response.status === 429 || response.status >= 500) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const retryDelay = Number.isFinite(retryAfter)
        ? retryAfter * 1000
        : LABELARY_MIN_INTERVAL_MS * (attempt + 1);
      await delay(retryDelay);
      continue;
    }

    break;
  }

  const error = new Error(lastErrorDetails || "Falha ao renderizar etiqueta ZPL.");
  error.statusCode = 422;
  error.publicMessage =
    "O renderizador não conseguiu interpretar uma das etiquetas. Verifique o ZPL e tente novamente.";
  throw error;
}

function encodeGrayscalePng(width, height, gray) {
  const pixels = Buffer.from(gray.buffer, gray.byteOffset, gray.byteLength);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const scanlines = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const scanlineOffset = y * (width + 1);
    scanlines[scanlineOffset] = 0;
    pixels.copy(scanlines, scanlineOffset + 1, y * width, (y + 1) * width);
  }

  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "binary"),
    createPngChunk("IHDR", ihdr),
    createPngChunk("IDAT", zlib.deflateSync(scanlines, { level: 1 })),
    createPngChunk("IEND", Buffer.alloc(0))
  ]);
}

function encodeRgbaPng(width, height, rgba) {
  const pixels = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const scanlines = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const scanlineOffset = y * (width * 4 + 1);
    scanlines[scanlineOffset] = 0;
    pixels.copy(scanlines, scanlineOffset + 1, y * width * 4, (y + 1) * width * 4);
  }

  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "binary"),
    createPngChunk("IHDR", ihdr),
    createPngChunk("IDAT", zlib.deflateSync(scanlines)),
    createPngChunk("IEND", Buffer.alloc(0))
  ]);
}

function createPngChunk(type, data) {
  const typeBytes = Buffer.from(type);
  const length = Buffer.alloc(4);
  const crc = Buffer.alloc(4);

  length.writeUInt32BE(data.length);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));

  return Buffer.concat([length, typeBytes, data, crc]);
}

const PNG_CRC_TABLE = new Uint32Array(256).map((_value, index) => {
  let crc = index;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = PNG_CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function waitForLabelarySlot() {
  const now = Date.now();
  const waitMs = Math.max(0, lastLabelaryRequestAt + LABELARY_MIN_INTERVAL_MS - now);
  if (waitMs > 0) {
    await delay(waitMs);
  }
  lastLabelaryRequestAt = Date.now();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendError(res, error) {
  if (error.audit || error.repeats) {
    return res.status(error.statusCode).json({error:error.publicMessage,audit:error.audit,repeats:error.repeats});
  }
  console.error(error);
  const message =
    error?.publicMessage ||
    "Não foi possível converter o arquivo agora. Confira o ZPL ou tente novamente em instantes.";
  res.status(error?.statusCode || 500).json({ error: message });
}

app.listen(PORT, HOST, () => {
  console.log(`Servidor ZPL ativo em http://${HOST}:${PORT}`);
});
