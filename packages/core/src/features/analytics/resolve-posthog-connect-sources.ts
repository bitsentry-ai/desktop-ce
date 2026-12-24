/**
 * The `connect-src` sources of the renderer's content security policy: nothing without a PostHog key, else the PostHog
 * host and, for PostHog Cloud, the hosts that posthog-js calls instead of it. Vite configs import this file by path, so
 * it must not import anything.
 */
export function resolvePosthogConnectSources(key: string, host: string): string {
  if (key.trim().length === 0) return "'none'";
  const { origin } = new URL(host.trim() || "https://us.i.posthog.com");
  const region = /^https:\/\/(app|eu|us)(?:\.i)?\.posthog\.com$/.exec(origin)?.[1];
  if (region === undefined) return origin;
  const cloud = `https://${region.replace("app", "us")}`;
  const sources = [`${cloud}.i.posthog.com`, `${cloud}-assets.i.posthog.com`];
  // posthog-js sends feature flag requests to the configured host, except for the old "app" host.
  return [...new Set(region === "app" ? sources : [origin, ...sources])].join(" ");
}
