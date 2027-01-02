const lastChanges = new Map<string, Promise<void>>();

/**
 * Runs changes to the saved credentials of one source one after the other, so a token refresh cannot write back what
 * an edit or a delete just replaced.
 */
export async function withSourceCredentialsLock<T>(sourceId: string, change: () => Promise<T>): Promise<T> {
  const result = (lastChanges.get(sourceId) ?? Promise.resolve()).then(change);
  const settled = result.then(() => undefined, () => undefined);
  lastChanges.set(sourceId, settled);
  try {
    return await result;
  } finally {
    if (lastChanges.get(sourceId) === settled) lastChanges.delete(sourceId);
  }
}
