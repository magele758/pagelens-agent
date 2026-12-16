// 工作流与平台网站预授权单一事实源（Chrome MV3 host_permissions 合法模式注册表）。
//
// 规则：
// - 所有条目均为合法 Chrome MV3 Match Pattern（仅 https://，无端口号、无 TLD 通配、无标签内通配）。
// - 不包含 <all_urls> / http://*/* / https://*/* / file://*/*（保留在 optional_host_permissions）。
// - 不包含 http://127.0.0.1/* 与 http://localhost/*（由企业打包器按需注入，保留源码最小暴露面与 E2E/Relay 门禁）。

export const WORKFLOW_HOST_PERMISSION_GROUPS = Object.freeze({
  temu: Object.freeze([
    "https://agentseller.temu.com/*",
    "https://agentseller-eu.temu.com/*",
    "https://agentseller-us.temu.com/*",
    "https://seller.kuajingmaihuo.com/*",
    "https://ads.temu.com/*",
    "https://passport.temu.com/*",
    "https://www.temu.com/*",
    "https://temu.com/*",
    "https://m.temu.com/*",
    "https://*.kwcdn.com/*",
  ]),
  tiktokCore: Object.freeze([
    "https://seller.tiktokshopglobalselling.com/*",
    "https://shop.tiktok.com/*",
    "https://*.tiktokcdn.com/*",
    "https://*.tiktokcdn-us.com/*",
    "https://*.ibyteimg.com/*",
    "https://*.tiktokcdn.eu/*",
  ]),
  tiktokRegional: Object.freeze([
    "https://seller-us.tiktok.com/*",
    "https://seller-uk.tiktok.com/*",
    "https://seller-sg.tiktokshop.com/*",
    "https://seller-id.tiktokglobalshop.com/*",
    "https://seller-vn.tiktokshopglobalselling.com/*",
    "https://accounts.tiktok.com/*",
  ]),
  shopee: Object.freeze([
    "https://seller.shopee.cn/*",
    "https://account.seller.shopee.cn/*",
    "https://accounts.shopee.cn/*",
    "https://passport.shopee.cn/*",
  ]),
  shein: Object.freeze([
    "https://sellerhub.shein.com/*",
    "https://img.ltwebstatic.com/*",
  ]),
  zhfulfill: Object.freeze([
    "https://erp.zhfulfill.com/*",
    "https://cdn.zhfulfill.com/*",
    "https://zh-img-com.oss-accelerate.aliyuncs.com/*",
  ]),
  xiaohongshu: Object.freeze([
    "https://www.xiaohongshu.com/*",
    "https://xiaohongshu.com/*",
  ]),
  dailyOpsAndPartners: Object.freeze([
    "https://fangguo.com/*",
    "https://open.geekbi.com/*",
  ]),
  onlineDocs: Object.freeze([
    "https://docs.qq.com/*",
    "https://*.feishu.cn/*",
  ]),
  companyGateway: Object.freeze([
    "https://allinone.uban360.com/*",
  ]),
  amazonStorefronts: Object.freeze([
    "https://*.amazon.com/*",
    "https://*.amazon.ca/*",
    "https://*.amazon.co.uk/*",
    "https://*.amazon.de/*",
    "https://*.amazon.fr/*",
    "https://*.amazon.it/*",
    "https://*.amazon.es/*",
    "https://*.amazon.co.jp/*",
    "https://*.amazon.com.au/*",
    "https://*.amazon.com.mx/*",
    "https://*.amazon.nl/*",
    "https://*.amazon.in/*",
    "https://*.amazon.se/*",
    "https://*.amazon.com.br/*",
    "https://*.amazon.pl/*",
    "https://*.amazon.sg/*",
  ]),
  amazonCdn: Object.freeze([
    "https://*.media-amazon.com/*",
    "https://*.ssl-images-amazon.com/*",
    "https://*.images-amazon.com/*",
  ]),
});

