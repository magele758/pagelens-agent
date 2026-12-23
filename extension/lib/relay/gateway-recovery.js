export const TEST_GATEWAY = "https://10.2.31.12:21006/aipaas-cgw/ai-agent-node";

// The relay alarm already probes identity on every heartbeat. Keep recovery
// passive: a network/certificate error must never navigate a user's browser.
export function createGatewayRecovery() {
  let failures = 0;
  let status = "";
  function check({ baseUrl, probe, eligible }) {
    if (baseUrl !== TEST_GATEWAY || !eligible() || probe?.loggedIn || !probe?.failure) {
      failures = 0;
      status = "";
    } else if (probe.failure === "login") {
      failures = 0;
      status = "login";
    } else {
      failures = Math.min(failures + 1, 3);
      status = failures < 3 ? "checking" : "network";
    }
  }
  return { check, get status() { return status; } };
}
