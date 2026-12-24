import AdmZip from "adm-zip";
import { SaxesParser } from "saxes";
import barcode from "@zxing/library";
import PDFDocument from "pdfkit";
import writeExcelFile from "write-excel-file/node";

function fail(message) {
  throw Object.assign(new Error(message), { statusCode: 400, publicMessage: message });
}

// Shopee declares A1 even when the worksheet contains many rows.
function readRows(buffer) {
  const zip = new AdmZip(buffer);
  const sheets = zip.getEntries().filter(e => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.entryName));
  if (sheets.length !== 1) fail("Use a planilha original de empacotamento da Shopee com uma aba.");
  const strings = [], rows = [];
  function parse(entry, shared) {
    if (!entry || entry.header.size > 8_000_000) fail("Planilha ausente ou muito grande.");
    const parser = new SaxesParser();
    let row, cell, value, reading;
    parser.on("doctype", () => fail("XML inválido."));
    parser.on("opentag", ({name, attributes}) => {
      if (name === "row") row = Object.defineProperty({}, "line", {value:Number(attributes.r)});
      if (name === "c") cell = attributes;
      if (name === "si" || name === "c") value = "";
      reading = name === "t" || name === "v";
    });
    parser.on("text", text => { if (reading) value += text; });
    parser.on("closetag", ({name}) => {
      reading = false;
      if (shared && name === "si") strings.push(value);
      if (name === "c") row[cell.r.replace(/\d+$/, "")] = cell.t === "s" ? strings[Number(value)] : value;
      if (name === "row" && Object.values(row).some(Boolean)) rows.push(row);
    });
    parser.write(entry.getData().toString("utf8")).close();
  }
  const shared = zip.getEntry("xl/sharedStrings.xml");
  if (shared) parse(shared, true);
  parse(sheets[0], false);
  return rows;
}

export function products(info) {
  const parts = info.split(/\[\d+\]\s*Product Name:\s*/i);
  if (parts.shift().trim() || !parts.length) fail("Formato de product_info não reconhecido.");
  return parts.map(part => {
    const match = part.match(/^([\s\S]*?);\s*Variation Name:([\s\S]*?);\s*Price:[^;]*;\s*Quantity:\s*(\d+)\s*;\s*SKU Reference No\.:\s*([^;]*)(?:;[\s\S]*)?$/i);
    if (!match || !match[1].trim() || !Number(match[3])) fail("Produto ou quantidade inválida na planilha.");
    return { name: match[1].trim(), variation: match[2].trim(), qty: match[3], sku: match[4].trim() || "Sem SKU" };
  });
}

function trackingCodes(image) {
  if (!image) return [];
  const {width, height, gray} = image;
  const reader = new barcode.Code128Reader();
  const codes = new Set();
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 80))) {
    const row = new barcode.BitArray(width);
    for (let x = 0; x < width; x++) if (!gray[y * width + x]) row.set(x);
    try {
      const code = reader.decodeRow(y, row).getText();
      if (/^(?:BR[A-Z0-9]{10,20}|AE\d{9}BR)$/.test(code)) codes.add(code);
    } catch { /* Most scan lines contain no barcode. */ }
  }
  return [...codes];
}

export function tracking(image) {
  // Keep the original history key for conversions without a spreadsheet.
  const codes = trackingCodes(image).filter(code => code.startsWith("BR"));
  return codes.length === 1 ? codes[0] : null;
}

function packingGroups(entries) {
  const families = new Map();
  const last = [];
  for (const {label, items} of entries) {
    const quantities = new Map();
    for (const {sku, name, variation, qty} of items) {
      const id = JSON.stringify([sku === "Sem SKU" ? ["name", name] : ["sku", sku], variation]);
      quantities.set(id, (quantities.get(id) || 0) + Number(qty));
    }
    // Canonicalize only the key: preserve the printed product order.
    const ids = [...quantities.keys()].sort();
    const key = JSON.stringify([label.storeId, ids]);
    if (!families.has(key)) families.set(key, {multiple: ids.length > 1, groups: new Map()});
    const {groups} = families.get(key);
    const amounts = JSON.stringify(ids.map(id => quantities.get(id)));
    if (!groups.has(amounts)) groups.set(amounts, []);
    groups.get(amounts).push({label, items});
  }

  const ranked = [];
  for (const {multiple, groups} of families.values()) {
    const block = { groups: [], count: 0 };
    for (const group of [...groups.values()].sort((a,b) => b.length - a.length)) {
      if (multiple && group.length === 1) last.push(group);
      else {
        block.groups.push(group);
        block.count += group.length;
      }
    }
    if (block.count) ranked.push(block);
  }
  return ranked.sort((a,b) => b.count - a.count).flatMap(block => block.groups).concat(last);
}

export function packingOrder(entries) {
  let page = 0;
  return packingGroups(entries).flatMap((group, index) => {
    const units = group.reduce((sum, entry) =>
      entry.items.reduce((total, item) => total + Number(item.qty), sum), 0);
    return group.map((entry, position) => ({
      ...entry, page: ++page, total: entries.length, group: index + 1,
      position: position + 1, count: group.length, units
    }));
  });
}

