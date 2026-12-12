export interface Run {
  argv: string[];
  stdout: string;
  stderr: string;
  exit: number;
}

export interface Compact {
  /** Compact text shown to the agent instead of the raw streams. */
  text: string;
  /** Compact stderr, for filters that read stderr; kept on its own stream. */
  stderr?: string;
  /** True when lines were dropped; the full output must then be stored. */
  lossy: boolean;
}

export interface Filter {
  name: string;
  /** When true the filter also consumes stderr and merges diagnostics into its output. */
  stderr: boolean;
  match(cmd: Command): boolean;
  /** Return null to pass the raw output through unchanged. */
  apply(run: Run, cmd: Command): Compact | null;
}

/** A command with wrapper programs (npx, python -m, uv run …) removed. */
export interface Command {
  program: string;
  args: string[];
  /** First non-option argument, e.g. the git or cargo subcommand. */
  sub: string | undefined;
  /** Arguments after the subcommand. */
  rest: string[];
}
