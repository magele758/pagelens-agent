import { nativeSend } from "../../../lib/native-host.js";
import { saveProductKit } from "../pod/directory.js";

export async function hostedFs(action, request) {
  const result = await nativeSend({ op: "fs", action, ...request }, { interactive: false });
  if (!result?.ok) throw new Error(result?.error || "无法写入或读取本地商品目录。");
  return result;
}

function encode(bytes) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 16384) text += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(text);
}

export async function openHostedDirectory(root, id, signal, call = hostedFs) {
  const path = root + "/Temu-Shopee-" + id;
  await call("ensureDir", { path });
  const segment = name => {
    if (!name || /[/\\\0\r\n]/u.test(name) || name === "." || name === "..") throw new Error("无效的商品文件名。");
    return name;
  };
  const directory = (name, rel = "") => ({
    name,
    async getDirectoryHandle(child) {
      signal.throwIfAborted();
      const next = rel + segment(child) + "/";
      await call("ensureDir", { path: path + "/" + next });
      return directory(child, next);
    },
    async getFileHandle(file) {
      const destination = rel + segment(file);
      return {
        async createWritable() {
          return {
            async write(value) {
              const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
              if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error("商品文件为空。");
              for (let offset = 0; offset < bytes.length; offset += 450 * 1024) {
                signal.throwIfAborted();
                const chunk = bytes.subarray(offset, offset + 450 * 1024);
                const end = offset + chunk.length;
                const ack = await call("writeHostedFile", {
                  root: path, rel: destination, offset, data: encode(chunk), final: end === bytes.length,
                });
                if (ack.offset !== end) throw new Error("本机助手没有确认商品文件分块。");
              }
            },
            async close() {},
            async abort() {},
          };
        },
      };
    },
  });
  return { path, write: (item, kit) => saveProductKit(directory(id), item, kit, { hosted: true }) };
}
