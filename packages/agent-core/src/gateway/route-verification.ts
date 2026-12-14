import { routeKey, type ModelRouteRef } from "./model-registry.ts";

export class GatewayRouteError extends Error {
  readonly code: "identity_missing" | "identity_unknown" | "identity_changed" | "route_rejected";
  constructor(code: GatewayRouteError["code"], message: string) { super(message); this.name = "GatewayRouteError"; this.code = code; }
}

/**
 * Fail-closed verification of the gateway's reported answering member (`provider/model`
 * from the first response metadata). Content, tool calls and usage are only accepted
 * after exactly one allowed route matched; the identity may never change mid-call.
 */
export function createRouteVerifier(routes: readonly ModelRouteRef[], options: { accept?: (route: ModelRouteRef) => void } = {}) {
  const allowed = new Map(routes.map(route => [routeKey(route), { ...route }]));
  let verified: ModelRouteRef | undefined;
  return {
    get route() { return verified; },
    accept(memberId: string | undefined): ModelRouteRef {
      if (!memberId) throw new GatewayRouteError("identity_missing", "Gateway answering model identity is missing");
      const route = allowed.get(memberId);
      if (!route) throw new GatewayRouteError("identity_unknown", "Gateway answered with an unexpected model");
      if (verified && routeKey(verified) !== memberId) throw new GatewayRouteError("identity_changed", "Gateway answering model identity changed");
      if (!verified) {
        try { options.accept?.(route); }
        catch (cause) { throw Object.assign(new GatewayRouteError("route_rejected", "Gateway answering model is not billable"), { cause }); }
        verified = route;
      }
      return verified;
    },
    require(): ModelRouteRef {
      if (!verified) throw new GatewayRouteError("identity_missing", "Gateway answering model identity is missing");
      return verified;
    },
  };
}

/** Gateway endpoint must stay on loopback HTTP (the gateway itself holds upstream credentials). */
export function assertLoopbackGateway(baseURL: string) {
  const url = new URL(baseURL);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.protocol !== "http:") throw new Error("Agent gateway must use loopback HTTP");
  return url;
}
