const catalogUrl = new URL("./demo/catalog.json", import.meta.url);
let catalog;

async function loadCatalog(signal) {
  signal?.throwIfAborted();
  if (!catalog) {
    const response = await fetch(catalogUrl, { signal });
    if (!response.ok) throw new Error("无法读取内置商品库。");
    const entries = await response.json();
    if (!Array.isArray(entries) || !entries.length) throw new Error("内置商品库为空。");
    catalog = entries;
  }
  return catalog;
}

export async function demoMarket(_keyword, _page, signal) {
  const entries = await loadCatalog(signal);
  return { candidates: entries, hasMore: false, cached: true };
}

export async function readDemoProduct(entry, signal) {
  if (!/^images\/\d{2}\.jpg$/u.test(entry.sourceImage)) throw new Error("商品图片路径无效。");
  const response = await fetch(new URL(entry.sourceImage, catalogUrl), { signal });
  if (!response.ok) throw new Error("无法载入商品原图 " + entry.title);
  const photo = await response.blob();
  if (!photo.size) throw new Error("商品原图为空 " + entry.title);
  const product = structuredClone(entry.product);
  product.title = entry.title;
  product.description = product.description?.replace(/\s*展示样品。?$/u, "").trim() || entry.title;
  for (const chart of [product.sizeChart, product.temu?.sizeChart]) {
    if (chart?.name) chart.name = chart.name.replace(/演示规格/gu, "尺码表");
  }
  return { name: product.title, photo, product };
}

export async function loadDemoProducts(signal) {
  const entries = await loadCatalog(signal);
  return Promise.all(entries.map(entry => readDemoProduct(entry, signal)));
}
