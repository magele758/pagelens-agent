import assert from "node:assert/strict";
import test from "node:test";
import {
  MERCHANT_DEFAULT_PROVIDER_ID,
  applyMerchantDefaultModel,
  loadUiProfile,
  normalizeUiProfile,
  resetUiProfileCache,
  resolveMerchantWorkbenchUrl,
} from "../lib/ui-profile.js";
import { defaultSettings, isModelReady, resolveModel } from "../lib/storage.js";

test("normalizeUiProfile defaults to full and recognizes merchant", () => {
  const def = normalizeUiProfile(null);
  assert.equal(def.profile, "full");
  assert.equal(def.isMerchant, false);
  assert.equal(def.brandName, "PageLens");

  const merchant = normalizeUiProfile({
    profile: "merchant",
    gatewayBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node/",
  });
  assert.equal(merchant.profile, "merchant");
  assert.equal(merchant.isMerchant, true);
  assert.equal(merchant.gatewayBaseUrl, "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");
  assert.equal(merchant.brandName, "PageLens 跨境助手");
});

test("loadUiProfile returns full when ui-profile.json is missing and merchant when present", async () => {
  resetUiProfileCache();
  const missing = await loadUiProfile({
    runtime: { getURL: (p) => `chrome-extension://id/${p}` },
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(missing.isMerchant, false);

  const present = await loadUiProfile({
    runtime: { getURL: (p) => `chrome-extension://id/${p}` },
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { profile: "merchant", gatewayBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node" };
      },
    }),
  });
  assert.equal(present.isMerchant, true);
  assert.equal(present.gatewayBaseUrl, "https://allinone.uban360.com/aipaas-cgw/ai-agent-node");
});

test("applyMerchantDefaultModel injects zero-API-key cookie-proxy gateway model when none configured", () => {
  const empty = defaultSettings();
  assert.equal(isModelReady(resolveModel(empty, "text")), false);

  const hydrated = applyMerchantDefaultModel(empty, {
    isModelReadyFn: isModelReady,
    resolveModelFn: resolveModel,
    gatewayBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node",
  });
  const textModel = resolveModel(hydrated, "text");
  assert.equal(isModelReady(textModel), true);
  assert.equal(textModel.authMode, "cookie-proxy");
  assert.equal(textModel.baseUrl, "https://allinone.uban360.com/aipaas-cgw/ai-agent-node/api/model-proxy/v1");
  assert.equal(textModel.cookieUrl, "https://allinone.uban360.com");
  assert.equal(textModel.model, "auto");
  assert.equal(hydrated.textRef.providerId, MERCHANT_DEFAULT_PROVIDER_ID);

  // Preserves user-configured API key model without overwriting.
  const custom = {
    ...defaultSettings(),
    text: { preset: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o", apiKey: "sk-test" },
  };
  const untouched = applyMerchantDefaultModel(custom, {
    isModelReadyFn: isModelReady,
    resolveModelFn: resolveModel,
    gatewayBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node",
  });
  assert.equal(resolveModel(untouched, "text").model, "gpt-4o");
});

test("resolveMerchantWorkbenchUrl derives workbench URL from gateway origin", () => {
  assert.equal(
    resolveMerchantWorkbenchUrl({ gatewayBaseUrl: "https://allinone.uban360.com/aipaas-cgw/ai-agent-node" }),
    "https://allinone.uban360.com/ai-shop-cross-country/#/ai-tools-kj-cross?view=tools&menu=market",
  );
});
