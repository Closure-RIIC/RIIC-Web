import { useMemo } from "react";
import { notFound as routeNotFound, useLocation, useRouter as useTanStackRouter, useRouterState, type AnyRouter } from "@tanstack/react-router";
import { createIntentPreloader, permitsPreload } from "./route-preload";

const preloaders = new WeakMap<AnyRouter, ReturnType<typeof createIntentPreloader>>();
function codePreloader(router: AnyRouter) {
  let preloader = preloaders.get(router);
  if (!preloader) {
    preloader = createIntentPreloader(async (href) => {
      // Only route code: never run beforeLoad, loaders or authentication speculatively.
      const [routes] = router.getMatchedRoutes(href);
      await Promise.all(routes.map(route => router.loadRouteChunk(route)));
    }, () => typeof navigator !== "undefined" && document.visibilityState === "visible"
      && router.state.status === "idle"
      && permitsPreload((navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection));
    router.subscribe("onBeforeNavigate", () => preloader!.cancel());
    preloaders.set(router, preloader);
  }
  return preloader;
}

export function parseSearch(searchStr: string): Record<string, unknown> {
  const raw = searchStr.startsWith("?") ? searchStr.slice(1) : searchStr;
  const result: Record<string, unknown> = Object.create(null);
  if (!raw) return result;
  for (const [key, value] of new URLSearchParams(raw).entries()) {
    const previous = result[key];
    if (previous === undefined) {
      result[key] = value;
    } else if (Array.isArray(previous)) {
      previous.push(value);
    } else {
      result[key] = [previous, value];
    }
  }
  return result;
}

export function stringifySearch(search: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item !== undefined) params.append(key, String(item));
      }
    } else if (value !== null && typeof value === "object") {
      params.set(key, JSON.stringify(value));
    } else {
      params.set(key, String(value));
    }
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

export function notFound(): never { throw routeNotFound(); }
export function usePathname() { return useLocation({ select: (location) => location.pathname }); }
/** Keep the workbench's mode and selected navigation aligned with its rendered page. */
export function useRenderedPathname() {
  return useRouterState({ select: (state) => state.matches.at(-1)?.pathname ?? state.location.pathname });
}
export function useSearchParams() {
  const router = useTanStackRouter();
  const search = useRouterState({
    select: (state) => {
      if (state.matches.length === 0) return state.location.searchStr;
      const rootMatch = state.matches[0];
      const serialize = router.options?.stringifySearch ?? stringifySearch;
      return rootMatch
        ? serialize(rootMatch.search ?? {})
        : state.location.searchStr;
    },
  });
  return useMemo(() => new URLSearchParams(search), [search]);
}
/** URL-based navigation for existing workbench actions and query filters. */
export function useRouter() {
  const router = useTanStackRouter();
  return useMemo(() => ({
    push: (href: string, options?: { scroll?: boolean }) => router.navigate({ href, resetScroll: options?.scroll !== false }),
    replace: (href: string, options?: { scroll?: boolean }) => router.navigate({ href, replace: true, resetScroll: options?.scroll !== false }),
    prefetch: (href: string) => codePreloader(router).schedule(href),
    cancelPrefetch: (href: string) => codePreloader(router).cancel(href),
    refresh: () => router.invalidate(),
    back: () => router.history.back(),
  }), [router]);
}
