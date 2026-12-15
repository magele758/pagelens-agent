// Contract stub for TikTok Shop seller operations runtime (implemented in Wave 2 shard: runtime)
import { tiktokSellerDataPage } from "./routes.js";

export function canReadTiktokSellerData(url, kind) {
  const page = tiktokSellerDataPage(url);
  return Boolean(page && (!kind || page.kind === kind));
}

export async function readTiktokSellerData({ tab, kind, allPages = false, opened = false, signal, onProgress } = {}) {
  throw new Error("readTiktokSellerData stub not implemented");
}

export function tiktokSellerCsv(report) {
  throw new Error("tiktokSellerCsv stub not implemented");
}
