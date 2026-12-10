import { nativeSend } from "../../lib/native-host.js";
import { platformAccountError } from "./platform-account-bridge.js";

export const RICH_IMAGE_CATALOG_MESSAGE = "pl.crossBorder.rich-image-catalog";
const actions = new Set(["recent", "read", "mkdir", "write", "abort", "remove-task"]);

export async function requestRichImageCatalog(payload, call = nativeSend) {
  if (!actions.has(payload?.action)) throw platformAccountError("platform-account-invalid");
  const { action, folder, parts, offset, data, transfer, final } = payload;
  return call({ op: "crossBorderRichImageCatalog", action, folder, parts, offset, data, transfer, final },
    { interactive: false });
}
