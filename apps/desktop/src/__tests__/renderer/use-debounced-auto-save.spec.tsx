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
  const { cancel, schedule, error } = useDebouncedAutoSave(props);
  return (
    <div>
      <input aria-label="draft" defaultValue={props.value} onInput={(event) => schedule(event.currentTarget.value)} />
      {onReset && <button type="button" onClick={() => { cancel(); onReset(); }}>Reset</button>}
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
  it("still saves the last edit when the form closes before the delay elapses", async () => {
    let saved = "initial";
    const view = render(<Form value="initial" onSave={(next) => { saved = next; }} />);
    edit(view, "last edit");
    view.unmount();
    await advance(600);
    expect(saved).toBe("last edit");
  });

  it("never saves a value that fails validation, and says why", async () => {
    let saved = "ok";
    const view = render(<Form value="ok" onSave={(next) => { saved = next; }} delay={50} validate={(next) => next === "" ? "Required" : null} />);
    edit(view, "");
    await advance(50);
    expect(view.getByText("Required")).toBeTruthy();
    expect(saved).toBe("ok");
  });

  it("keeps the newest edit when an older save finishes late", async () => {
    let saved = "";
    let finish = () => {};
    const slow = new Promise<void>((resolve) => { finish = resolve; });
    const save = async (next: string) => {
      if (next === "one") await slow;
      saved = next;
    };
    const view = render(<Form value="" onSave={save} delay={10} />);
    edit(view, "one");
    await advance(10);
    edit(view, "two");
    await advance(10);
    edit(view, "three");
    await advance(10);
    await act(async () => { finish(); await slow; });
    await advance(10);
    expect(saved).toBe("three");
  });

  it("does not save an edit that was dropped by a reset", async () => {
    let saved = "hydrated";
    const save = (next: string) => { saved = next; };
    const reset = () => view.rerender(<Form value="hydrated" onSave={save} delay={25} />);
    const view = render(<Form value="initial" onSave={save} delay={25} onReset={reset} />);
    edit(view, "obsolete");
    fireEvent.click(view.getByRole("button", { name: "Reset" }));
    await advance(25);
    expect(saved).toBe("hydrated");
    edit(view, "edited");
    await advance(25);
    expect(saved).toBe("edited");
  });

  it("shows a failed save and saves the next edit", async () => {
    let saved = "initial";
    const save = async (next: string) => {
      if (next === "first") throw new Error("save exploded");
      saved = next;
    };
    const view = render(<Form value="initial" onSave={save} delay={10} />);
    edit(view, "first");
    await advance(10);
    expect(view.getByText("save exploded")).toBeTruthy();
    edit(view, "second");
    await advance(10);
    expect(view.queryByText("save exploded")).toBeNull();
    expect(saved).toBe("second");
  });
});
