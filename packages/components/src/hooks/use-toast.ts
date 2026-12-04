import * as React from "react";

import type { ToastActionElement, ToastProps } from "@bitsentry-ce/components/ui/toast";

const TOAST_LIMIT = 4; // Keep the stack short to avoid covering the screen
const TOAST_REMOVE_DELAY = 800;

type ToasterToast = ToastProps & {
  id: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: ToastActionElement;
};

let count = 0;

function genId() {
  count = (count + 1) % Number.MAX_SAFE_INTEGER;
  return count.toString();
}

type Action =
  | {
      type: "ADD_TOAST";
      toast: ToasterToast;
    }
  | {
      type: "UPDATE_TOAST";
      toast: Partial<ToasterToast>;
    }
  | {
      type: "DISMISS_TOAST";
      toastId?: ToasterToast["id"];
    }
  | {
      type: "REMOVE_TOAST";
      toastId?: ToasterToast["id"];
    };

interface State {
  toasts: ToasterToast[];
}

const toastTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

const addToRemoveQueue = (toastId: string) => {
  if (toastTimeouts.has(toastId)) {
    return;
  }

  const timeout = setTimeout(() => {
    toastTimeouts.delete(toastId);
    dispatch({
      type: "REMOVE_TOAST",
      toastId,
    });
  }, TOAST_REMOVE_DELAY);

  toastTimeouts.set(toastId, timeout);
};

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case "ADD_TOAST":
      return {
        ...state,
        toasts: [action.toast, ...state.toasts].slice(0, TOAST_LIMIT),
      };

    case "UPDATE_TOAST":
      return {
        ...state,
        toasts: state.toasts.map((t) => {
          if (t.id === action.toast.id) {
            return { ...t, ...action.toast };
          }

          return t;
        }),
      };

    case "DISMISS_TOAST": {
      const { toastId } = action;

      // ! Side effects ! - This could be extracted into a dismissToast() action,
      // but I'll keep it here for simplicity
      if (toastId !== undefined) {
        addToRemoveQueue(toastId);
      } else {
        state.toasts.forEach((toast) => {
          addToRemoveQueue(toast.id);
        });
      }

      return {
        ...state,
        toasts: state.toasts.map((t) => {
          if (t.id === toastId || toastId === undefined) {
            return {
              ...t,
              open: false,
            };
          }

          return t;
        }),
      };
    }
    case "REMOVE_TOAST":
      if (action.toastId === undefined) {
        return {
          ...state,
          toasts: [],
        };
      }
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.toastId),
      };
  }
}

const listeners = new Set<() => void>();

let memoryState: State = { toasts: [] };

function dispatch(action: Action) {
  memoryState = reducer(memoryState, action);
  listeners.forEach((listener) => {
    listener();
  });
}

type Toast = Omit<ToasterToast, "id">;

function toast({ ...props }: Toast) {
  const id = genId();
  let duration = 15000;
  if (typeof props.duration === "number" && Number.isFinite(props.duration)) {
    duration = props.duration;
  }

  const update = (props: ToasterToast) =>
    { dispatch({
      type: "UPDATE_TOAST",
      toast: { ...props, id },
    }); };
  const dismiss = () => { dispatch({ type: "DISMISS_TOAST", toastId: id }); };

  dispatch({
    type: "ADD_TOAST",
    toast: {
      ...props,
      duration,
      id,
      open: true,
      onOpenChange: (open) => {
        if (!open) dismiss();
      },
    },
  });

  return {
    id,
    dismiss,
    update,
  };
}

/** Lets an app subscribe to mirror legacy toasts into another toaster. */
export function subscribeToToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Lets an app read the current state to mirror legacy toasts into another toaster. */
export function getToastSnapshot() {
  return memoryState;
}

function useToast() {
  const state = React.useSyncExternalStore(subscribeToToasts, getToastSnapshot, getToastSnapshot);

  return {
    ...state,
    toast,
    dismiss: (toastId?: string) => { dispatch({ type: "DISMISS_TOAST", toastId }); },
  };
}

export { useToast, toast };
