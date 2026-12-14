import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const TEMPLATE = join(import.meta.dir, "..", "templates", "machine-guard.sh");

// A full `bun test` must leave nothing under os.tmpdir() (plan 20261029_1530 P3).
const DIRS: string[] = [];
afterAll(() => {
	for (const d of DIRS) rmSync(d, { recursive: true, force: true });
});

test.skipIf(process.platform !== "darwin")("machine-guard snapshot runs on macOS with empty stderr", () => {
  const dir = mkdtempSync(join(tmpdir(), "mg-darwin-"));
  DIRS.push(dir);
  const heavy = join(dir, "heavy-run");
  writeFileSync(heavy, "#!/usr/bin/env bash\necho 'idle'\n");
  chmodSync(heavy, 0o755);
  const owner = join(dir, "owner");
  writeFileSync(owner, "");
  mkdirSync(join(dir, "home"));
  const r = spawnSync("bash", [TEMPLATE], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      CORES: "10",
      DISK_PATH: join(dir, "home"),
      HEAVY_RUN: heavy,
      HEAVY_LOCK: join(dir, "lock"),
      HEAVY_OWNER: owner,
      HEAVY_IDLE_STATE: join(dir, "idle-state"),
      HEAVY_STATUS: process.execPath,
      HEAVY_MAIN: join(import.meta.dir, "..", "src", "cli", "main.ts"),
    },
  });
  expect(r.stderr).toBe("");
  expect(r.stdout).toMatch(/load=\d+\.\d+ \d+\.\d+ \d+\.\d+ cores=10 avail=\d+MB swapfree=\d+MB home_free=\d+G/);
});

test.skipIf(process.platform !== "darwin")("machine-guard heavy-lock line runs heavy-run status through main.ts, with no HEAVY_RUN path", () => {
  const dir = mkdtempSync(join(tmpdir(), "mg-darwin-heavy-"));
  DIRS.push(dir);
  const owner = join(dir, "owner");
  writeFileSync(owner, "");
  mkdirSync(join(dir, "home"));
  const r = spawnSync("bash", [TEMPLATE], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      CORES: "10",
      DISK_PATH: join(dir, "home"),
      HEAVY_LOCK: join(dir, "lock"),
      HEAVY_OWNER: owner,
      HEAVY_IDLE_STATE: join(dir, "idle-state"),
      HEAVY_STATUS: process.execPath,
      HEAVY_MAIN: join(import.meta.dir, "..", "src", "cli", "main.ts"),
    },
  });
  expect(r.stdout + r.stderr).not.toMatch(/heavy-run\.sh|No such file/);
  expect(r.stdout).toMatch(/heavy-lock: /);
});

function makeGuardSandbox(statusScript: string, ownerText = "", idleStateText = "123 0 0\n") {
  const dir = mkdtempSync(join(tmpdir(), "mg-portable-"));
  DIRS.push(dir);
  const home = join(dir, "home");
  mkdirSync(home);
  const owner = join(dir, "owner");
  writeFileSync(owner, ownerText);
  const idleState = join(dir, "idle-state");
  if (idleStateText) writeFileSync(idleState, idleStateText);
  const statusBin = join(dir, "status-stub");
  writeFileSync(statusBin, statusScript);
  chmodSync(statusBin, 0o755);
  return {
    dir,
    idleState,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      CORES: "4",
      LOAD_MAX: "9999",
      AVAIL_MIN_MB: "0",
      DISK_MIN_GB: "0",
      TMP_MAX_MB: "999999",
      WORK_ROOT: home,
      DISK_PATH: home,
      HEAVY_LOCK: join(dir, "lock"),
      HEAVY_OWNER: owner,
      HEAVY_IDLE_STATE: idleState,
      HEAVY_STATUS: statusBin,
      HEAVY_MAIN: "unused",
    },
  };
}

test("portable: machine-guard treats CI-only status as non-local, clears stale idle state, and keeps unknown vs local holder alerts", () => {
  // 1) CI-only with empty/stale owner must not produce empty-owner/dead/HUNG warnings, and clears stale idle state.
  const ci = makeGuardSandbox("#!/bin/sh\necho 'busy: CI job 123 | https://gitlab.example/jobs/123'\n");
  const rCi = spawnSync("bash", [TEMPLATE], { cwd: ci.dir, encoding: "utf8", env: ci.env });
  expect(rCi.status).toBe(0);
  expect(rCi.stdout).toContain("heavy-lock: busy: CI job 123 | https://gitlab.example/jobs/123");
  expect(rCi.stdout).not.toMatch(/empty|dead|HUNG/);
  expect(existsSync(ci.idleState)).toBe(false);

  // 2) Unknown probe status alerts as probe unknown, never local empty-owner/dead/HUNG.
  const unk = makeGuardSandbox("#!/bin/sh\necho 'CI probe failed: no identity' >&2\nexit 1\n");
  const rUnk = spawnSync("bash", [TEMPLATE], { cwd: unk.dir, encoding: "utf8", env: unk.env });
  expect(rUnk.status).toBe(1);
  expect(rUnk.stdout).toContain("ALERT: heavy-lock CI probe unknown: CI probe failed: no identity");
  expect(rUnk.stdout).not.toMatch(/empty|dead|HUNG/);

  // 3) Real local holder diagnosis survives.
  const local = makeGuardSandbox(
    "#!/bin/sh\necho 'busy: sol | work | since 2026-12-14 12:00:00 | pid 999999'\n",
    "sol | work | since 2026-12-14 12:00:00 | pid 999999\n",
    "",
  );
  const rLocal = spawnSync("bash", [TEMPLATE], { cwd: local.dir, encoding: "utf8", env: local.env });
  expect(rLocal.status).toBe(1);
  expect(rLocal.stdout).toContain("ALERT: heavy-lock owner pid 999999 is dead:");

  // 4) --watch observes transition from CI-only (ok) to unknown (alert) with fresh status each snapshot.
  const countFile = join(ci.dir, "watch-count");
  writeFileSync(countFile, "0");
  const watchStatus = join(ci.dir, "watch-status");
  writeFileSync(
    watchStatus,
    `#!/bin/sh
n=$(cat ${JSON.stringify(countFile)})
n=$((n + 1))
printf '%s' "$n" > ${JSON.stringify(countFile)}
if [ "$n" -le 2 ]; then
  echo 'busy: CI job 123 | https://gitlab.example/jobs/123'
  exit 0
fi
echo 'CI probe failed: lost identity' >&2
exit 1
`,
  );
  chmodSync(watchStatus, 0o755);
  const rWatch = spawnSync("bash", [TEMPLATE, "--watch"], {
    cwd: ci.dir,
    encoding: "utf8",
    env: { ...ci.env, HEAVY_STATUS: watchStatus, WATCH_SEC: "0", WATCH_STREAK: "1" },
  });
  expect(rWatch.status).toBe(1);
  expect(Number(readFileSync(countFile, "utf8"))).toBeGreaterThanOrEqual(3);
  expect(rWatch.stdout).toContain("ALERT: heavy-lock CI probe unknown: CI probe failed: lost identity");
});
