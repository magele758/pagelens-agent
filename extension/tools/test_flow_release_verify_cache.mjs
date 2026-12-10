import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { FLOW_RELEASE_STORAGE_KEYS, MAX_CACHE_TTL_SEC, MAX_FLOW_PAYLOAD_BYTES, buildReleaseSignatureMessage } from "../lib/flow-release/contract.js";
import { cacheDeadline, createFlowReleaseCache, createMemoryStorage } from "../lib/flow-release/cache.js";
import {
  buildKeySetSignatureMessage,
  encodeBase64,
  hashPayload,
  judgeReplayAndRollback,
  mergeTrustedKeys,
  verifyKeySet,
  verifyRelease,
} from "../lib/flow-release/verify.js";

const NOW = Date.parse("2026-12-08T08:00:00.000Z");
const SERVER_TIME = "2026-12-08T08:00:05.000Z";
const SCOPE = { accountSlot: "slot-a", deviceId: "device-1" };

assert.equal(
  buildReleaseSignatureMessage({
    channel: "prod",
    contentSha256: "ab",
    flowId: "xhs-lead-discovery",
    notAfter: null,
    schemaVersion: 1,
    shellMaxVersion: null,
    shellMinVersion: "0.12.0",
    version: "1.0.0",
  }),
  '{"channel":"prod","contentSha256":"ab","flowId":"xhs-lead-discovery","notAfter":null,"schemaVersion":1,"shellMaxVersion":null,"shellMinVersion":"0.12.0","version":"1.0.0"}',
);

async function makeSigner(id) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  return {
    id,
    spki,
    async sign(message) {
      const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(message)));
      return encodeBase64(signature);
    },
  };
}

function body(extra = {}) {
  return {
    flowId: "xhs-lead-discovery",
    implVersion: "1.4.0",
    selectors: { card: ".note" },
    copy: { title: "发现" },
    limits: { daily: 20 },
    xhs: { dryRun: true },
    ...extra,
  };
}

async function signedRelease(signer, value, overrides = {}) {
  const hashed = await hashPayload(value);
  const envelope = {
    flowId: "xhs-lead-discovery",
    version: "1.4.2",
    channel: "prod",
    schemaVersion: 1,
    contentSha256: hashed.sha256,
    sizeBytes: hashed.sizeBytes,
    shellMinVersion: "0.12.0",
    shellMaxVersion: "0.13.0",
    notAfter: "2027-01-08T00:00:00.000Z",
    signingKeyId: signer.id,
    serial: 3,
    rollbackEpoch: 0,
    ...overrides,
  };
  envelope.signature = await signer.sign(buildReleaseSignatureMessage(envelope));
  return { envelope, payload: value, hashed };
}

function toSnake(envelope) {
  return {
    flow_id: envelope.flowId,
    version: envelope.version,
    channel: envelope.channel,
    schema_version: envelope.schemaVersion,
    content_sha256: envelope.contentSha256,
    size_bytes: envelope.sizeBytes,
    signature: envelope.signature,
    signing_key_id: envelope.signingKeyId,
    not_after: envelope.notAfter,
    shell_min_version: envelope.shellMinVersion,
    shell_max_version: envelope.shellMaxVersion,
    serial: envelope.serial,
    rollback_epoch: envelope.rollbackEpoch,
  };
}

function verifyInput(signer, pack, extra = {}) {
  return {
    envelope: pack.envelope,
    payload: pack.payload,
    trustedPublicKeys: { [signer.id]: signer.spki },
    shellVersion: "0.12.1",
    now: NOW,
    serverTime: SERVER_TIME,
    observedAt: NOW,
    ...extra,
  };
}

const root = await makeSigner("k1");
const pack = await signedRelease(root, body());
const trusted = { k1: root.spki };
const accepted = await verifyRelease(verifyInput(root, pack));
assert.equal(accepted.ok, true, accepted.reason);
assert.equal(accepted.contentSha256, pack.hashed.sha256);
assert.equal(accepted.idempotent, false);

const again = await verifyRelease(verifyInput(root, pack, { prior: {
  version: pack.envelope.version,
  contentSha256: accepted.contentSha256,
  signature: accepted.decisionSignature,
  serial: pack.envelope.serial,
}}));
assert.equal(again.ok && again.idempotent, true, again.reason);

const snake = await verifyRelease(verifyInput(root, pack, { envelope: toSnake(pack.envelope) }));
assert.equal(snake.ok, true, snake.reason);

