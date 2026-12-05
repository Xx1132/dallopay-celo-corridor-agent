// Stable public front for the DalloPay Corridor Agent running on the operator's PC.
// Every request is forwarded through Workers VPC to a named Cloudflare Tunnel that reaches
// 127.0.0.1:8787 on that PC. The Worker holds no keys and no state.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The host is not used for routing (the VPC service decides the target); it only becomes the
    // Host header the agent sees.
    const target = new URL(url.pathname + url.search, "http://127.0.0.1:8787");
    try {
      return await env.AGENT.fetch(new Request(target, request));
    } catch {
      return Response.json(
        { ok: false, error: { code: "AGENT_OFFLINE", message: "The agent's host is not reachable right now." } },
        { status: 503, headers: { "cache-control": "no-store" } }
      );
    }
  },
};
