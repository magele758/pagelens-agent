const textEncoder = new TextEncoder();

function hex(buffer) {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function computeBusinessHash(visibleText) {
  const text = typeof visibleText === "string" ? visibleText : String(visibleText ?? "");
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(text));
  return hex(digest);
}

function snapshotCode(code) {
  return typeof code === "string" ? code : "";
}

function urlOutOfBounds(input) {
  return typeof input.allowedUrl === "function"
    && typeof input.url === "string"
    && input.url !== ""
    && input.allowedUrl(input.url) === false;
}

function hashesStale(input) {
  const previous = input.previousHash;
  const current = input.businessHash;
  return typeof previous === "string" && previous !== ""
    && typeof current === "string" && current !== ""
    && previous === current;
}

export function assertSellerSnapshot(input) {
  const source = input && typeof input === "object" ? input : {};
  const code = snapshotCode(source.code);
  const anchorMissing = source.anchorPresent === false;
  let status = "ok";
  if (code !== "" || anchorMissing || urlOutOfBounds(source)) status = "undetermined";
  else if (hashesStale(source)) status = "stale-snapshot";
  return {
    status,
    ok: status === "ok",
    code,
    businessHash: source.businessHash,
    rowCount: source.rowCount,
    quintuple: source.quintuple ?? null,
    retry: false,
    submitCount: status === "ok" ? 1 : 0,
  };
}
