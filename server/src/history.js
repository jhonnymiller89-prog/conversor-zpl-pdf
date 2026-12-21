import { randomUUID, createHash, createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {gzipSync,gunzipSync} from "node:zlib";
import postgres from "postgres";
import writeExcelFile from "write-excel-file/node";

const unavailable = () => Object.assign(new Error(), {statusCode:503,
  publicMessage:"Histórico indisponível. Ainda é possível gerar PDFs, sem verificar duplicidades."});

const backupKey = createHash("sha256").update("jm-history-v1:")
  .update(process.env.HISTORY_KEY || process.env.SESSION_SECRET || process.env.APP_PASSWORD || randomBytes(32)).digest();

function seal(data) {
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",backupKey,iv);
  const bytes=cipher.update(gzipSync(JSON.stringify(data)));
  return Buffer.concat([iv,bytes,cipher.final(),cipher.getAuthTag()]).toString("base64");
}

function openReceipt(token) {
  const bytes=Buffer.from(token,"base64");
  const cipher=createDecipheriv("aes-256-gcm",backupKey,bytes.subarray(0,12));
  cipher.setAuthTag(bytes.subarray(-16));
  const compressed=Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]);
  return JSON.parse(gunzipSync(compressed,{maxOutputLength:32*1024*1024}));
}

async function connect() {
  let query;
  if (process.env.DATABASE_URL) {
    const sql = postgres(process.env.DATABASE_URL, {max:4, connect_timeout:5, idle_timeout:30,
      prepare:false,ssl:{rejectUnauthorized:true}});
    query = (text, args=[]) => sql.unsafe(text, args);
  } else if (process.env.NODE_ENV !== "production" && process.env.LOCAL_HISTORY_DIR) {
    const {PGlite} = await import("@electric-sql/pglite");
    const db = new PGlite(process.env.LOCAL_HISTORY_DIR);
    query = async (text, args=[]) => (await db.query(text,args)).rows;
  } else throw unavailable();
  await query(`CREATE TABLE IF NOT EXISTS print_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    batch uuid NOT NULL, created timestamptz NOT NULL, op text NOT NULL,
    store text NOT NULL, market text NOT NULL, orders jsonb NOT NULL,
    keys text[] NOT NULL, units integer, products integer, groups integer NOT NULL
  )`);
  await query("CREATE INDEX IF NOT EXISTS print_history_keys ON print_history USING gin(keys)");
  await query("CREATE INDEX IF NOT EXISTS print_history_time ON print_history(created DESC,id DESC)");
  await query("CREATE UNIQUE INDEX IF NOT EXISTS print_history_batch ON print_history(batch,store,market)");
  return query;
}

let connection;
async function run(text, args) {
  try {
    connection ??= connect().catch(error => {connection=null; throw error;});
    return await (await connection)(text,args);
  } catch (error) {
    console.error("Histórico:",error.code || error.name);
    throw unavailable();
  }
}

export function historyRows({labels, stores}) {
  const byStore = new Map();
  const batch = randomUUID();
  for (const [i,label] of labels.entries()) {
    const meta = stores.find(s => s.id === label.storeId);
    const store = meta?.name || "Não identificada";
    const market = meta?.marketplace || "Não identificado";
    const id = JSON.stringify([store,market]);
    if (!byStore.has(id)) byStore.set(id,{batch,store,market,orders:[],keys:[]});
    const row = byStore.get(id);
    const {orderId="",tracking="",items,group} = label.history || {};
    const lines = items || label.productFooter?.lines?.map(l=>({name:l.text,qty:l.quantity || 1}));
    const units = lines?.reduce((n,item)=>n+Number(item.qty),0);
    row.orders.push({page:i+1, orderId, tracking, group, units, products:lines?.length});
    // A fingerprint detects repeats even when a graphic label has no readable ID.
    row.keys.push("z:"+createHash("sha256").update(label.zpl).digest("hex"));
    if (orderId) row.keys.push("o:"+market.toLowerCase()+":"+orderId.toUpperCase());
    if (tracking) row.keys.push("t:"+tracking.toUpperCase());
  }
  return [...byStore.values()].map(row=>{
    const sum = field => row.orders.every(o=>Number.isSafeInteger(o[field])) ?
      row.orders.reduce((s,o)=>s+o[field],0) : null;
    return {...row,units:sum("units"),products:sum("products"),
      groups:new Set(row.orders.map(o=>o.group).filter(Boolean)).size};
  });
}

