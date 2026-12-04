import { captureDesktopAnalyticsEvent, captureDesktopPageview } from "./DesktopPosthogRenderer";
import { traceDesktopNavigation } from "./DesktopSentryRenderer";

export function createDesktopRouteAnalytics(): (pathname: string, hash: string) => void {
  let previousPath: string | undefined;
  let previousSection: string | undefined;
  return (pathname, hash) => {
    if (previousPath !== pathname) {
      captureDesktopPageview(pathname);
      if (previousPath !== undefined) traceDesktopNavigation(pathname);
      previousPath = pathname;
    }
    if (pathname !== "/app-settings") {
      previousSection = undefined;
      return;
    }
    const section = decodeURIComponent(hash.slice(1)) || "overview";
    if (section !== previousSection) captureDesktopAnalyticsEvent("desktop_settings_section_viewed", { section });
    previousSection = section;
  };
}
