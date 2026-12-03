// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useNow } from "@bitsentry-ce/components/hooks/useNow";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("shares one clock timer and wakes each subscriber at its deadline", () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const slow = renderHook(() => useNow(1000));
  const fast = renderHook(() => useNow(100, 1025));
  expect(vi.getTimerCount()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(25);
  });
  expect(fast.result.current).toBeGreaterThan(1025);
  expect(slow.result.current).toBe(1000);
  fast.unmount();
  expect(vi.getTimerCount()).toBe(1);
  act(() => {
    vi.advanceTimersByTime(975);
  });
  expect(slow.result.current).toBe(2000);
  slow.unmount();
  expect(vi.getTimerCount()).toBe(0);
});
