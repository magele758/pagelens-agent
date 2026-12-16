import {
  paperIdFromUrl,
  looksLikePdfUrl,
  isPaperHost,
  isPdfMagic,
  resolvePdfUrls,
  shouldExtractPdf,
  fetchPdfBytes,
  pdfBytesToText,
  enrichPackWithPdf,
} from "../lib/pdf-text.js";
import { packToContext } from "../lib/prompts.js";
import { loadTabPack } from "../lib/page-pack.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function makePdf(text) {
  const pages = Array.isArray(text) ? text : [text];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const page of pages) {
    const escaped = String(page).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const lines = escaped.split("\n").join(") Tj T* (");
    const stream = `BT /F1 12 Tf 16 TL 72 720 Td (${lines}) Tj ET\n`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objs.length + 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`,
      `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    );
  }
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(body));
    body += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xrefStart = Buffer.byteLength(body);
  body += `xref\n0 ${objs.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body));
}

function okPdfResponse(bytes) {
  const buf = bytes;
  return {
    ok: true,
    headers: { get: (k) => (String(k).toLowerCase() === "content-length" ? String(buf.byteLength) : "application/pdf") },
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

function htmlResponse() {
  const buf = new TextEncoder().encode("<!doctype html><title>viewer</title>");
  return {
    ok: true,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => buf.buffer,
  };
}

assert(paperIdFromUrl("https://www.alphaxiv.org/abs/2512.24601") === "2512.24601", "alphaxiv abs id");
assert(paperIdFromUrl("https://www.alphaxiv.org/pdf/2512.24601") === "2512.24601", "alphaxiv pdf id");
assert(paperIdFromUrl("https://arxiv.org/pdf/2512.24601v3") === "2512.24601", "arxiv versioned id");
assert(paperIdFromUrl("https://arxiv.org/abs/hep-th/9901001") === "hep-th/9901001", "old arxiv id");

assert(looksLikePdfUrl("https://arxiv.org/pdf/2512.24601"), "arxiv /pdf/ is a file");
assert(looksLikePdfUrl("https://example.com/paper.pdf"), "dot pdf");
assert(!looksLikePdfUrl("https://www.alphaxiv.org/pdf/2512.24601"), "alphaxiv /pdf/ is HTML");
assert(!looksLikePdfUrl("https://www.alphaxiv.org/abs/2512.24601"), "alphaxiv abs not pdf url");

assert(isPaperHost("www.alphaxiv.org", "https://www.alphaxiv.org/abs/2512.24601"), "alphaxiv host");
assert(isPaperHost("arxiv.org", "https://arxiv.org/abs/2512.24601"), "arxiv host");
assert(!isPaperHost("a.example", "https://a.example/post"), "generic host");

const alphaAbs = {
  title: "Recursive Language Models",
  url: "https://www.alphaxiv.org/abs/2512.24601",
  hostname: "www.alphaxiv.org",
  text: "页面只提供划词高亮",
  kind: "generic",
  citationPdfUrl: "https://pdfs.assets.alphaxiv.org/2512.24601v3.pdf",
  citationArxivId: "2512.24601",
  pdfCandidates: ["https://www.alphaxiv.org/pdf/2512.24601"],
};
const urls = resolvePdfUrls(alphaAbs);
assert(urls[0] === "https://pdfs.assets.alphaxiv.org/2512.24601v3.pdf", "citation first: " + urls[0]);
assert(urls.includes("https://arxiv.org/pdf/2512.24601"), "arxiv fallback");
assert(!urls.includes("https://www.alphaxiv.org/pdf/2512.24601"), "skip alphaxiv html pdf route");

assert(shouldExtractPdf(alphaAbs), "alphaxiv should fetch pdf");
assert(shouldExtractPdf({ url: "https://arxiv.org/pdf/2512.24601", hostname: "arxiv.org", text: "" }), "direct arxiv pdf");
assert(
  !shouldExtractPdf({
    url: "https://a.example/post",
    hostname: "a.example",
    text: "这是一篇普通博文的正文，讲的是产品发布和定价。" + "段落".repeat(80),
    pdfCandidates: ["https://a.example/static/manual.pdf"],
  }),
  "generic article with a pdf link",
);
assert(
  !shouldExtractPdf({
    url: "https://arxiv.org/html/2512.24601",
    hostname: "arxiv.org",
    text: "x".repeat(4000),
  }),
  "arxiv html already has body",
);

const fixture = makePdf("Hello PageLens Recursive Language Models inference-time paradigm");
assert(isPdfMagic(fixture), "fixture magic");
assert(!isPdfMagic(new TextEncoder().encode("<!doctype html>")), "html not pdf");

const extracted = await pdfBytesToText(fixture, { disableWorker: true });
assert(/Hello PageLens/.test(extracted.text), "pdf text: " + extracted.text);
assert(extracted.pages === 1, "one page");
assert(/第 1 页/.test(extracted.text), "page marker");

const longPdf = makePdf(Array.from({ length: 43 }, (_, i) =>
  "Page data measured from a calibrated field instrument.\n".repeat(15) + `Result for page ${i + 1}.`));
const preview = await pdfBytesToText(longPdf, { disableWorker: true });
assert(preview.truncated && preview.text.length <= 24000, "ordinary PDF previews keep their budget");
const reportUrl = "https://example.org/report.pdf";
const { chrome: previousChrome, fetch: previousFetch } = globalThis;
try {
  globalThis.chrome = { tabs: { get: async id => ({ id, url: reportUrl }) } };
  globalThis.fetch = async url => {
    assert(url === reportUrl, "fetch the original PDF tab");
    return okPdfResponse(longPdf);
  };
  const whole = await loadTabPack(37, { summarySource: true });
  assert(whole.tabId === 37 && whole.kind === "pdf" && whole.pdfPages === 43, "full summary reads the source PDF");
  assert(!whole.pdfTruncated && whole.text.length > 24000 && whole.text.endsWith("Result for page 43."),
    "full summary retains the last page beyond the preview's character and page caps");
} finally {
  globalThis.chrome = previousChrome;
  globalThis.fetch = previousFetch;
}

const htmlBytes = new Uint8Array(new TextEncoder().encode("<html>nope</html>"));
let threw = false;
try {
  await fetchPdfBytes("https://www.alphaxiv.org/pdf/2512.24601", async () => ({
    ok: true,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => htmlBytes.buffer,
  }));
} catch (err) {
  threw = /not-pdf/.test(err.message);
}
assert(threw, "html fetch rejected");

const hits = [];
const enriched = await enrichPackWithPdf(alphaAbs, {
  disableWorker: true,
  fetchImpl: async (url) => {
    hits.push(url);
    if (url.includes("pdfs.assets.alphaxiv.org")) return okPdfResponse(fixture);
    return htmlResponse();
  },
});
assert(enriched.kind === "pdf", "kind pdf");
assert(/Hello PageLens/.test(enriched.text), "enriched text");
assert(hits[0] === alphaAbs.citationPdfUrl, "fetch citation first");
assert(enriched.pdfUrl === alphaAbs.citationPdfUrl, "store pdf url");

const fallbackHits = [];
const fallback = await enrichPackWithPdf(
  {
    url: "https://www.alphaxiv.org/abs/2512.24601",
    hostname: "www.alphaxiv.org",
    text: "短",
    kind: "generic",
    citationArxivId: "2512.24601",
  },
  {
    disableWorker: true,
    fetchImpl: async (url) => {
      fallbackHits.push(url);
      if (url === "https://arxiv.org/pdf/2512.24601") return okPdfResponse(fixture);
      return htmlResponse();
    },
  },
);
assert(fallback.kind === "pdf", "fallback pdf");
assert(fallbackHits.includes("https://arxiv.org/pdf/2512.24601"), "tried arxiv");

const ctx = packToContext(enriched);
assert(/【PDF 正文】/.test(ctx), "context label");
assert(/Hello PageLens/.test(ctx), "context has pdf text");

const errCtx = packToContext({ title: "X", url: "https://www.alphaxiv.org/abs/1", pdfError: "PDF HTTP 404" });
assert(/未能抽取/.test(errCtx), "pdf error in context");

{
  let permErr = null;
  const checked = [];
  const deniedPermissions = {
    async contains(query) {
      checked.push(query);
      return false;
    },
  };
  try {
    await fetchPdfBytes("https://arxiv.org:443/pdf/2512.24601", async () => {
      throw new TypeError("Failed to fetch");
    }, undefined, deniedPermissions);
  } catch (err) {
    permErr = err;
  }
  assert(permErr?.code === "PERMISSION_REQUIRED", "missing host permission produces PERMISSION_REQUIRED");
  assert(/缺少目标站点权限/.test(permErr?.message || ""), "clear permission error message");
  assert(checked.length === 1 && checked[0].origins[0] === "https://arxiv.org/*", "permission query strips port");

  // HTTP error responses must not be misclassified as missing host permissions.
  let httpErr = null;
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async () => ({
      ok: false,
      status: 404,
      headers: { get: () => "text/plain" },
    }), undefined, deniedPermissions);
  } catch (err) {
    httpErr = err;
  }
  assert(httpErr?.code !== "PERMISSION_REQUIRED" && /PDF HTTP 404/.test(httpErr?.message || ""), "HTTP 404 preserved");

  const deniedPack = await enrichPackWithPdf(
    { url: "https://arxiv.org/pdf/2512.24601", hostname: "arxiv.org", text: "" },
    {
      disableWorker: true,
      permissionsApi: deniedPermissions,
      fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
    },
  );
  assert(/缺少目标站点权限/.test(deniedPack.pdfError || ""), "enrichPackWithPdf records clear permission hint");

  // 1) Normal same-origin or authorized redirects use default redirect:"follow" and never fail with manual opaqueredirect.
  const followCalls = [];
  const followedBytes = await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async (target, init) => {
    followCalls.push({ target, redirect: init?.redirect });
    assert(init?.redirect === undefined || init?.redirect === "follow", "normal PDF fetch uses follow redirects");
    return okPdfResponse(fixture);
  }, undefined, {
    async contains() { return true; },
  });
  assert(followedBytes.byteLength === fixture.byteLength && followCalls.length === 1, "authorized redirect succeeds in one follow fetch");

  // 2) Real Chrome opaqueredirect (no Location header) after follow fails reports REDIRECT_FETCH_FAILED (not falsely PERMISSION_REQUIRED).
  let opaqueErr = null;
  const redirectPerms = {
    async contains(query) {
      return query.origins?.[0] === "https://arxiv.org/*";
    },
  };
  const probeMethods = [];
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async (_target, init) => {
      if (init?.redirect === "manual") {
        probeMethods.push(init?.method || "GET");
        return {
          ok: false,
          status: 0,
          type: "opaqueredirect",
          headers: { get: () => null },
        };
      }
      throw new TypeError("Failed to fetch");
    }, undefined, redirectPerms);
  } catch (err) {
    opaqueErr = err;
  }
  assert(opaqueErr?.code === "REDIRECT_FETCH_FAILED", "opaqueredirect reports REDIRECT_FETCH_FAILED instead of guessing PERMISSION_REQUIRED");
  assert(opaqueErr?.code !== "PERMISSION_REQUIRED", "opaqueredirect must not misclassify authorized redirect network errors as PERMISSION_REQUIRED");
  assert(probeMethods.length === 1 && probeMethods[0] === "GET", "manual probe uses GET directly without HEAD divergence");

  // 3) Readable 302 Location probe names the unauthorized redirected host; authorized redirect preserves network error.
  let redirectErr = null;
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async (_target, init) => {
      if (init?.redirect === "manual") {
        return {
          ok: false,
          status: 302,
          headers: { get: (k) => (String(k).toLowerCase() === "location" ? "https://cdn.unauth.example/2512.24601.pdf" : null) },
        };
      }
      throw new TypeError("Failed to fetch");
    }, undefined, redirectPerms);
  } catch (err) {
    redirectErr = err;
  }
  assert(redirectErr?.code === "PERMISSION_REQUIRED", "redirect to unauthorized host returns PERMISSION_REQUIRED");
  assert(/cdn\.unauth\.example/.test(redirectErr?.message || ""), "error names the redirected host");

  let authorizedRedirectNetErr = null;
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async (_target, init) => {
      if (init?.redirect === "manual") {
        return {
          ok: false,
          status: 302,
          headers: { get: (k) => (String(k).toLowerCase() === "location" ? "https://arxiv.org/pdf/2512.24601.pdf" : null) },
        };
      }
      throw new TypeError("Failed to fetch");
    }, undefined, redirectPerms);
  } catch (err) {
    authorizedRedirectNetErr = err;
  }
  assert(
    authorizedRedirectNetErr?.code !== "PERMISSION_REQUIRED" && /Failed to fetch/.test(authorizedRedirectNetErr?.message || ""),
    "network error after authorized same-origin redirect is preserved",
  );

  // 4) If source permissions.contains throws, do not probe manual redirects and preserve the original error.
  let containsThrowCalls = 0;
  let containsThrowErr = null;
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async () => {
      containsThrowCalls += 1;
      throw new TypeError("Failed to fetch");
    }, undefined, {
      async contains() {
        throw new Error("permissions query unavailable");
      },
    });
  } catch (err) {
    containsThrowErr = err;
  }
  assert(containsThrowCalls === 1, "throwing permissions.contains must not trigger manual redirect probe");
  assert(containsThrowErr?.code !== "PERMISSION_REQUIRED", "throwing permissions.contains preserves original error");

  // 5) Genuine network error on an authorized non-redirecting host preserves the original error.
  let netErr = null;
  try {
    await fetchPdfBytes("https://arxiv.org/pdf/2512.24601", async () => {
      throw new TypeError("Failed to fetch");
    }, undefined, redirectPerms);
  } catch (err) {
    netErr = err;
  }
  assert(netErr?.code !== "PERMISSION_REQUIRED" && /Failed to fetch/.test(netErr?.message || ""), "genuine network error preserved");
}

console.log("ok pdf");
