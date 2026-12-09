/**
 * An error with an HTTP status and a client-safe message. Thrown from services and route
 * handlers; `app.onError` turns it into `{ error, ...details }` with the given status.
 */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429 | 500 | 502 | 504,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'ApiError';
  }
}
