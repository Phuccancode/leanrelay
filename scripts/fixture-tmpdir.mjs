import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// macOS aliases /tmp and /var. Fixture homes must pass the CLI's real-path check.
process.env.TMPDIR = realpathSync(tmpdir());
