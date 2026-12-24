/**
 * The `connect-src` sources of the renderer's content security policy: nothing without a PostHog key, else the PostHog
 * host and, for PostHog Cloud, the assets host that serves its remote configuration. Vite configs import this file by
 * path, so it must not import anything.
 */
export function resolvePosthogConnectSources(key: string, host: string): string {
  if (key.length === 0) return "'none'";
  const { origin } = new URL(host);
  return [...new Set([origin, origin.replace(".i.posthog.com", "-assets.i.posthog.com")])].join(" ");
}