const conflict = await verifyRelease(verifyInput(root, pack, {
  envelope: { ...pack.envelope, flow_id: "other-flow" },
}));
assert.equal(conflict.code, "bad_envelope");

const flipped = { ...pack.payload, limits: { daily: 21 } };
const tampered = await verifyRelease(verifyInput(root, { ...pack, payload: flipped }));
assert.equal(tampered.code, "hash_mismatch");

const wrongSize = await verifyRelease(verifyInput(root, {
  ...pack,
  envelope: { ...pack.envelope, sizeBytes: pack.envelope.sizeBytes + 1 },
}));
assert.equal(wrongSize.code, "size_mismatch");
const rewritten = await verifyRelease(verifyInput(root, {
  ...pack,
  envelope: { ...pack.envelope, version: "1.4.3" },
}));
assert.equal(rewritten.code, "bad_signature");

const unknownKey = await verifyRelease(verifyInput(root, {
  ...pack,
  envelope: { ...pack.envelope, signingKeyId: "missing" },
}));
assert.equal(unknownKey.code, "unknown_key");

const badKey = await verifyRelease(verifyInput(root, pack, { trustedPublicKeys: { k1: "not-a-key" } }));
assert.equal(badKey.code, "bad_public_key");

const brokenSig = `${pack.envelope.signature.slice(0, -2)}AA`;
const badSig = await verifyRelease(verifyInput(root, {
  ...pack,
  envelope: { ...pack.envelope, signature: brokenSig },
}));
assert.equal(badSig.code, "bad_signature");

const expiredPack = await signedRelease(root, body(), { notAfter: "2026-12-08T07:00:00.000Z" });
assert.equal((await verifyRelease(verifyInput(root, expiredPack))).code, "expired");

const skewPack = await verifyRelease(verifyInput(root, pack, {
  serverTime: new Date(NOW + 11 * 60 * 1000).toISOString(),
}));
assert.equal(skewPack.code, "clock_skew");

const soon = new Date(NOW + 30_000).toISOString();
const soonPack = await signedRelease(root, body(), { notAfter: soon });
const corrected = await verifyRelease(verifyInput(root, soonPack, {
  serverTime: new Date(NOW + 2 * 60 * 1000).toISOString(),
}));
assert.equal(corrected.code, "expired");

assert.equal((await verifyRelease(verifyInput(root, pack, { shellVersion: "0.11.9" }))).code, "shell_incompatible");
assert.equal((await verifyRelease(verifyInput(root, pack, { shellVersion: "0.14.0" }))).code, "shell_incompatible");

const schemaPack = await signedRelease(root, body(), { schemaVersion: 2, serial: 8 });
assert.equal((await verifyRelease(verifyInput(root, schemaPack))).code, "schema_unsupported");

const scripted = await signedRelease(root, body({ selectors: { card: { script: "bad" } } }), { serial: 9 });
assert.equal((await verifyRelease(verifyInput(root, scripted))).code, "forbidden_key");
const extraField = await signedRelease(root, body({ steps: ["click"] }), { serial: 10 });
assert.equal((await verifyRelease(verifyInput(root, extraField))).code, "unknown_field");

const huge = body({ copy: { title: "a".repeat(MAX_FLOW_PAYLOAD_BYTES) } });
const hugeHash = await hashPayload(huge);
assert.equal(hugeHash.tooLarge, true);
assert.equal((await verifyRelease(verifyInput(root, {
  envelope: { ...pack.envelope, sizeBytes: 32, contentSha256: pack.hashed.sha256 },
  payload: huge,
}))).code, "payload_too_large");

const revoked = await verifyRelease(verifyInput(root, pack, { revokedSha256: [pack.hashed.sha256.toUpperCase()] }));
assert.equal(revoked.code, "revoked");

const missingSerial = await verifyRelease(verifyInput(root, {
  ...pack,
  envelope: { ...pack.envelope, serial: null },
}));
assert.equal(missingSerial.code, "missing_serial");

const older = await signedRelease(root, body(), { version: "1.4.1", serial: 4, rollbackEpoch: 0 });
const rolled = await verifyRelease(verifyInput(root, older, { prior: {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 3,
}}));
assert.equal(rolled.code, "rollback");
assert.equal(rolled.reason, "版本低于已接受版本");

