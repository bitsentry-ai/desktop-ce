import { ZodError } from "zod";

/** A readable reason. A refused value is named by its field, because a ZodError's own message is a JSON dump. */
export function getErrorMessage(
  error: unknown,
  fallback = 'Unknown error',
): string {
  if (error instanceof ZodError && error.issues[0] !== undefined) {
    const { message, path } = error.issues[0];
    return path.length === 0 ? message : `${path.join(".")}: ${message}`;
  }

  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== '') {
      return message;
    }
  }

  if (typeof error === 'string') {
    const message = error.trim();
    if (message !== '') {
      return message;
    }
  }

  return fallback;
}

export function getErrorStack(error: unknown): string | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  return error.stack;
}
