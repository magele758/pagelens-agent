/**
 * PTC tool boundary. Pure. Never executes a tool.
 * Trust can allow solve_risk_control when it is not privileged. PTC still bans that name.
 */
import { decideToolCall, formatTrustDenial } from "./trust/decide.js";

export const PTC_DENIED_TOOLS = Object.freeze(new Set([
  "run_shell",
  "hub_delegate",
  "solve_risk_control",
]));

export const PTC_SELLER_READ_FUNCTIONS = Object.freeze(new Set([
  "sellerRead",
  "readDraftList",
  "readDraftSkuNumbers",
  "readDraftSkuCeiling",
  "draftSkuEditorMode",
  "formState",
  "snapshotCode",
]));

export const PTC_PAGE_WRITE_TOOLS = Object.freeze(new Set([
  "click",
  "fill",
  "trusted_type",
  "trusted_click",
  "navigate_tab",
  "press_keys",
  "upload_file",
  "act_element",
  "select_option",
  "set_input_value",
  "press_key",
  "hover",
]));

/** Read-only names plus registered page-function dispatch. No free-form run_js. */
export const PTC_TOOL_WHITELIST = Object.freeze([
  "extract_page",
  "get_page_info",
  "screenshot",
  "get_selection",
  "get_links",
  "find_in_page",
  "query_dom",
  "list_controls",
  "snapshot_controls",
  "wait_for",
  "list_tabs",
  "seller_page_fn",
]);

function forcedDenial(tool, reason) {
  return { decision: "deny", code: "NEEDS_WIDER_AUTHORIZATION", reason: reason || `PTC 禁止 ${tool}` };
}

function rejected(decision) {
  return { ok: false, allowed: false, denial: formatTrustDenial(decision), decision };
}

function hasScript(args) {
  return typeof args.code === "string" && args.code.length > 0;
}

function legalSellerRead(tool, args) {
  return tool === "seller_page_fn"
    && typeof args.fn === "string"
    && PTC_SELLER_READ_FUNCTIONS.has(args.fn)
    && args.code == null;
}

export function gatePtcToolCall({ tool, args = {}, targetUrl = "", userUrl = "" } = {}) {
  if (args == null || typeof args !== "object") args = {};
  if (PTC_DENIED_TOOLS.has(tool)) {
    const decision = decideToolCall({
      toolName: tool,
      args,
      attended: false,
      targetUrl,
      userUrl,
      hitlMode: "balanced",
    });
    if (decision.decision !== "allow") return rejected(decision);
    return rejected(forcedDenial(tool, `PTC 禁止 ${tool}`));
  }
  if (legalSellerRead(tool, args)) {
    const decision = decideToolCall({
      toolName: "snapshot_controls",
      args: {},
      attended: false,
      targetUrl,
      userUrl,
    });
    if (decision.decision !== "allow") return rejected(decision);
    return { ok: true, allowed: true, fn: args.fn };
  }
  if (tool === "run_js" || hasScript(args) || tool === "seller_page_fn") {
    return rejected(forcedDenial(tool, `PTC 禁止 ${tool}`));
  }
  if (PTC_PAGE_WRITE_TOOLS.has(tool)) {
    const decision = decideToolCall({
      toolName: tool,
      args,
      attended: false,
      targetUrl,
      userUrl,
      hitlMode: "balanced",
    });
    if (decision.decision !== "allow") return rejected(decision);
    return { ok: true, allowed: true };
  }
  if (!PTC_TOOL_WHITELIST.includes(tool)) return rejected(forcedDenial(tool, `PTC 禁止 ${tool}`));
  return { ok: true, allowed: true };
}

export async function executePtcToolCall({ tool, args, targetUrl, userUrl, native } = {}) {
  const gate = gatePtcToolCall({ tool, args, targetUrl, userUrl });
  if (!gate.allowed) return { ...gate, nativeCommands: 0 };
  if (typeof native !== "function") return { ...gate, nativeCommands: 0 };
  const result = await native(tool, args);
  return { ...gate, nativeCommands: 1, result };
}