const safeRollback = await signedRelease(root, body({ limits: { daily: 11 } }), {
  version: "1.4.0",
  serial: 5,
  rollbackEpoch: 2,
});
const safePrior = {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 3,
  rollbackEpoch: 1,
};
const safeOk = await verifyRelease(verifyInput(root, safeRollback, { prior: safePrior }));
assert.equal(safeOk.ok, true, safeOk.reason);
assert.equal(safeOk.envelope.version, "1.4.0");
assert.equal(safeOk.envelope.rollbackEpoch, 2);
const judgedSafe = judgeReplayAndRollback(safePrior, {
  version: safeRollback.envelope.version,
  contentSha256: safeRollback.hashed.sha256,
  signature: safeRollback.envelope.signature,
  serial: safeRollback.envelope.serial,
  rollbackEpoch: safeRollback.envelope.rollbackEpoch,
});
assert.equal(judgedSafe.ok, true, judgedSafe.reason);
assert.equal(judgedSafe.rollbackEpoch, 2);

const legacyPriorOk = await verifyRelease(verifyInput(root, safeRollback, { prior: {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 3,
}}));
assert.equal(legacyPriorOk.ok, true, legacyPriorOk.reason);

const epochWithoutSerial = await signedRelease(root, body(), {
  version: "1.4.0",
  serial: 3,
  rollbackEpoch: 3,
});
const epochOnly = await verifyRelease(verifyInput(root, epochWithoutSerial, { prior: safePrior }));
assert.equal(epochOnly.code, "rollback");
assert.equal(epochOnly.reason, "版本低于已接受版本");

const oldEpoch = await signedRelease(root, body(), {
  version: "1.4.3",
  serial: 6,
  rollbackEpoch: 0,
});
const oldEpochReplay = await verifyRelease(verifyInput(root, oldEpoch, { prior: safePrior }));
assert.equal(oldEpochReplay.code, "replay");
assert.equal(oldEpochReplay.reason, "旧回滚代际被重放");

const replayed = await verifyRelease(verifyInput(root, pack, { prior: {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 4,
}}));
assert.equal(replayed.code, "replay");

const changed = await signedRelease(root, body({ limits: { daily: 19 } }), { serial: 4 });
const immutable = await verifyRelease(verifyInput(root, changed, { prior: {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 3,
}}));
assert.equal(immutable.code, "replay");

const extended = await signedRelease(root, body(), { serial: 4, notAfter: "2027-06-01T00:00:00.000Z" });
const extendedOk = await verifyRelease(verifyInput(root, extended, { prior: {
  version: "1.4.2",
  contentSha256: pack.hashed.sha256,
  signature: pack.envelope.signature,
  serial: 3,
}}));
assert.equal(extendedOk.ok, true, extendedOk.reason);

const devBody = body();
const devHash = await hashPayload(devBody);
const devEnvelope = {
  flowId: "xhs-lead-discovery",
  version: "0.1.0",
  channel: "dev",
  schemaVersion: 1,
  contentSha256: devHash.sha256,
  sizeBytes: devHash.sizeBytes,
  shellMinVersion: "0.12.0",
  shellMaxVersion: null,
  notAfter: "2027-01-08T00:00:00.000Z",
  signingKeyId: "",
  signature: "",
  serial: 1,
};
const devOk = await verifyRelease({
  envelope: devEnvelope,
  payload: devBody,
  trustedPublicKeys: trusted,
  shellVersion: "0.12.1",
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
  allowUnverifiedDev: true,
});
assert.equal(devOk.ok && devOk.unverifiedDev, true, devOk.reason);
const prodUnsigned = await verifyRelease({
  ...verifyInput(root, pack),
  envelope: { ...devEnvelope, channel: "prod", signingKeyId: "k1" },
  payload: devBody,
  allowUnverifiedDev: true,
});
assert.equal(prodUnsigned.code, "bad_signature");
const devBad = await verifyRelease({
  envelope: { ...devEnvelope, signature: brokenSig, signingKeyId: "k1" },
  payload: devBody,
  trustedPublicKeys: trusted,
  shellVersion: "0.12.1",
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
  allowUnverifiedDev: true,
});
assert.equal(devBad.code, "bad_signature");

