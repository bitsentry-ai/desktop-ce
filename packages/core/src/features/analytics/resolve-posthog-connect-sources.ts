/**
 * The `connect-src` sources of the renderer's content security policy: nothing without a PostHog key, else the PostHog
 * host and, for PostHog Cloud, the hosts that posthog-js calls instead of it. Vite configs import this file by path, so
 * it must not import anything.
 */
export function resolvePosthogConnectSources(key: string, host: string): string {
  if (key.trim().length === 0) return "'none'";
  const url = host.trim() || "https://us.i.posthog.com";
  const origin = URL.canParse(url) ? new URL(url).origin : "null";
  if (origin === "null") throw new Error(`The PostHog host is not a web address: ${url}`);
  const region = /^https:\/\/(app|eu|us)(?:-assets)?(?:\.i)?\.posthog\.com$/.exec(origin)?.[1];
  if (region === undefined) return origin;
  const cloud = `https://${region.replace("app", "us")}`;
  const sources = [`${cloud}.i.posthog.com`, `${cloud}-assets.i.posthog.com`];
  // posthog-js sends feature flag requests to the configured host, except for this old one.
  return [...new Set(origin === "https://app.posthog.com" ? sources : [origin, ...sources])].join(" ");
}