const graphemes = new Intl.Segmenter("pt-BR", {granularity:"grapheme"});
const unsupported = /[^\x20-\x7e\xa0-\xff\u2010-\u2026]/u;

function printableItems(entry) {
  return entry.items.map(item => {
    const copy = {...item};
    for (const [key, field] of [["name","produto"],["variation","variação"],["sku","SKU"]]) {
      const value = item[key].normalize("NFC");
      copy[key] = value;
      if (!unsupported.test(value)) continue;
      let text = "";
      // Remove whole emoji sequences, including modifiers, flags and joined symbols.
      for (const {segment} of graphemes.segment(value)) {
        if (unsupported.test(segment) && /[\p{Extended_Pictographic}\p{Emoji_Presentation}\u20e3]/u.test(segment)) {
          continue;
        }
        text += segment;
      }
      const order = entry.label.history.orderId || entry.label.history.tracking;
      if (!text.trim() || unsupported.test(text)) {
        fail("Pedido " + order + ": confira o campo " + field + ". Não foi possível imprimi-lo com segurança.");
      }
      copy[key] = key === "sku" ? text.trim() : text.trim().replace(/ {2,}/g," ");
    }
    return copy;
  });
}

function sheetRows(buffer, sheetIndex) {
  let rows;
  try { rows = readRows(buffer); }
  catch (e) { if (e.publicMessage) throw e; fail("Não foi possível ler a planilha. Use o Excel original (.xlsx)."); }
  const header = rows.shift() || {};
  const key = name => Object.keys(header).find(k => header[k] === name);
  const track = key("tracking_number"), info = key("product_info");
  if (!track || !info || !rows.length) fail("A planilha precisa de tracking_number e product_info preenchidos.");
  const idKey = key("order_sn");
  return rows.map(row => ({sheetIndex,line:row.line,track:row[track],info:row[info],id:row[idKey]}));
}

export async function attachPacking(labels, buffers, decode, identify, onProgress, readCodes=trackingCodes) {
  const rows = (Array.isArray(buffers) ? buffers : [buffers]).flatMap(sheetRows);
  const audit = {labels:labels.length, rows:rows.length, matched:0, duplicates:0,
    missingRows:0, missingLabels:0, issues:[]};
  const orders = new Map();
  const ids = new Set();
  function issue(reason, code, number, order) {
    audit.issues.push({reason, tracking:code, number, row:order?.row, orderId:order?.orderId,sheetIndex:order?.sheetIndex});
  }
  for (const [i,row] of rows.entries()) {
    // Retire Perto de Você appends a second identifier only in the spreadsheet.
    const code = row.track?.trim().replace(/^(BR\d{12}[A-Z])SPXLM\d{8}$/, "$1");
    const order = {row:row.line || i+2, orderId:row.id?.trim() || "",sheetIndex:row.sheetIndex};
    if (order.orderId && ids.has(order.orderId)) issue("Pedido repetido",code,null,order);
    ids.add(order.orderId);
    if (!code) issue("Rastreio ausente na planilha", "", null, order);
    else if (orders.has(code)) {
      const first = orders.get(code);
      issue("Rastreio repetido na planilha (linha " + first.row + ")", code, null, order);
      first.ambiguous = true;
    } else orders.set(code, order);
    try { order.items = products(row.info || ""); }
    catch (error) {
      if (!error.publicMessage) throw error;
      issue(error.publicMessage, code, null, order);
    }
  }
  const entries = [];
  const seen = new Map();
  for (const [index, label] of labels.entries()) {
    if (index % 8 === 0) {
      onProgress?.(index, labels.length);
      await new Promise(resolve=>setImmediate(resolve));
    }
    const number = index + 1;
    const image = decode(label.zpl);
    const codes = readCodes(image);
    if (!codes.length) {
      issue("Rastreio ilegível na etiqueta", "", number);
      continue;
    }
    const matches = codes.filter(code => orders.has(code));
    if (matches.length > 1) {
      issue("Mais de um rastreio da etiqueta consta na planilha", matches.join(" / "), number);
      continue;
    }
    const code = matches[0] ?? codes.join(" / ");
    const order = orders.get(matches[0]);
    if (seen.has(code)) {
      audit.duplicates++;
      issue("Etiqueta repetida (original nº " + seen.get(code) + ")", code, number, order);
      continue;
    }
    seen.set(code, number);
    if (!order) {
      audit.missingRows++;
      issue("Etiqueta sem pedido na planilha", code, number);
      continue;
    }
    if (order.ambiguous || !order.items) {
      issue("Pedido sem vínculo seguro", code, number, order);
      continue;
    }
    audit.matched++;
    const {items,orderId} = order;
    label.history = {items,orderId,tracking:code};
    label.sheetIndex = order.sheetIndex;
    label.storeId = identify(image, label);
    entries.push({label, items});
    label.productFooter = null;
  }
  onProgress?.(labels.length,labels.length);
  for (const [code,order] of orders) if (!seen.has(code)) {
    audit.missingLabels++;
    issue("Pedido sem etiqueta", code, null, order);
  }
  if (audit.issues.length) {
    const message = "Lote incompatível. Corrija os arquivos para liberar a impressão.";
    throw Object.assign(new Error(message), {statusCode:422, publicMessage:message, audit});
  }
  return {entries, audit};
}