const nextKey = await makeSigner("k2");
const stranger = await makeSigner("k3");
const keySet = {
  schemaVersion: 1,
  notAfter: "2027-01-08T00:00:00.000Z",
  signingKeyId: "k1",
  keys: [
    { keyId: "k2", publicKey: nextKey.spki },
    { keyId: "k1", publicKey: root.spki },
  ],
};
keySet.signature = await root.sign(buildKeySetSignatureMessage(keySet));
const keysOk = await verifyKeySet({
  bundle: keySet,
  trustedPublicKeys: trusted,
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
});
assert.equal(keysOk.ok, true, keysOk.reason);
const merged = mergeTrustedKeys(trusted, keysOk.keys);
assert.equal(merged.ok, true);
const rotated = {
  schemaVersion: 1,
  notAfter: null,
  signingKeyId: "k1",
  keys: [{ keyId: "k1", publicKey: nextKey.spki }],
};
rotated.signature = await root.sign(buildKeySetSignatureMessage(rotated));
assert.equal((await verifyKeySet({
  bundle: rotated,
  trustedPublicKeys: trusted,
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
})).code, "key_rotation_blocked");
const introduced = {
  schemaVersion: 1,
  notAfter: null,
  signingKeyId: "k2",
  keys: [{ keyId: "k3", publicKey: stranger.spki }],
};
introduced.signature = await nextKey.sign(buildKeySetSignatureMessage(introduced));
assert.equal((await verifyKeySet({
  bundle: introduced,
  trustedPublicKeys: trusted,
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
})).code, "unknown_key");

const signedByNext = await signedRelease(nextKey, body(), { serial: 6, signingKeyId: "k2" });
assert.equal((await verifyRelease(verifyInput(nextKey, signedByNext, { trustedPublicKeys: merged.keys }))).ok, true);

assert.equal(cacheDeadline({
  cachedAt: NOW,
  ttlSec: 3600,
  offlinePolicy: "cache_ttl",
  notAfterMs: null,
}), NOW + MAX_CACHE_TTL_SEC * 1000);
assert.equal(cacheDeadline({
  cachedAt: NOW,
  ttlSec: 3600,
  offlinePolicy: "cache_ttl",
  notAfterMs: NOW + 60_000,
}), NOW + 60_000);
assert.equal(cacheDeadline({
  cachedAt: NOW,
  ttlSec: 30,
  offlinePolicy: "fail_closed",
  notAfterMs: null,
}), null);

const storage = createMemoryStorage();
const cache = createFlowReleaseCache({ storage, now: () => NOW });
const common = {
  trustedPublicKeys: trusted,
  shellVersion: "0.12.1",
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
  scope: SCOPE,
};
const stored = await cache.commitVerified({
  ...common,
  ...pack,
  offlinePolicy: "cache_ttl",
  ttlSec: 3600,
});
assert.equal(stored.ok, true, stored.reason);
assert.equal(stored.expiresAt, NOW + MAX_CACHE_TTL_SEC * 1000);

const offline = await cache.readOffline({ scope: SCOPE, flowId: "xhs-lead-discovery", channel: "prod", now: NOW });
assert.equal(offline.ok, true, offline.reason);
assert.equal(offline.payload.copy.title, "发现");
assert.equal((await cache.lookup({
  contentSha256: stored.contentSha256,
  scope: SCOPE,
  purpose: "side_effect",
})).code, "fail_closed");
const otherScope = await cache.lookup({
  contentSha256: stored.contentSha256,
  scope: { accountSlot: "slot-b", deviceId: "device-1" },
});
assert.equal(otherScope.code, "scope_mismatch");
assert.equal("payload" in otherScope, false);

const remembered = createFlowReleaseCache({ storage, now: () => NOW });
const decision = await remembered.getDecision({ scope: SCOPE, flowId: "xhs-lead-discovery", channel: "prod" });
assert.equal(decision.serial, 3);
assert.equal(decision.contentSha256, stored.contentSha256);

const downgrade = await cache.commitVerified({ ...common, ...older, offlinePolicy: "cache_ttl", ttlSec: 60 });
assert.equal(downgrade.code, "rollback");
assert.equal((await remembered.getDecision({ scope: SCOPE, flowId: "xhs-lead-discovery", channel: "prod" })).version, "1.4.2");

const poisoned = await cache.commitVerified({
  ...common,
  envelope: pack.envelope,
  payload: flipped,
  offlinePolicy: "cache_ttl",
  ttlSec: 60,
});
assert.equal(poisoned.code, "hash_mismatch");
assert.equal((await cache.readOffline({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
  now: NOW,
})).code, "blocked");

const repaired = await signedRelease(root, body({ limits: { daily: 18 } }), { version: "1.5.0", serial: 5 });
const repair = await cache.commitVerified({ ...common, ...repaired, offlinePolicy: "fail_closed", ttlSec: 3600 });
assert.equal(repair.ok, true, repair.reason);
assert.equal((await cache.readOffline({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
  now: NOW,
})).code, "fail_closed");
const reused = await cache.lookup({ contentSha256: repair.contentSha256, scope: SCOPE, now: NOW });
assert.equal(reused.payload.limits.daily, 18);