export async function previousPrints(payload) {
  const records = payload.records ?? historyRows(payload);
  const keys = records.flatMap(r=>r.keys);
  const rows = await bounded(run(`SELECT DISTINCT ON (k) k,op,
    to_char(created AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') AS stamp, created::text AS moment
    FROM print_history CROSS JOIN LATERAL unnest(keys) AS u(k)
    WHERE keys && ARRAY(SELECT jsonb_array_elements_text($1::text::jsonb))
      AND k = ANY(ARRAY(SELECT jsonb_array_elements_text($1::text::jsonb)))
    ORDER BY k,created DESC,id DESC`,[JSON.stringify(keys)]));
  const latest = new Map(rows.map(row=>[row.k,row]));
  const repeats = [];
  for (const record of records) {
    let offset = 0;
    for (const {page,orderId,tracking} of record.orders) {
      // historyRows records the fingerprint, then optional order and tracking keys.
      const end = offset + 1 + Number(!!orderId) + Number(!!tracking);
      const last = record.keys.slice(offset,end).map(key=>latest.get(key)).filter(Boolean)
        .sort((a,b)=>b.moment.localeCompare(a.moment))[0];
      if (last) repeats.push({page,orderId,tracking,op:last.op,stamp:last.stamp});
      offset = end;
    }
  }
  return repeats.sort((a,b)=>a.page-b.page);
}

export async function checkHistory(payload) {
  payload.records = historyRows(payload);
  if (payload.confirmed) return;
  const repeats = await previousPrints(payload).catch(()=>{
    payload.unchecked=true;
    return [];
  });
  if (repeats.length) {
    const details = repeats.slice(0,5).map(r=>(r.orderId || r.tracking || "Página "+r.page) +
      ": OP " + r.op + " em " + r.stamp);
    if (repeats.length>5) details.push("Mais " + (repeats.length-5) + " no lote.");
    const message = [repeats.length + " de " + payload.labels.length + " etiquetas já geradas.",
      ...details,"Deseja gerar novamente?"].join("\n");
    throw Object.assign(new Error(message),{publicMessage:message,statusCode:409,repeats});
  }
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(unavailable()),4000);
    })]);
  } finally {clearTimeout(timer);}
}

export async function saveHistory(payload, now) {
  const entry={created:now.toISOString(),op:payload.operator,records:payload.records};
  try {await bounded(insert(entry));}
  catch {payload.pending=seal(entry);}
}

// A timed-out write can finish after the client has queued a retry.
async function insert(entry) {
  await run(`INSERT INTO print_history(batch,created,op,store,market,orders,keys,units,products,groups)
    SELECT batch,$1::text::timestamptz,$2,store,market,orders,keys,units,products,groups
    FROM jsonb_to_recordset($3::text::jsonb) AS r(batch uuid,store text,market text,orders jsonb,
      keys text[],units integer,products integer,groups integer)
    ON CONFLICT (batch,store,market) DO NOTHING`,
    [entry.created,entry.op,JSON.stringify(entry.records)]);
}

const columns = `id::text AS id,batch,op,store,market,units,groups,products,
  jsonb_array_length(orders) AS count,
  to_char(created AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') AS stamp`;

async function excel(rows) {
  const header = ["Data e hora (Brasília)","OP","Loja","Marketplace","Pedidos no lote da loja","Página","ID do pedido","Rastreio","Grupo","Produtos","Unidades","Lote"];
  const data = [header.map(value=>({value,fontWeight:"bold"}))];
  for (const r of rows) for (const o of r.orders) {
    data.push([r.stamp,r.op,r.store,r.market,r.count,o.page,o.orderId,o.tracking,o.group,o.products,o.units,r.batch]
      .map(value=>value == null ? null : {value,type:typeof value==="number"?Number:String}));
  }
  return writeExcelFile(data,{columns:[24,20,36,22,23,10,24,24,10,13,13,40].map(width=>({width}))}).toBuffer();
}

