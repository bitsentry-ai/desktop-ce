import { useCallback, useState } from "react";
import { useNow } from "./useNow";

/** Shows the copy confirmation until its deadline, including when a second copy extends it. */
export function useCopyFeedback(duration: number) {
  const [until, setUntil] = useState<number | null>(null);
  const now = useNow(until === null ? null : duration, until);
  const copied = until !== null && now < until;
  if (until !== null && !copied) setUntil(null);
  const confirmCopy = useCallback(() => { setUntil(Date.now() + duration); }, [duration]);
  return { copied, confirmCopy };
}