await cache.noteNegativeDecision({ scope: SCOPE, flowId: "xhs-lead-discovery", channel: "prod", code: "deny_entitlement" });
assert.equal((await cache.lookup({ contentSha256: repair.contentSha256, scope: SCOPE })).code, "blocked");

const restored = await signedRelease(root, body({ limits: { daily: 17 } }), { version: "1.6.0", serial: 6 });
assert.equal((await cache.commitVerified({
  ...common,
  ...restored,
  offlinePolicy: "cache_ttl",
  ttlSec: 120,
})).ok, true);
const short = await signedRelease(root, body({ limits: { daily: 16 } }), {
  version: "1.7.0",
  serial: 7,
  notAfter: new Date(NOW + 60_000).toISOString(),
});
const shortStored = await cache.commitVerified({
  ...common,
  ...short,
  offlinePolicy: "cache_ttl",
  ttlSec: 3600,
});
assert.equal(shortStored.expiresAt, NOW + 60_000);
assert.equal((await cache.readOffline({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
  now: NOW + 30_000,
})).ok, true);
assert.equal((await cache.readOffline({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
  now: NOW + 60_000,
})).code, "expired");

const bag = await storage.get(FLOW_RELEASE_STORAGE_KEYS.cache);
bag.entries[shortStored.contentSha256].payloadText = "{\"flowId\":\"xhs-lead-discovery\"}";
await storage.set(FLOW_RELEASE_STORAGE_KEYS.cache, bag);
const tamper = await cache.lookup({ contentSha256: shortStored.contentSha256, scope: SCOPE, now: NOW });
assert.equal(tamper.code, "tamper");
assert.equal("payload" in tamper, false);

const revived = await signedRelease(root, body({ limits: { daily: 15 } }), { version: "1.8.0", serial: 8 });
const revivedStored = await cache.commitVerified({
  ...common,
  ...revived,
  offlinePolicy: "cache_ttl",
  ttlSec: 60,
});
assert.equal(revivedStored.ok, true, revivedStored.reason);
const drop = await cache.applyRevocations({ revokedSha256: [revivedStored.contentSha256] });
assert.equal(drop.dropped, 1);
assert.equal((await cache.lookup({ contentSha256: revivedStored.contentSha256, scope: SCOPE })).code, "revoked");
assert.equal((await cache.readOffline({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
  now: NOW,
})).blockCode, "revoked");

const devStored = await cache.commitVerified({
  envelope: devEnvelope,
  payload: devBody,
  trustedPublicKeys: trusted,
  shellVersion: "0.12.1",
  now: NOW,
  serverTime: SERVER_TIME,
  observedAt: NOW,
  allowUnverifiedDev: true,
  scope: SCOPE,
  offlinePolicy: "cache_ttl",
  ttlSec: 60,
});
assert.equal(devStored.ok, true, devStored.reason);
assert.equal((await cache.lookup({ contentSha256: devStored.contentSha256, scope: SCOPE })).code, "unverified");
assert.equal((await cache.lookup({
  contentSha256: devStored.contentSha256,
  scope: SCOPE,
  allowUnverifiedDev: true,
})).ok, true);

const rolledBack = await signedRelease(root, body({ limits: { daily: 9 } }), {
  version: "1.2.0",
  serial: 9,
  rollbackEpoch: 1,
});
const rolledOk = await cache.commitVerified({
  ...common,
  ...rolledBack,
  offlinePolicy: "cache_ttl",
  ttlSec: 60,
});
assert.equal(rolledOk.ok, true, rolledOk.reason);
const rolledDecision = await cache.getDecision({ scope: SCOPE, flowId: "xhs-lead-discovery", channel: "prod" });
assert.equal(rolledDecision.version, "1.2.0");
assert.equal(rolledDecision.serial, 9);
assert.equal(rolledDecision.rollbackEpoch, 1);

const staleEpoch = await signedRelease(root, body({ limits: { daily: 8 } }), {
  version: "1.9.0",
  serial: 10,
  rollbackEpoch: 0,
});
const staleEpochReplay = await cache.commitVerified({
  ...common,
  ...staleEpoch,
  offlinePolicy: "cache_ttl",
  ttlSec: 60,
});
assert.equal(staleEpochReplay.code, "replay");
assert.equal((await cache.getDecision({
  scope: SCOPE,
  flowId: "xhs-lead-discovery",
  channel: "prod",
})).rollbackEpoch, 1);

console.log("flow-release verify/cache ok");
