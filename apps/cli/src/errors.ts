/** Exit codes: scripts branch on these, so they never change meaning. */
export const EXIT = {
  ok: 0,
  /** Anything that went wrong that is not one of the others (a server error, a refused write, bad input to the server). */
  error: 1,
  /** The command line itself: unknown command or flag, missing argument, a confirmation that could not be asked. */
  usage: 2,
  /** No token, or the server refused it (401), or the token's user may not do this (403). */
  auth: 3,
  /** What the command names does not exist (or is not visible to this user). */
  notFound: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** An error the CLI reports as one line on stderr and turns into its exit code. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: ExitCode = EXIT.error,
    /** The server's request id, for the operator to find the request in the server log. */
    readonly requestId?: string,
    /** Further lines (field problems, candidates to pick from). */
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export const usageError = (message: string, details: string[] = []) => new CliError(message, EXIT.usage, undefined, details);
export const notFound = (message: string) => new CliError(message, EXIT.notFound);
