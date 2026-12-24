import test from "node:test";
import assert from "node:assert/strict";
import AdmZip from "adm-zip";
import {attachPacking} from "../src/packing.js";

function sheet(code,id) {
  const zip = new AdmZip();
  const rows = [["tracking_number","order_sn","product_info"],[code,id,
    "[1] Product Name: Gel; Variation Name: Azul; Price: 1; Quantity: 2; SKU Reference No.: A"]];
  zip.addFile("xl/worksheets/sheet1.xml",Buffer.from("<sheet>"+rows.map((row,i)=>
    '<row r="'+(i+1)+'">'+row.map((v,j)=>'<c r="'+"ABC"[j]+(i+1)+'"><v>'+v+'</v></c>').join("")+"</row>").join("")+"</sheet>"));
  return zip.toBuffer();
}
const codes = ["BR123456789012A","AE343955887BR"];
const labels = ()=>codes.map(zpl=>({zpl}));
// Exercise workbook matching independently of raster barcode recognition.
const decode = code => ({code});
const read = image => [image.code];
test("out-of-order sheets match by tracking",async()=>{
  const rows=labels();
  const pack=await attachPacking(rows,[sheet(codes[1],"B"),sheet(codes[0],"A")],decode,()=>"shop",null,read);
  assert.equal(pack.audit.matched,2);
  assert.deepEqual(rows.map(l=>[l.sheetIndex,l.history.orderId]),[[1,"A"],[0,"B"]]);
});
test("duplicate order across workbooks blocks printing",async()=>{
  await assert.rejects(attachPacking(labels(),codes.map(c=>sheet(c,"A")),decode,()=>"shop",null,read),
    e=>e.audit.issues.some(i=>i.reason==="Pedido repetido"));
});
test("partial matches never release the batch",async()=>{
  await assert.rejects(attachPacking(labels(),[sheet(codes[0],"A")],decode,()=>"shop",null,read),
    e=>e.audit.matched===1 && e.audit.missingRows===1);
});
