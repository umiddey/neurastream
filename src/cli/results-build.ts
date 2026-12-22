// The owner page's Results build, run as its own process by spawnResultsBuild (src/cli/workspace.ts):
// it parses months of sessions (over a minute, GBs of memory), which froze the page when the server
// did it itself (I-20261030-121). Writes the numbers to resultsCachePath(); the page only reads them.

import { writeAtomicSync } from "../core/file-lock.ts";
import { getAdapter } from "../adapters/index.ts";
import { nowSec } from "../core/clock.ts";
import { loadConfig } from "../core/config.ts";
import { computeResults, resultsCachePath } from "../core/owner-ui.ts";

const cfg = loadConfig();
const at = nowSec();
const adapter = getAdapter(cfg);
const data = computeResults(cfg, adapter.runSource(cfg), at, adapter.scoreTraces(cfg));
const path = resultsCachePath(cfg.paths);
writeAtomicSync(path, JSON.stringify({ at, data }));
