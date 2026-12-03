// @vitest-environment jsdom

import { render, fireEvent, act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDebouncedAutoSave } from "@bitsentry-ce/components/hooks/useDebouncedAutoSave";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
});

type FormProps = Parameters<typeof useDebouncedAutoSave<string>>[0];
function Form({ onReset, ...props }: FormProps & { onReset?: () => void }) {
  const { cancel, schedule, status, error } = useDebouncedAutoSave(props);
  return (
    <div>
      <input aria-label="draft" defaultValue={props.value} onInput={(event) => schedule(event.currentTarget.value)} />
      {onReset && <button type="button" onClick={() => { cancel(); onReset(); }}>Reset</button>}
      <output>{status}</output>
      <span>{error}</span>
    </div>
  );
}

function edit(view: ReturnType<typeof render>, value: string) {
  fireEvent.input(view.getByRole("textbox"), { target: { value } });
}

async function advance(time: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(time); });
}

describe("useDebouncedAutoSave", () => {
  it("debounces saves until the delay elapses", async () => {
    const onSave = vi.fn();
    const view = render(<Form value="initial" onSave={onSave} delay={100} />);
    edit(view, "changed");
    await advance(99);
    expect(onSave).not.toHaveBeenCalled();
    await advance(1);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("changed");
  });

  it("reschedules on the next edit", async () => {
    const onSave = vi.fn();
    const view = render(<Form value="" onSave={onSave} delay={100} />);
    edit(view, "one");
    await advance(80);
    edit(view, "two");
    await advance(99);
    expect(onSave).not.toHaveBeenCalled();
    await advance(1);
    expect(onSave.mock.calls).toEqual([["two"]]);
  });

  it("saves the last edit with its original handler after unmount", async () => {
    const onSave = vi.fn();
    const laterSave = vi.fn();
    const view = render(<Form value="initial" onSave={onSave} />);
    edit(view, "last edit");
    await advance(400);
    view.rerender(<Form value="last edit" onSave={laterSave} />);
    view.unmount();
    await advance(199);
    expect(onSave).not.toHaveBeenCalled();
    await advance(1);
    expect(onSave.mock.calls).toEqual([["last edit"]]);
    expect(laterSave).not.toHaveBeenCalled();
  });

  it("blocks saves and exposes validation errors", async () => {
    const onSave = vi.fn();
    const view = render(<Form value="ok" onSave={onSave} delay={50} validate={(next) => next === "" ? "Required" : null} />);
    edit(view, "");
    expect(view.getByRole("status").textContent).toBe("error");
    expect(view.getByText("Required")).toBeTruthy();
    await advance(50);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("keeps the edit handler without restarting the pending timer on a rerender", async () => {
    const firstSave = vi.fn();
    const secondSave = vi.fn();
    const view = render(<Form value="initial" onSave={firstSave} delay={100} />);
    edit(view, "changed");
    await advance(40);
    view.rerender(<Form value="changed" onSave={secondSave} delay={100} />);
    await advance(60);
    expect(firstSave).toHaveBeenCalledTimes(1);
    expect(firstSave).toHaveBeenCalledWith("changed");
    expect(secondSave).not.toHaveBeenCalled();
    edit(view, "later");
    await advance(100);
    expect(secondSave).toHaveBeenCalledWith("later");
  });

  it("saves only the latest pending edit after an in-flight save", async () => {
    let finish = () => {};
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const onSave = vi.fn((next: string) => next === "one" ? first : Promise.resolve());
    const view = render(<Form value="" onSave={onSave} delay={10} />);
    edit(view, "one");
    await advance(10);
    edit(view, "two");
    await advance(10);
    edit(view, "three");
    await advance(10);
    expect(onSave.mock.calls).toEqual([["one"]]);
    await act(async () => { finish(); await first; });
    expect(onSave.mock.calls).toEqual([["one"], ["three"]]);
  });

  it("reports failed saves as errors", async () => {
    const onSave = vi.fn(() => Promise.reject(new Error("save exploded")));
    const view = render(<Form value="initial" onSave={onSave} delay={10} />);
    edit(view, "changed");
    await advance(10);
    expect(view.getByRole("status").textContent).toBe("error");
    expect(view.getByText("save exploded")).toBeTruthy();
  });

  it("cancels an obsolete edit on reset and treats the new baseline as saved", async () => {
    const onSave = vi.fn();
    const reset = () => view.rerender(<Form value="hydrated" baselineKey={1} onSave={onSave} delay={25} />);
    const view = render(<Form value="initial" baselineKey={0} onSave={onSave} delay={25} onReset={reset} />);
    edit(view, "obsolete");
    fireEvent.click(view.getByRole("button", { name: "Reset" }));
    await advance(25);
    expect(onSave).not.toHaveBeenCalled();
    edit(view, "hydrated");
    await advance(25);
    expect(onSave).not.toHaveBeenCalled();
    edit(view, "edited");
    await advance(25);
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith("edited");
  });
});
