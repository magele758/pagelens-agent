export const CGW_NODE_PATH = '/aipaas-cgw/ai-agent-node';
export const CGW_WORKER_CONTENT_TYPE = 'application/x-kj-worker+json';

export function usesGatewaySession(base) {
  const url = new URL(base);
  return url.protocol === 'https:' && url.href === url.origin + CGW_NODE_PATH + '/api/worker';
}

export function gatewayWorkerBody(token, input) {
  // The gateway logs headers and paths. Keep Worker credentials in the body.
  return token + '\n' + JSON.stringify(input);
}