export const CORE_WORKFLOW_HOST_PERMISSIONS = Object.freeze([
  ...WORKFLOW_HOST_PERMISSION_GROUPS.temu,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.tiktokCore,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.shopee,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.shein,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.zhfulfill,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.xiaohongshu,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.dailyOpsAndPartners,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.onlineDocs,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.companyGateway,
]);

export const TIKTOK_REGIONAL_HOST_PERMISSIONS = WORKFLOW_HOST_PERMISSION_GROUPS.tiktokRegional;

export const AMAZON_HOST_PERMISSIONS = Object.freeze([
  ...WORKFLOW_HOST_PERMISSION_GROUPS.amazonStorefronts,
  ...WORKFLOW_HOST_PERMISSION_GROUPS.amazonCdn,
]);

export const WORKFLOW_HOST_PERMISSIONS = Object.freeze([
  ...CORE_WORKFLOW_HOST_PERMISSIONS,
  ...TIKTOK_REGIONAL_HOST_PERMISSIONS,
  ...AMAZON_HOST_PERMISSIONS,
]);

/** 企业离线包（full / merchant）提升为安装期必需的 API 权限。 */
export const ENTERPRISE_ELEVATED_PERMISSIONS = Object.freeze([
  "cookies",
  "nativeMessaging",
  "tabs",
  "declarativeNetRequestWithHostAccess",
]);

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const IPV6_BRACKET_RE = /^\[[0-9a-f:]+\]$/iu;

// 校验单条特定站点 Chrome MV3 host_permissions 模式是否合法。
// 拒绝 <all_urls>、裸通配 http(s)://*/*、带端口号、TLD 通配（*.amazon.*）与标签内通配（seller-*.tiktok.com）。
export function isValidMv3HostPattern(pattern) {
  if (typeof pattern !== "string") return false;
  const match = /^(https?):\/\/([^/?#\s]+)\/\*$/u.exec(pattern);
  if (!match) return false;
  const rawHost = match[2];
  if (!rawHost || rawHost === "*" || rawHost.includes("@")) return false;
  if (IPV6_BRACKET_RE.test(rawHost)) return true;
  // Chrome MV3 host_permissions 禁止端口号（例如 :8443 / :21006）
  if (rawHost.includes(":")) return false;
  if (IPV4_RE.test(rawHost)) return true;
  let host = rawHost;
  const wildcard = host.startsWith("*.");
  if (wildcard) host = host.slice(2);
  if (!host || host.includes("*") || host.startsWith(".") || host.endsWith(".") || host.includes("..")) {
    return false;
  }
  const labels = host.split(".");
  if (wildcard && labels.length < 2) return false;
  if (!wildcard && labels.length === 1 && host.toLowerCase() !== "localhost") return false;
  return labels.every((label) => HOST_LABEL_RE.test(label));
}

// 将任意 URL 规范化为无端口号的 Chrome MV3 权限模式（对齐 build-enterprise-zip / flow-release）。
// - http(s)://<hostname>/*（IPv6 自动补 []，剥离显式端口）
// - file://*/*
export function hostPatternFromUrl(raw) {
  let parsed;
  try {
    parsed = raw instanceof URL ? raw : new URL(String(raw || ""));
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    const hostname = String(parsed.hostname || "").trim().toLowerCase();
    if (!hostname || hostname.includes("*")) return null;
    const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
    const pattern = `${parsed.protocol}//${host}/*`;
    return isValidMv3HostPattern(pattern) ? pattern : null;
  }
  if (parsed.protocol === "file:") return "file://*/*";
  return null;
}

/** 按顺序合并去重多组 host_permissions（可选严格模式校验 MV3 语法）。 */
export function mergeHostPermissions(lists, { validate = false } = {}) {
  const merged = [];
  const seen = new Set();
  for (const list of lists || []) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const item = String(raw || "").trim();
      if (!item || seen.has(item)) continue;
      if (validate && !isValidMv3HostPattern(item)) {
        throw new Error(`Invalid MV3 host permission pattern: ${item}`);
      }
      seen.add(item);
      merged.push(item);
    }
  }
  return merged;
}
