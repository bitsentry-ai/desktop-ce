/** Runs the tasks of one key one after another; a task that fails does not stop the next one. */
export function createKeyedLock(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const lastTasks = new Map<string, Promise<void>>();
  return (key, task) => {
    const run = (lastTasks.get(key) ?? Promise.resolve()).then(task);
    const forget = (): void => { if (lastTasks.get(key) === settled) lastTasks.delete(key); };
    const settled: Promise<void> = run.then(forget, forget);
    lastTasks.set(key, settled);
    return run;
  };
}
