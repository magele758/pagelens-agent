// Exercise the extracted payload without modifying the developer's browser or relay.
import assert from "node:assert/strict";
import { execFileSync, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const root = path.resolve(process.argv[2]);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pl-smoke-"));
const privateDir = path.join(home, ".pagelens-private");
const env = { HOME: home, USERPROFILE: home, PATH: "/usr/bin:/bin", SystemRoot: process.env.SystemRoot };
const file = name => path.join(root, name);
const id = fs.readFileSync(file("extension-id"), "utf8");
assert.match(id, /^[a-p]{32}$/);
const origin = "chrome-extension://" + id + "/";
const win = process.platform === "win32";
const { createRelayDaemon } = await import(pathToFileURL(file("native/relay-daemon.mjs")));
const daemon = createRelayDaemon({ privateDir, port: 0, allowedExtensionIds: [id] });
try {
  let host = file("host.exe");
  if (!win) {
    const dir = path.join(home, "Library/Application Support/Google/Chrome");
    fs.mkdirSync(dir, { recursive: true });
    const install = () => execFileSync(file("node"), [file("native/install-native-host.mjs"), "--extension-id", id], { env });
    install();
    install();
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "NativeMessagingHosts/com.pagelens.agent.host.json")));
    assert.deepEqual(manifest.allowed_origins, [origin]);
    host = manifest.path;
  }
  const info = await daemon.start();
  const status = await fetch("http://127.0.0.1:" + info.port + "/v1/health");
  assert.equal((await status.json()).ok, true);
  const call = async (op) => {
    const input = Buffer.from(JSON.stringify({type:"rpc.call",callId:"smoke",payload:{op}}));
    const len = Buffer.alloc(4);
    len.writeUInt32LE(input.length);
    const execute = promisify(execFile)(host, [origin], { env, encoding:"buffer", timeout:15000 });
    execute.child.stdin.end(Buffer.concat([len, input]));
    const {stdout} = await execute;
    const result = JSON.parse(stdout.subarray(4, stdout.readUInt32LE()+4));
    assert.equal(result.ok, true);
    return result.result;
  };
  assert.equal((await call("ping")).name, "com.pagelens.agent.host");
  const receipt = await call("relay.bootstrap");
  assert.ok(receipt.ok && receipt.port === info.port && receipt.browserToken);
  console.log("Native host ping, isolated relay health and authenticated bootstrap passed.");
} finally {
  await daemon.close();
  fs.rmSync(home, { recursive: true, force: true });
}
