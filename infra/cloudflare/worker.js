export default {
  async fetch(request) {
    const targetUrl = new URL(request.url);
    targetUrl.hostname = "tallyx-101456081376.asia-south1.run.app";

    const requestHeaders = new Headers(request.headers);
    // Cloud Run / Google Frontend routes traffic based on the Host header
    requestHeaders.set("Host", "tallyx-101456081376.asia-south1.run.app");

    // Preserve visitor IP
    const clientIp = request.headers.get("CF-Connecting-IP");
    if (clientIp) {
      requestHeaders.set("X-Forwarded-For", clientIp);
    }

    return fetch(targetUrl.toString(), {
      method: request.method,
      headers: requestHeaders,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      redirect: "manual",
    });
  },
};