export function layoutPacking(labels, entries) {
  const metrics = new PDFDocument({autoFirstPage:false});
  const groups = [];
  packingOrder(entries).forEach((entry, index) => {
    const items = printableItems(entry);
    if (entry.position === 1) {
      const {group, page, count, units} = entry;
      groups.push({group, page, count, units, items, storeId:entry.label.storeId});
    }
    const {label} = entry;
    label.history.group = entry.group;
    label.packing = layout({...entry,items}, metrics);
    labels[index] = label;
    label.index = index + 1;
  });
  return groups;
}

export async function auditExcel(issues) {
  const data = [["Inconsistência","Etiqueta (entrada)","Linha Excel","ID do pedido","Rastreio"]
    .map(value=>({value,fontWeight:"bold"}))];
  for (const item of issues) {
    data.push([item.reason,item.number,item.row,item.orderId,item.tracking]
      .map(value=>value == null ? null : {value,type:typeof value==="number"?Number:String}));
  }
  return writeExcelFile(data,{columns:[60,22,16,26,26].map(width=>({width}))}).toBuffer();
}

// Coordinates in PDF points, shared with the preview. Reserve at most 30 mm.
function layout({items, page, total, group, position, count, units}, doc) {
  const width = 100 * 72 / 25.4, height = width * 1.5;
  const pad = n => String(n).padStart(2, "0");
  const titles = [
    `ETIQUETA ${pad(page)}/${pad(total)}`,
    `GRUPO ${pad(group)}  |  ${pad(position)}/${pad(count)}`,
    `SEPARAR: ${units} ${units === 1 ? "UNIDADE" : "UNIDADES"}`
  ];
  doc.font("Helvetica-Bold").fontSize(8);
  const lengths = titles.map(text => doc.widthOfString(text));
  const scale = Math.min(1, (width - 22) / lengths.reduce((a,b) => a+b));
  const gap = (width - 10 - lengths.reduce((a,b) => a+b) * scale) / 2;
  let x = 5;
  const header = titles.map((text,i) => {
    const line = {text, x, y:3, size:8*scale, bold:true};
    x += lengths[i]*scale + gap;
    return line;
  });
  for (let size = 9; size >= 6; size -= 0.5) {
    const lines = [...header];
    let y = 17;
    function column(value, x, max, fontSize, bold, badge = false) {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fontSize);
      let offset = y;
      while (value) {
        let n = 0;
        while (n < value.length && doc.widthOfString(value.slice(0,n+1)) <= max) n++;
        if (n < value.length) n = value.lastIndexOf(" ", n) > 0 ? value.lastIndexOf(" ", n) : n;
        if (!n || offset > 85) return 100;
        const text = value.slice(0,n);
        lines.push({x:badge ? x+(30-doc.widthOfString(text))/2 : x,y:offset,text,size:fontSize,bold,badge});
        value = value.slice(n).trimStart();
        offset += fontSize * 1.15;
      }
      return offset;
    }
    for (const item of items) {
      const start = y;
      const quantity = column(item.qty+"x", 5, 30, Math.min(size+3,46/(item.qty.length+1)), true, true);
      const product = column(item.name, 39, width-109, size, false);
      y = product;
      if (item.variation) y = column(item.variation, 39, width-109, size, true);
      const end = y;
      y = start;
      const sku = column(item.sku, width-65, 60, size-0.5, true);
      y = Math.max(quantity, sku, end) + (size <= 6.5 ? 3 : 4);
      if (y > 85) break;
    }
    if (y <= 85) return {width,height,top:height-y,lines};
  }
  fail("Lista maior que a área segura do rodapé. Nenhum produto foi cortado. Revise o pedido.");
}

export function drawPacking(doc, png, {width,height,top,lines}, gutter) {
  const image = doc.openImage(png);
  const w = Math.min(width - gutter, top * image.width / image.height);
  const h = w * image.height / image.width;
  doc.image(image, Math.max(gutter, (width-w)/2), (top-h)/2, {width:w});
  doc.moveTo(5,top).lineTo(width-5,top).lineWidth(0.7).stroke();
  doc.moveTo(5,top+12).lineTo(width-5,top+12).lineWidth(0.5).stroke();
  for (const line of lines) {
    if (line.badge) doc.rect(5,top+line.y-1,30,line.size*1.15+2).fill("black");
    doc.fillColor(line.badge ? "white" : "black");
    doc.font(line.bold ? "Helvetica-Bold" : "Helvetica").fontSize(line.size)
      .text(line.text,line.x,top+line.y,{lineBreak:false});
  }
}
