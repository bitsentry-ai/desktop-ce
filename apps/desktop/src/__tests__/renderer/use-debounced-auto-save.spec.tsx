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
function Form({ onReset, onDisable, ...props }: FormProps & { onReset?: () => void; onDisable?: () => void }) {
  const { cancel, schedule, status, error } = useDebouncedAutoSave(props);
  return (
    <div>
      <input aria-label="draft" defaultValue={props.value} onInput={(event) => schedule(event.currentTarget.value)} />
      {onReset && <button type="button" onClick={() => { cancel(); onReset(); }}>Reset</button>}
      {onDisable && <button type="button" onClick={() => { cancel(); onDisable(); }}>Disable autosave</button>}
      <button type="button" onClick={cancel}>Cancel save</button>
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

  it("saves the last edit with the latest handler after unmount", async () => {
    const onSave = vi.fn();
    const laterSave = vi.fn();
    const view = render(<Form value="initial" onSave={onSave} />);
    edit(view, "last edit");
    await advance(400);
    view.rerender(<Form value="last edit" onSave={laterSave} />);
    edit(view, "last edit");
    view.unmount();
    await advance(599);
    expect(onSave).not.toHaveBeenCalled();
    await advance(1);
    expect(onSave).not.toHaveBeenCalled();
    expect(laterSave.mock.calls).toEqual([["last edit"]]);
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

  it("uses the options from the last schedule call", async () => {
    const firstSave = vi.fn();
    const secondSave = vi.fn();
    const view = render(<Form value="initial" onSave={firstSave} delay={100} />);
    edit(view, "changed");
    await advance(40);
    view.rerender(<Form value="changed" onSave={secondSave} delay={100} />);
    edit(view, "changed again");
    await advance(99);
    expect(firstSave).not.toHaveBeenCalled();
    expect(secondSave).not.toHaveBeenCalled();
    await advance(1);
    expect(firstSave).not.toHaveBeenCalled();
    expect(secondSave).toHaveBeenCalledTimes(1);
    expect(secondSave).toHaveBeenCalledWith("changed again");
  });

  it("keeps the enabled and equality settings from the schedule call", async () => {
    const onSave = vi.fn();
    const view = render(<Form value="initial" onSave={onSave} delay={100} enabled />);
    edit(view, "changed");
    view.rerender(<Form value="changed" onSave={onSave} delay={100} enabled={false} />);
    await advance(100);
    expect(onSave).toHaveBeenCalledWith("changed");
    view.unmount();

    const enabledSave = vi.fn();
    const equalView = render(<Form value="initial" onSave={enabledSave} delay={100} isEqual={() => false} />);
    edit(equalView, "changed");
    equalView.rerender(<Form value="changed" onSave={enabledSave} delay={100} isEqual={() => true} />);
    await advance(100);
    expect(enabledSave).toHaveBeenCalledWith("changed");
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
    const reset = () => view.rerender(<Form value="hydrated" onSave={onSave} delay={25} />);
    const view = render(<Form value="initial" onSave={onSave} delay={25} onReset={reset} />);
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

  it("cancel from the disable handler stops a pending save", async () => {
    const onSave = vi.fn();
    const disable = () => view.rerender(<Form value="changed" onSave={onSave} delay={25} enabled={false} />);
    const view = render(<Form value="initial" onSave={onSave} delay={25} onDisable={disable} />);
    edit(view, "changed");
    fireEvent.click(view.getByRole("button", { name: "Disable autosave" }));
    expect(view.getByRole("status").textContent).toBe("idle");
    await advance(25);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("returns to idle when cancel is called during an in-flight save", async () => {
    let finish = () => {};
    const first = new Promise<void>((resolve) => { finish = resolve; });
    const onSave = vi.fn(() => first);
    const view = render(<Form value="initial" onSave={onSave} delay={10} />);
    edit(view, "changed");
    await advance(10);
    expect(view.getByRole("status").textContent).toBe("saving");
    fireEvent.click(view.getByRole("button", { name: "Cancel save" }));
    expect(view.getByRole("status").textContent).toBe("idle");
    await act(async () => { finish(); await first; });
    expect(view.getByRole("status").textContent).toBe("idle");
  });

  it("marks a new schedule pending after an error and recovers", async () => {
    const onSave = vi.fn()
      .mockRejectedValueOnce(new Error("save exploded"))
      .mockResolvedValueOnce(undefined);
    const view = render(<Form value="initial" onSave={onSave} delay={10} />);
    edit(view, "first");
    await advance(10);
    expect(view.getByRole("status").textContent).toBe("error");
    edit(view, "second");
    expect(view.getByRole("status").textContent).toBe("pending");
    await advance(10);
    expect(view.getByRole("status").textContent).toBe("saved");
    expect(onSave).toHaveBeenLastCalledWith("second");
  });

  it("stays usable when validation, equality and saving throw", async () => {
    const validate = vi.fn()
      .mockImplementationOnce(() => { throw new Error("validation exploded"); })
      .mockReturnValue(null);
    const onSave = vi.fn();
    const view = render(<Form value="initial" onSave={onSave} delay={10} validate={validate} />);
    edit(view, "first");
    expect(view.getByRole("status").textContent).toBe("error");
    expect(view.getByText("validation exploded")).toBeTruthy();
    edit(view, "second");
    await advance(10);
    expect(onSave).toHaveBeenCalledWith("second");
    view.unmount();

    const equalitySave = vi.fn()
      .mockImplementationOnce(() => { throw new Error("save exploded"); })
      .mockResolvedValueOnce(undefined);
    const isEqual = vi.fn()
      .mockImplementationOnce(() => { throw new Error("equality exploded"); })
      .mockReturnValue(false);
    const equalityView = render(<Form value="initial" onSave={equalitySave} delay={10} isEqual={isEqual} />);
    edit(equalityView, "first");
    await advance(10);
    expect(equalityView.getByRole("status").textContent).toBe("error");
    expect(equalityView.getByText("equality exploded")).toBeTruthy();
    edit(equalityView, "second");
    await advance(10);
    expect(equalitySave).toHaveBeenCalledWith("second");
    expect(equalityView.getByRole("status").textContent).toBe("error");
    edit(equalityView, "third");
    await advance(10);
    expect(equalitySave).toHaveBeenLastCalledWith("third");
    expect(equalityView.getByRole("status").textContent).toBe("saved");
  });
});
