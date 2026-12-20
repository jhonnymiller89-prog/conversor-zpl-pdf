const bold = "Helvetica-Bold";
const regular = "Helvetica";

export function drawReport(doc, groups, {pdfWidth: width, pdfHeight: height}, store, operator, now = new Date()) {
  const stamp = now.toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo", day:"2-digit", month:"2-digit", hour:"2-digit", minute:"2-digit"
  });
  const orders = groups.reduce((sum, g) => sum + g.count, 0);
  const units = groups.reduce((sum, g) => sum + g.units, 0);
  const left = 11, right = width - left;
  const top = 99, bottom = height - 54;
  const description = {width: 184, lineGap: 0.3};
  const pages = [[]];
  let y = top;
  const font = (size, face = regular) => doc.font(face).fontSize(size);

  // Measure before drawing so each group's products stay together when possible.
  for (const group of groups) {
    const rows = group.items.map(item => {
      const name = item.name;
      const details = [item.variation, item.sku === "Sem SKU" ? item.sku : "SKU: " + item.sku]
        .filter(Boolean).join("  |  ");
      const nameHeight = font(8).heightOfString(name, description);
      const detailHeight = font(8, bold).heightOfString(details, description);
      return {name, details, nameHeight, quantity: Number(item.qty) * group.count,
        height: Math.max(51, Math.ceil(nameHeight + detailHeight) + 10)};
    });
    const blockHeight = rows.reduce((sum, row) => sum + row.height, 0);
    if (blockHeight <= bottom-top && y+blockHeight > bottom) y = bottom;
    for (const row of rows) {
      if (y + row.height > bottom) {
        pages.push([]);
        y = top;
      }
      pages.at(-1).push({...row, group, y});
      y += row.height;
    }
  }

  const text = (value, x, y, size, face = regular) =>
    font(size, face).fillColor("black").text(String(value), x, y, {lineBreak:false});
  const rule = (y, weight = 0.5) =>
    doc.moveTo(left,y).lineTo(right,y).lineWidth(weight).stroke("black");

  pages.forEach((rows, i) => {
    doc.addPage({size:[width,height], margin:0});
    text("JM MULTIMARCAS", left, 11, 9, bold);
    text(`RELATÓRIO   ${i+1}/${pages.length}`, right-78, 11, 8, bold);
    text("Separação e expedição", left, 24, 15, bold);
    const title = "Loja: " + store.name;
    const market = "Marketplace: " + store.marketplace;
    text(title, left, 43, Math.min(11,(right-left)/font(1,bold).widthOfString(title)), bold);
    text(market, left, 59, Math.min(8,119/font(1,bold).widthOfString(market)), bold);
    const op = "OP: " + operator;
    text(op, 136, 59, Math.min(9,83/font(1,bold).widthOfString(op)), bold);
    text(stamp, right-font(8).widthOfString(stamp), 59, 8);
    rule(72,1);
    text("GRUPO", left, 80, 7, bold);
    text("PRODUTO / VARIAÇÃO / SKU", 50, 80, 7, bold);
    text("SEPARAR", 238, 80, 7, bold);
    rule(top,1);
    for (const row of rows) {
      const {group:g, y} = row;
      doc.rect(left,y+6,9,9).lineWidth(0.9).stroke();
      text(String(g.group).padStart(2,"0"), 24, y+5, 10, bold);
      text(g.count + (g.count === 1 ? " pedido" : " pedidos"), left, y+21, 7);
      const range = g.count === 1 ? g.page : g.page + "-" + (g.page+g.count-1);
      text("Et. " + range, left, y+32, 7);
      font(8).text(row.name,50,y+5,description);
      font(8,bold).text(row.details,50,y+6+row.nameHeight,description);
      text(row.quantity + "x", 241, y+5, 11, bold);
      if (g.items.length > 1) {
        text("Grupo:",239,y+23,7);
        text(g.units+" un.",239,y+32,7,bold);
      }
      rule(y+row.height);
    }
    rule(bottom,1);
    text(`LOJA    ${groups.length} grupos     /     ${orders} pedidos     /     ${units} unidades`, left, bottom+6, 9, bold);
    text("Separado por",left,height-20,8);
    text("Conferido por",width/2+5,height-20,8);
    doc.moveTo(64,height-12).lineTo(width/2-6,height-12)
      .moveTo(width/2+58,height-12).lineTo(right,height-12).lineWidth(0.5).stroke();
  });
}
