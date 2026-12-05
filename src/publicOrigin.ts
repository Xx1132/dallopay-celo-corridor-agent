import type { AppConfig } from "./config.js";

/**
 * The ERC-8004 registration names `PUBLIC_URL` as the agent's web and A2A endpoints, and the
 * registry keeps that document until the owner replaces it. Before a registration is written, this
 * module checks that the origin is one a caller can still reach later:
 *
 * - an HTTPS origin, not a loopback name and not a path under some other site;
 * - not a name a tunnel hands out per process (a quick tunnel's name changes every time it
 *   restarts, so the registration would point nowhere by the next day);
 * - answering right now as this agent: `/health` reports the same chain and wallet, and the agent
 *   card and registration document advertise this origin.
 */

/** Hosts whose subdomains are assigned per tunnel process rather than owned by the operator. */
export const TEMPORARY_TUNNEL_SUFFIXES = [
  "trycloudflare.com",
  "loca.lt",
  "lhr.life",
  "localhost.run",
  "serveo.net",
  "serveousercontent.com",
  "pinggy.link",
  "pinggy.online",
] as const;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0"]);

/** The temporary tunnel suffix a URL's host falls under, or null. */
export function temporaryTunnelHost(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  return TEMPORARY_TUNNEL_SUFFIXES.find((suffix) => host === suffix || host.endsWith(`.${suffix}`)) ?? null;
}

export interface OriginReport {
  ok: boolean;
  /** Each reason the origin should not go into a registration. */
  problems: string[];
  /** What was observed, one line each, for the operator's terminal. */
  observed: string[];
  /** The temporary tunnel suffix of the host, when the origin is one (also listed in problems). */
  temporary: string | null;
}

type Fetch = (input: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Static checks on the URL itself. `unusable` lists what makes it no public origin at all (scheme,
 * loopback, path); `temporary` names the tunnel suffix when the host is a per-process tunnel name.
 */
export function originShape(publicUrl: string): { unusable: string[]; temporary: string | null; temporaryProblem: string | null } {
  const problems: string[] = [];
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    return { unusable: [`PUBLIC_URL ${JSON.stringify(publicUrl)} is not a URL`], temporary: null, temporaryProblem: null };
  }
  if (url.protocol !== "https:") problems.push(`PUBLIC_URL must use https:// (got ${url.protocol}//)`);
  if (LOOPBACK.has(url.hostname.toLowerCase())) problems.push(`PUBLIC_URL host ${url.hostname} is this machine, not a public name`);
  if (url.pathname !== "/" || url.search || url.hash) {
    problems.push("PUBLIC_URL must be an origin only (no path, query or fragment): the server answers at the root");
  }
  const suffix = temporaryTunnelHost(publicUrl);
  const temporaryProblem = suffix
    ? `PUBLIC_URL host ${url.hostname} is a temporary ${suffix} tunnel name: it changes whenever the tunnel restarts, ` +
      "so the registration would point at a dead address. Use a hostname you control (see docs/https.md)."
    : null;
  return { unusable: problems, temporary: suffix, temporaryProblem };
}

/**
 * Reach the origin and compare what it serves with this configuration. `fetchImpl` is injectable so
 * tests can answer without a network.
 */
export async function checkPublicOrigin(cfg: AppConfig, fetchImpl: Fetch = fetch as unknown as Fetch, timeoutMs = 10_000): Promise<OriginReport> {
  const base = cfg.publicUrl.replace(/\/$/, "");
  const shape = originShape(base);
  const observed: string[] = [];
  if (shape.unusable.length) {
    // Not a public origin at all: do not try to reach it.
    return { ok: false, problems: shape.unusable, observed, temporary: shape.temporary };
  }
  const problems: string[] = shape.temporaryProblem ? [shape.temporaryProblem] : [];

  const get = async (path: string): Promise<any | null> => {
    try {
      const res = await fetchImpl(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
      if (!res.ok) {
        problems.push(`GET ${path} answered HTTP ${res.status}`);
        return null;
      }
      return await res.json();
    } catch (err) {
      problems.push(`GET ${path} failed: ${(err as Error).message}`);
      return null;
    }
  };

  const agent = cfg.agentAddress.toLowerCase();
  const health = await get("/health");
  if (health) {
    observed.push(`/health: mode ${health.mode}, chainId ${health.network?.chainId}, agent ${health.agent}`);
    if (health.network?.chainId !== cfg.network.chainId) {
      problems.push(`/health reports chainId ${health.network?.chainId}, this configuration is ${cfg.network.chainId}`);
    }
    if (String(health.agent ?? "").toLowerCase() !== agent) {
      problems.push(`/health reports agent ${health.agent}, this configuration signs as ${cfg.agentAddress}`);
    }
  }

  const card = await get("/.well-known/agent-card.json");
  if (card) {
    observed.push(`agent card: url ${card.url}, payTo ${card.payment?.payTo}`);
    if (card.url !== `${base}/a2a`) problems.push(`the agent card advertises ${card.url}, expected ${base}/a2a`);
    if (String(card.payment?.payTo ?? "").toLowerCase() !== agent) {
      problems.push(`the agent card's payTo is ${card.payment?.payTo}, expected ${cfg.agentAddress}`);
    }
  }

  const registration = await get("/agent/registration.json");
  if (registration) {
    const endpoints: string[] = (registration.services ?? []).map((s: { endpoint?: string }) => String(s.endpoint ?? ""));
    observed.push(`registration services: ${endpoints.join(", ")}`);
    const elsewhere = endpoints.filter((e) => e !== base && !e.startsWith(`${base}/`));
    if (elsewhere.length) problems.push(`the served registration names other origins: ${elsewhere.join(", ")}`);
  }

  return {
    ok: problems.length === 0,
    problems,
    observed,
    temporary: shape.temporary,
  };
}
