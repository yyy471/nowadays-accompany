import type { IncomingMessage, ServerResponse } from "node:http";

export function abortSignalFor(
  request: IncomingMessage,
  response: ServerResponse,
): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  request.once("aborted", abort);
  response.once("close", abort);
  return controller.signal;
}
