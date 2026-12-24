import { createHash } from "node:crypto";
import por from "@tesseract.js-data/por";
import { createWorker } from "tesseract.js";
import sharp from "sharp";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function crop({gray,width}, x, y, w, h) {
  const pixels = Buffer.alloc(w*h);
  for (let i=0; i<h; i++) {
    const start = (y+i)*width+x;
    gray.copy(pixels, i*w, start, start+w);
  }
  return pixels;
}

// Only use the name coordinates when the printed REMETENTE banner matches.
export function identifyStore(samples, image, source) {
  const fits = image.width >= 754 && image.height >= 894;
  const shopee = fits && hash(crop(image,607,45,147,50)) ===
    "20c0f8e23513000ff4e2429e14fd53fed791a6d97aa10aae3f4b5c7ef46aa9f1";
  const known = fits && hash(crop(image,32,832,145,23)) ===
    "1f905303a42294f3aeb97eab136fed54240dbfe10709c90e470fbbfa20b039db";
  // Shopee Express / SEDEX has a different logo and REMETENTE banner.
  const sedex = fits && !known && hash(crop(image,205,84,150,80)) ===
    "06f1ceadc8436c078acd031b895151166d083d13842766f1c776d1502599810f" &&
    hash(crop(image,20,666,140,26)) ===
    "945d98449d391e4297f57519867c614f0f970ac4816d40c4307528db043336db";
  const pixels = known ? crop(image,30,858,470,36) : sedex ? crop(image,12,696,470,36) : null;
  const marketplace = shopee || sedex ? "Shopee" : "";
  const id = hash(marketplace + ":" + (pixels ? hash(pixels) : "arquivo:" + source));
  if (!samples.has(id)) samples.set(id, {id, marketplace, pixels, source, orders:0});
  samples.get(id).orders++;
  return id;
}

export function validateStore(store) {
  for (const field of ["name", "marketplace"]) {
    const value = store[field];
    if (typeof value !== "string" || value.length > (field === "name" ? 60 : 30) || /[\r\n]/.test(value)) {
      const message = "Confira o nome da loja e o marketplace.";
      throw Object.assign(new Error(message), {statusCode:400, publicMessage:message});
    }
    store[field] = value.trim();
  }
  return store;
}

export async function readStores(samples, overrides) {
  const result = [];
  let worker;
  try {
    for (const {id, marketplace, pixels, source, orders} of samples.values()) {
      const fields = overrides?.[id];
      const store = {id, source, orders, marketplace:fields?.marketplace ?? marketplace, name:fields?.name ?? ""};
      if (pixels) {
        const png = await sharp(pixels,{raw:{width:470,height:36,channels:1}})
          .resize({width:1410,kernel:"nearest"}).png().toBuffer();
        store.image = "data:image/png;base64," + png.toString("base64");
        if (fields?.name == null) {
          if (!worker) {
            worker = await createWorker("por",1,{langPath:por.langPath,cacheMethod:"none"});
            await worker.setParameters({tessedit_pageseg_mode:"7"});
          }
          const {data} = await worker.recognize(png);
          if (data.confidence >= 70) store.name = data.text.trim();
        }
      }
      result.push(validateStore(store));
    }
  } finally {
    await worker?.terminate();
  }
  return result;
}