export function registerHistory(app,sendError) {
  app.post("/api/history/sync",async(req,res)=>{
    let entry;
    try {entry=openReceipt(req.body.token);}
    catch {return res.status(400).json({error:"Cópia inválida ou chave alterada."});}
    try {await insert(entry);res.sendStatus(204);}
    catch(error){sendError(res,error);}
  });
  app.get("/api/history/backup",async(req,res)=>{
    res.set("Cache-Control","no-store");
    const cursor=req.query.after || "0";
    if (!/^\d{1,18}$/.test(cursor)) return res.sendStatus(400);
    try {
      const rows=await run("SELECT *,id::text AS cursor FROM print_history WHERE id>$1 ORDER BY id LIMIT 25",[cursor]);
      res.json(rows.map(({cursor,created,op,...row})=>({cursor,token:seal({created,op,records:[row]})})));
    } catch(error){sendError(res,error);}
  });
  app.get("/api/history",async(req,res)=>{
    res.set("Cache-Control","no-store");
    try {
      const {op="",store="",market="",from="",to="",q="",page="1",detail="",format=""}=req.query;
      if (![op,store,market,from,to,q,page,detail,format].every(v=>typeof v==="string" && v.length<=120)
        || !/^\d{1,7}$/.test(page) || (detail && !/^\d{1,18}$/.test(detail))
        || [from,to].some(d=>d && !/^\d{4}-\d\d-\d\d$/.test(d)) || (from && to && from>to))
        return res.status(400).json({error:"Confira o período e os filtros."});
      if (detail) {
        const [row]=await run("SELECT "+columns+",orders FROM print_history WHERE id=$1",[detail]);
        return row ? res.json(row) : res.status(404).json({error:"Registro não encontrado."});
      }
      const args=[op,store,market,from||null,to||null,q.trim()];
      const where = ` FROM print_history WHERE ($1='' OR op=$1) AND ($2='' OR store=$2)
        AND ($3='' OR market=$3)
        AND ($4::date IS NULL OR created >= ($4::date::timestamp AT TIME ZONE 'America/Sao_Paulo'))
        AND ($5::date IS NULL OR created < (($5::date+1)::timestamp AT TIME ZONE 'America/Sao_Paulo'))
        AND ($6='' OR EXISTS (SELECT 1 FROM jsonb_array_elements(orders) o
          WHERE strpos(upper(o->>'orderId'),upper($6))>0 OR strpos(upper(o->>'tracking'),upper($6))>0))`;
      const order = " ORDER BY created DESC, print_history.id DESC";
      if (format==="xlsx") {
        const [size]=await run("SELECT sum(jsonb_array_length(orders)) AS total"+where,args);
        if (+size.total>20000) return res.status(400).json({error:"Filtre até 20.000 pedidos por exportação."});
        const rows=await run("SELECT "+columns+",orders"+where+order,args);
        return res.attachment("historico-impressoes.xlsx").send(await excel(rows));
      }
      const rows=await run("SELECT "+columns+where+order+" LIMIT 20 OFFSET $7",[...args,Math.max(0,+page-1)*20]);
      const stats=await run(`SELECT op,count(*)::int AS records,count(distinct batch)::int AS batches,
        sum(jsonb_array_length(orders))::int AS count, sum(units)::int AS units,
        bool_or(units IS NULL) AS partial`+where+" GROUP BY op ORDER BY count DESC,op",args);
      const [options]=await run(`SELECT array_agg(distinct op ORDER BY op) AS op,
        array_agg(distinct store ORDER BY store) AS store,array_agg(distinct market ORDER BY market) AS market FROM print_history`);
      const [usage]=await run("SELECT pg_database_size(current_database())::text AS bytes");
      res.json({rows,stats,options,bytes:Number(usage.bytes),limit:Number(process.env.HISTORY_LIMIT_MB||1000)*1000000});
    } catch(error){sendError(res,error);}
  });
}
