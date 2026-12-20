import test from "node:test";
import assert from "node:assert/strict";
import { packingOrder } from "../src/packing.js";

const item = (sku, qty = 1, variation = "", name = "Produto") => ({ sku, qty, variation, name });
test("same SKU from distinct stores keeps separate counts and global page numbers", () => {
  const entries = ["A","B","A"].map(storeId => ({label:{storeId},items:[item("C",2)]}));
  assert.deepEqual(packingOrder(entries).map(e => [e.label.storeId,e.page,e.group,e.count,e.units]),
    [["A",1,1,2,4],["A",2,1,2,4],["B",3,2,1,2]]);
});
const order = (...rows) => packingOrder(rows.map((items, label) => ({ label, items }))).map(e => e.label);

test("numbering resets per composition and counts all units", () => {
  const a = item("A", 2), b = item("B");
  const entries = [[a,b], [a], [b,a]].map((items,label) => ({label,items}));
  assert.deepEqual(packingOrder(entries).map(e =>
    [e.page,e.total,e.group,e.position,e.count,e.units]), [
    [1,3,1,1,2,6], [2,3,1,2,2,6], [3,3,2,1,1,2]
  ]);
});

test("ranking counts orders, keeping quantity blocks together", () => {
  assert.deepEqual(order([item("A", 2)], [item("B", 9)], [item("A")],
    [item("C")], [item("B", 9)], [item("A")]), [2, 5, 0, 1, 4, 3]);
});

test("repeated combinations rank normally regardless of line order; unique ones go last", () => {
  const a = item("A"), b = item("B");
  assert.deepEqual(order([a, item("B", 2)], [a], [a,b], [b,a], [b]),
    [2, 3, 1, 4, 0]);
});

test("missing SKU uses name and variation; a different variation is separate", () => {
  const a = item("Sem SKU", 1, "C", "Gel");
  assert.deepEqual(order([{...a, name:"Creme"}], [a], [{...a, variation:"D"}], [a]),
    [1, 3, 0, 2]);
});
