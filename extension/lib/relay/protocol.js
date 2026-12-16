export const RELAY_PORT_MIN = 47821;
export const RELAY_PORT_MAX = 47830;
export const RELAY_PORTS = Object.freeze(Array.from(
  { length: RELAY_PORT_MAX - RELAY_PORT_MIN + 1 },
  (_, offset) => RELAY_PORT_MIN + offset,
));

export const RELAY_MESSAGE_TYPES = Object.freeze({
  AUTH_CHALLENGE: "auth.challenge",
  AUTH_RESPONSE: "auth.response",
  AUTH_ACK: "auth.ack",
  WELCOME: "welcome",
  PING: "ping",
  PONG: "pong",
  AUTH_REPORT: "auth.report",
  AUTH_MINT_RELAY_TOKEN: "auth.mint_relay_token",
  AUTH_RELAY_TOKEN_GRANTED: "auth.relay_token_granted",
  UPSTREAM_FETCH: "upstream.fetch",
  UPSTREAM_RESPONSE: "upstream.response",
  TASK_DISPATCH: "task.dispatch",
  TASK_CANCEL: "task.cancel",
  TASK_REPORT: "task.report",
  IDENTITY_REBIND: "identity.rebind",
  STATUS_UPDATE: "status.update",
  DEVICE_REVOKED: "device.revoked",
  RELAY_REVOKED: "relay.revoked",
  UNREGISTER_DEVICE: "device.unregister",
  REVOKE_LOCAL_CREDENTIALS: "relay.revoke_local",
});

export const BRIDGE_READ_TOOLS = Object.freeze([
  "list_tabs",
  "snapshot_controls",
  "extract_page",
  "get_links",
  "find_in_page",
  "screenshot",
  "query_dom",
  "read_rendered_html",
  "list_windows",
]);

export const BRIDGE_ACT_TOOLS = Object.freeze([
  "navigate_tab",
  "activate_tab",
  "open_tab",
  "act_element",
  "set_input_value",
  "select_option",
  "scroll_page",
  "wait_for",
]);

export const BRIDGE_FORBIDDEN_TOOLS = Object.freeze([
  "run_js",
  "clipboard_write",
  "copy_selection_trusted",
  "paste_rich_trusted",
  "cookies",
  "download_file",
  "list_downloads",
  "upload",
  "update_settings",
  "run_agent_task",
  "run_flow",
  "host:*",
]);

export const RELAY_CONTENT_TYPE = "application/x-pl-relay+json";

const utf8 = new TextEncoder();

/** Returns the lowercase hex HMAC-SHA256 for a nonempty key. Strings are UTF-8 encoded. */
export async function hmacSha256Hex(secret, message) {
  const { subtle } = globalThis.crypto;
  const keyBytes = typeof secret === "string" ? utf8.encode(secret) : secret;
  const messageBytes = typeof message === "string" ? utf8.encode(message) : message;
  const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await subtle.sign("HMAC", key, messageBytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function buildDeviceRevokedHmacPayload(serverNonce, clientNonce, relayId, deviceId) {
  return `device_revoked:${String(serverNonce || "")}:${String(clientNonce || "")}:${String(relayId || "")}:${String(deviceId || "")}`;
}

export function encodeRelayFrame(token, payload) {
  if (typeof token !== "string" || !token.startsWith("plr_") || token.length === 4 || /[^A-Za-z0-9_-]/u.test(token)) {
    throw new TypeError("Invalid relay token");
  }
  const json = JSON.stringify(payload);
  if (json === undefined) throw new TypeError("Relay payload must be JSON-serializable");
  return `${token}\n${json}`;
}
