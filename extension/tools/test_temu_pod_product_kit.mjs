import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { createKit, estimatedPodProgress, kitComplete, kitOptions, kitPrompt, kitTasks, makeKitPlan, prepareKitChart, runKitTasks } from "../flows/temu/pod/product-kit.js";
import { readPodDirectory, saveProductKit } from "../flows/temu/pod/directory.js";
import { loadProductDirectory } from "../../native/product-directory.mjs";
import { normalizeTemuListingInput } from "../flows/temu/product-listing/input.js";
import { normalizeSizeChart } from "../lib/size-chart.mjs";
import { validateProductDirectory } from "../flows/shopee/product-listing/sidepanel/product-directory.js";

const image = new Blob([Uint8Array.of(255,216,255,0,1,2,3,4,5,6,7,8)], { type: "image/jpeg" });
const vision = { multimodal: { baseUrl: "https://example.test/v1", model: "vision", apiKey: "test" } };
const item = { name: "卫衣", photo: image };
const resize = async photo => photo;
const sourceChart = { name: "上衣", unit: "cm", columns: ["尺寸（国际）", "胸围", "上衣长度"], rows: [["S", 104, 66], ["M", 110, 68]] };

const garment = {
  garment: "半拉链绒衣", coverage: "repeating", motifs: "松树、麋鹿和雪花",
  layout: "衣身和袖侧重复横排", evidence: "衣片边缘和袖子可见同一组横排",
  palette: "白色底，绿色松树，棕色麋鹿，红色雪花", baseColor: "白色",
};
const recolor = (color, label = color) => ({ label, color, mode: "color_only", palette: color + "底，保留原图松树、麋鹿、雪花" });
const defaultVariants = [
  { label: "白色", mode: "original" },
  recolor("深绿色"),
  recolor("酒红色"),
];
const planKit = (options = {}, variants = defaultVariants, analysis = garment) =>
  makeKitPlan(item, vision, kitOptions(options), {
    resize,
    invoke: async () => ({ content: JSON.stringify({ ...analysis, variants }) }),
  });

test("SKC choices use the source motifs, permit color-only versions, and honor explicit choices", async () => {
  const defaults = await planKit();
  assert.equal(defaults.variants.length, 3);
  assert.equal(new Set(defaults.variants.map(row => row.color)).size, 3);
  assert.deepEqual(defaults.variants.map(row => row.mode), ["original", "color_only", "color_only"]);
  for (const variant of defaults.variants.slice(1)) {
    const prompt = kitPrompt("back", "front", defaults.analysis, variant, { useCover: true });
    assert.match(prompt, /松树、麋鹿和雪花/u);
    assert.match(prompt, /相反视角的相同裁片延续同类纹样/u);
    assert.match(prompt, /仅换色，保留现有印花/u);
    assert.doesNotMatch(prompt, /城市|建筑|街景|海报|山脉/u);
  }
  const options = { source: "back", count: 4, colorList: "黑色、粉色", designList: "伦敦、纽约" };
  const drafts = ["黑色", "粉色"].flatMap(color => ["伦敦", "纽约"].map(print => ({
    ...recolor(color, color + " " + print), mode: "color_and_print", print,
  })));
  const pairs = await planKit(options, drafts);
  assert.deepEqual(new Set(pairs.variants.map(row => row.label)), new Set(["黑色 伦敦", "黑色 纽约", "粉色 伦敦", "粉色 纽约"]));
  for (const variant of pairs.variants) {
    const prompt = kitPrompt("back", "back", pairs.analysis, variant);
    assert.ok(prompt.includes(variant.print));
    assert.match(prompt, /清除无关旧图案/u);
  }
  const onlyPrint = await planKit({ count: 1, recolor: false }, [{ label: "缩小雪花", mode: "print_only", print: "缩小已有雪花" }]);
  const onlyPrintPrompt = kitPrompt("back", "back", onlyPrint.analysis, onlyPrint.variants[0]);
  assert.match(onlyPrintPrompt, /服装底色与配饰颜色保持不变/u);
  assert.match(onlyPrintPrompt, /只用原图同类元素/u);
  await assert.rejects(planKit({ count: 1, redesign: false }, drafts.slice(0, 1)), /印花开关已关闭/u);
  const solid = await planKit({ recolor: false }, [], { ...garment, coverage: "solid" });
  assert.equal(solid.variants[0].mode, "original");
  assert.equal((await planKit({ recolor: false, redesign: false })).variants.length, 1);
  assert.match(kitPrompt("front", "back", { ...defaults.analysis, coverage: "localized" }), /不要复制、镜像/u);
  assert.throws(() => kitOptions({ count: 4, colorList: "黑色", designList: "伦敦" }), /只有 1 种/u);
});

