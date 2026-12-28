// Filter registry. A command is recognized only by its program and
// subcommand; output content can still make a filter decline (return null),
// in which case the raw bytes pass through unchanged.
import type { Command, Filter } from "./types.js";
import { testFilter } from "./tests.js";
import { gitFilter, gitRemoteFilter } from "./git.js";
import { buildFilter } from "./build.js";
import { dockerBuildFilter } from "./docker-build.js";
import { searchFilter } from "./search.js";
import { dataFilter } from "./data.js";

export type { Command, Filter, Run, Compact } from "./types.js";

const FILTERS: Filter[] = [
  testFilter,
  gitFilter,
  gitRemoteFilter,
  searchFilter,
  buildFilter,
  dockerBuildFilter,
  dataFilter,
];

// Options of wrapper programs that take a value.
const VALUE_OPTIONS: Record<string, Set<string>> = {
  git: new Set([
    "-C",
    "-c",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--exec-path",
  ]),
  cargo: new Set([
    "--manifest-path",
    "--config",
    "-Z",
    "--color",
    "--target-dir",
  ]),
  npm: new Set(["--prefix", "-w", "--workspace"]),
  pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
  yarn: new Set(["--cwd"]),
  go: new Set(["-C"]),
  make: new Set(["-C", "-f", "--file", "--directory", "-j", "--jobs"]),
  docker: new Set([
    "--context",
    "-H",
    "--host",
    "--config",
    "-l",
    "--log-level",
  ]),
  kubectl: new Set([
    "-n",
    "--namespace",
    "--context",
    "--kubeconfig",
    "-o",
    "--output",
    "-l",
    "--selector",
  ]),
};

function base(program: string) {
  return (program.split("/").at(-1) ?? program).replace(
    /\.(?:exe|cmd|bat)$/i,
    "",
  );
}

/** Remove wrapper programs such as npx, python -m, uv run or poetry run. */
export function parseCommand(argv: string[]): Command {
  let args = [...argv];
  let program = base(args.shift() ?? "");
  for (let guard = 0; guard < 4; guard++) {
    if (
      program === "npx" ||
      program === "bunx" ||
      (program === "pnpm" && args[0] === "exec") ||
      (program === "pnpm" && args[0] === "dlx")
    ) {
      if (program === "pnpm") args.shift();
      while (args[0]?.startsWith("-")) args.shift();
      program = base(args.shift() ?? "");
    } else if (/^python(?:\d(?:\.\d+)?)?$/.test(program) && args[0] === "-m") {
      args.shift();
      program = base(args.shift() ?? "");
    } else if (
      (program === "uv" ||
        program === "poetry" ||
        program === "pipenv" ||
        program === "hatch") &&
      args[0] === "run"
    ) {
      args.shift();
      while (args[0]?.startsWith("-")) args.shift();
      program = base(args.shift() ?? "");
    } else break;
  }
  const values = VALUE_OPTIONS[program] ?? new Set<string>();
  let i = 0;
  while (i < args.length && args[i].startsWith("-") && args[i] !== "--") {
    i += values.has(args[i]) ? 2 : 1;
  }
  return { program, args, sub: args[i], rest: args.slice(i + 1) };
}

export function select(argv: string[]) {
  const cmd = parseCommand(argv);
  const filter = FILTERS.find((f) => f.match(cmd));
  return filter ? { filter, cmd } : null;
}
