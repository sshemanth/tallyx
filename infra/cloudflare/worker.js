/**
 * Tallyx edge proxy (Cloudflare Worker).
 *
 * Forwards every request to the Cloud Run service. When EDGE_SHARED_SECRET is
 * configured on the Worker, it stamps an `x-edge-secret` header so the origin
 * can reject requests that did not come through Cloudflare. That closes the
 * `*.run.app` bypass without needing a load balancer.
 *
 * Set the secret with:
 *   wrangler secret put EDGE_SHARED_SECRET
 * and the same value as EDGE_SHARED_SECRET on the Cloud Run service.
 */

const ORIGIN = 'tallyx-101456081376.asia-south1.run.app';

export default {
  async fetch(request, env) {
    const targetUrl = new URL(request.url);
    targetUrl.hostname = ORIGIN;

    const requestHeaders = new Headers(request.headers);
    // Cloud Run / Google Frontend routes traffic based on the Host header
    requestHeaders.set('Host', ORIGIN);

    // Preserve the visitor's IP for rate limiting and audit logs.
    const clientIp = request.headers.get('CF-Connecting-IP');
    if (clientIp) {
      requestHeaders.set('X-Forwarded-For', clientIp);
    }

    // Prove the request came through this Worker.
    const secret = env?.EDGE_SHARED_SECRET;
    if (secret) {
      requestHeaders.set('x-edge-secret', secret);
    }

    return fetch(targetUrl.toString(), {
      method: request.method,
      headers: requestHeaders,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    });
  },
};