test("reuses the source, generates independent photos concurrently, and retries only missing assets", async () => {
  const plan = await planKit({ source: "back" });
  const kit = createKit(item, plan);
  let active = 0;
  let max = 0;
  let rejectSeam = true;
  const deps = { resize, edit: async (_, photo, prompt, { stylePhoto } = {}) => {
    assert.ok(photo instanceof Blob);
    max = Math.max(max, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (rejectSeam && photo === image && !stylePhoto && /商品的车缝细节/u.test(prompt)) throw new Error("temporary");
    return image.slice();
  }, prepareChart: async () => ({ chart: normalizeSizeChart(sourceChart), source: "structured" }) };
  const jobs = kitTasks(item, kit, {}, {}, deps);
  assert.equal(jobs.length, 12);
  await runKitTasks(jobs);
  assert.ok(max >= 4 && max <= 6);
  assert.equal(kit.photos.back, image);
  assert.equal(kit.errors.seam, "temporary");
  assert.equal(kitComplete(kit), false);
  rejectSeam = false;
  const retry = kitTasks(item, kit, {}, {}, deps);
  assert.deepEqual(retry.map(task => task.id), ["seam"]);
  await runKitTasks(retry);
  assert.deepEqual(kit.errors, {});
  assert.equal(kitComplete(kit), true);
  assert.equal(kit.variants.filter(row => row.photos.back).length, 2);

  const detail = createKit(item, await planKit({ source: "seam", recolor: false, redesign: false }));
  await runKitTasks(kitTasks(item, detail, {}, {}, deps));
  assert.equal(detail.variants[0].mode, "original");
  assert.ok(detail.photos.front instanceof Blob);
  assert.equal(kitTasks(item, detail, {}, {}, deps).length, 0);
});

test("progress cannot show 100% while requests are outstanding", () => {
  assert.equal(estimatedPodProgress(0, [0], 1, 25000), 47);
  assert.equal(estimatedPodProgress(0, [0], 1, 150000), 94);
  assert.equal(estimatedPodProgress(100, [0], 101, 150000), 99);
  assert.equal(estimatedPodProgress(6, [], 6, 150000), 100);
});

test("supplier chart wins, explicit chart photo is parsed, missing chart becomes labelled estimates", async () => {
  const plan = await planKit({ sizeList: "S,M" });
  assert.equal((await prepareKitChart({ ...item, product: { sizeChart: sourceChart } }, {}, plan)).source, "structured");
  const parsed = await prepareKitChart({ ...item, product: { sizeChart: sourceChart }, size: image, sizeOverride: true }, vision, plan, {
    resize, parse: async ({ imageDataUrl }) => {
      assert.match(imageDataUrl, /^data:image\/jpeg;base64,/u);
      return normalizeSizeChart(sourceChart);
    },
  });
  assert.equal(parsed.source, "image");
  const estimated = await prepareKitChart(item, vision, plan, {
    resize, invoke: async () => ({ finishReason: "stop", content: JSON.stringify(sourceChart) }),
  });
  assert.equal(estimated.source, "estimated");
  assert.deepEqual(estimated.chart.estimatedColumns, ["胸围", "上衣长度"]);
  await assert.rejects(prepareKitChart(item, vision, await planKit({ sizeList: "L,XL" }), {
    resize, invoke: async () => ({ content: JSON.stringify(sourceChart) }),
  }), /行与指定尺码不符/u);
});

function folder(path) {
  return { name: basename(path),
    async *entries() {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        yield [entry.name, entry.isDirectory() ? { ...folder(join(path, entry.name)), kind: "directory" } : file(path, entry.name)];
      }
    },
    getDirectoryHandle: async name => { const sub = join(path, name); await mkdir(sub, { recursive: true }); return folder(sub); },
    getFileHandle: async name => file(path, name),
  };
}
function file(path, name) {
  return { kind: "file", getFile: async () => new Blob([await readFile(join(path, name))]),
    createWritable: async () => ({
      write: async value => writeFile(join(path, name), value), close: async () => {}, abort: async () => {},
    }),
  };
}

test("exported kit imports through Temu and Shopee with the correct gallery for each SKC", async () => {
  const root = await mkdtemp(join(tmpdir(), "pagelens-product-kit-"));
  try {
    const source = { ...item, product: { description: "卫衣", price: 99, quantity: 3 } };
    const kit = createKit(source, await planKit({ source: "back" }));
    await runKitTasks(kitTasks(source, kit, {}, {}, { resize, edit: async () => image,
      prepareChart: async () => ({ chart: normalizeSizeChart(sourceChart), source: "estimated" }),
    }));
    await assert.rejects(saveProductKit(folder(root), source, kit), /核对套图/u);
    kit.reviewed = true;
    await assert.rejects(saveProductKit(folder(root), source, kit), /核对 AI 估算/u);
    kit.sizesReviewed = true;
    const name = await saveProductKit(folder(root), source, kit);
    const loaded = loadProductDirectory(root);
    const shopee = validateProductDirectory({ ok: true, ...loaded }).products[0].input;
    assert.equal(shopee.galleryImages.length, 3);
    assert.equal(new Set(shopee.variant.options.map(option => option.imagePath)).size, 3);
    assert.equal(shopee.variant.options[0].price, 99);
    assert.equal(shopee.sizeChart.rows.length, 2);
    const temu = normalizeTemuListingInput(shopee, { root: loaded.root, folder: name });
    assert.equal(temu.variantGroups[0].options.length, 3);
    assert.ok(temu.variantGroups[0].options.every(option => option.galleryImages.length === 3));
    assert.equal(new Set(temu.variantGroups[0].options.flatMap(option => option.galleryImages)).size, 9);
    assert.equal(temu.skus.length, 6);
    assert.deepEqual(temu.sizes, ["S", "M"]);
    assert.equal((await readPodDirectory(folder(join(root, name)))).length, 1);
    const json = JSON.parse(await readFile(join(root, name, "product.json"), "utf8"));
    assert.equal(json.pod.sizeSource, "estimated");
  } finally { await rm(root, { recursive: true, force: true }); }
});
