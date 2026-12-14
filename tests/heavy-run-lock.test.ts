import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
// NS_HEAVY_RUN_MODULE runs the heavy-run cases against another copy of heavy-run.ts (the fail-before run uses HEAD's).
const HEAVY_MODULE = process.env.NS_HEAVY_RUN_MODULE ?? join(ROOT, "src", "core", "heavy-run.ts");
const TMP_SNAPSHOT_MODULE = join(ROOT, "src", "core", "tmp-snapshot.ts");
const HOME = "/tmp/neurastream-home-p3";
// A full `bun test` must leave nothing under os.tmpdir() (plan 20261029_1530 P3): every sandbox
// dir and the fixed HOME above go away when the file's tests are done.
const DIRS: string[] = [];
afterAll(() => {
	for (const d of [...DIRS, HOME]) rmSync(d, { recursive: true, force: true });
});

type Env = Record<string, string | undefined>;
interface Sandbox {
  dir: string;
  driver: string;
  env: Env;
}

// A PATH with only sh, date and sleep: the PATH of a Mac without util-linux flock.
function sandbox(): Sandbox {
  mkdirSync(HOME, { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "heavy-lock-"));
  DIRS.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const name of ["sh", "date", "sleep"]) {
    const real = Bun.which(name);
    if (!real) throw new Error(`test needs ${name} on PATH`);
    symlinkSync(real, join(bin, name));
  }
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho '1 sh'\n");
  chmodSync(join(bin, "ps"), 0o755);
  const cfgFile = join(dir, "cfg.json");
  writeFileSync(
    cfgFile,
    JSON.stringify({
      paths: {
        heavy_lock: join(dir, "heavy.lock"),
        heavy_owner: join(dir, "heavy.owner"),
        heavy_log: join(dir, "heavy.log"),
      },
    }),
  );
  const driver = join(dir, "driver.ts");
  writeFileSync(
    driver,
    `import { readFileSync } from "node:fs";
import { heavyRun } from ${JSON.stringify(HEAVY_MODULE)};
const cfg = JSON.parse(readFileSync(${JSON.stringify(cfgFile)}, "utf8"));
process.exit(heavyRun(process.argv.slice(2), cfg));
`,
  );
  return { dir, driver, env: { ...process.env, HOME, PATH: bin } };
}

async function runHeavy(s: Sandbox, who: string, what: string, cmd: string[]) {
  const p = Bun.spawn([process.execPath, s.driver, who, what, "--", ...cmd], {
    env: s.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
}

function statusOf(s: Sandbox): string {
  const r = Bun.spawnSync([process.execPath, s.driver, "--status"], { env: s.env, stdout: "pipe", stderr: "pipe" });
  return r.stdout.toString();
}

async function readUntil(stream: ReadableStream<Uint8Array>, marker: string): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes(marker)) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value);
  }
  reader.releaseLock();
}

test("(1) two heavy-runs started together never overlap", async () => {
  const s = sandbox();
  const stamps = join(s.dir, "stamps");
  const script = 'echo "start $0" >> "$1"; sleep 1; echo "end $0" >> "$1"';
  const [a, b] = await Promise.all([
    runHeavy(s, "A", "work", ["sh", "-c", script, "A", stamps]),
    runHeavy(s, "B", "work", ["sh", "-c", script, "B", stamps]),
  ]);
  expect(a.code).toBe(0);
  expect(b.code).toBe(0);
  const lines = existsSync(stamps) ? readFileSync(stamps, "utf8").trim().split("\n") : [];
  expect(lines.length).toBe(4);
  expect(lines[1]).toBe(lines[0]!.replace("start", "end"));
  expect(lines[3]).toBe(lines[2]!.replace("start", "end"));
});

test("(2) while a run holds the lock, --status prints busy with the owner line; after it ends, free", async () => {
  const s = sandbox();
  const holder = Bun.spawn([process.execPath, s.driver, "A", "work", "--", "sh", "-c", "echo READY; read x"], {
    env: s.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await readUntil(holder.stdout, "READY");
  const busy = statusOf(s);
  holder.stdin.end();
  await holder.exited;
  expect(busy).toMatch(/^busy: A \| work \| since .* \| pid \d+\n$/);
  expect(statusOf(s)).toBe("free\n");
});

test("(3) works with a PATH that has no flock", async () => {
  const s = sandbox();
  expect(Bun.which("flock", { PATH: s.env.PATH })).toBeNull();
  const stamps = join(s.dir, "stamps");
  const r = await runHeavy(s, "C", "solo", ["sh", "-c", 'echo ran >> "$1"', "x", stamps]);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  expect(readFileSync(stamps, "utf8")).toBe("ran\n");
  expect(statusOf(s)).toBe("free\n");
});

test("(4) tmp-snapshot started twice at once prints 'snapshot already running' exactly once", async () => {
  const s = sandbox();
  // Shims: the snapshot's rsync holds the lock for a second; ionice is absent on macOS, so it is shimmed too.
  const shims = join(s.dir, "shims");
  mkdirSync(shims);
  writeFileSync(join(shims, "rsync"), "#!/bin/sh\nsleep 1\n");
  writeFileSync(join(shims, "ionice"), '#!/bin/sh\nwhile [ "${1#-}" != "$1" ]; do shift; done\nexec "$@"\n');
  chmodSync(join(shims, "rsync"), 0o755);
  chmodSync(join(shims, "ionice"), 0o755);
  const driver = join(s.dir, "snap-driver.ts");
  writeFileSync(
    driver,
    `import { tmpSnapshot } from ${JSON.stringify(TMP_SNAPSHOT_MODULE)};
process.exit(tmpSnapshot([], {
  paths: { snapshot_lock: ${JSON.stringify(join(s.dir, "snap.lock"))} },
  snapshot: { tmp_dest: ${JSON.stringify(join(s.dir, "snap"))}, git_repo: "", git_backup: "", excludes: ["*"] },
}));
`,
  );
  const env = { ...process.env, HOME, PATH: `${shims}:${process.env.PATH ?? ""}` };
  const run = async () => {
    const p = Bun.spawn([process.execPath, driver], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, text: out + err };
  };
  const [a, b] = await Promise.all([run(), run()]);
  expect(a.code).toBe(0);
  expect(b.code).toBe(0);
  const count = (a.text + b.text).split("snapshot already running").length - 1;
  expect(count).toBe(1);
});

test("(5) machine-guard does not alert busy on a free lock when heavy_path is missing", async () => {
  const s = sandbox();
  const home = `/tmp/neurastream-home-p3-guard-${Date.now()}`;
  mkdirSync(home, { recursive: true });
  DIRS.push(home);
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src/cli/main.ts"), "machine-guard"], {
    env: { ...process.env, HOME: home, PATH: `${join(s.dir, "bin")}:${process.env.PATH ?? ""}` },
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = r.stdout.toString() + r.stderr.toString();
  expect(text).not.toContain("heavy-lock busy");
});

test("(6) P8: timeout exits 124 with END … timeout; command exit 1 stays 1", async () => {
  const s = sandbox();
  const timeoutDriver = join(s.dir, "timeout-driver.ts");
  const cfgFile = join(s.dir, "cfg.json");
  writeFileSync(
    timeoutDriver,
    `import { readFileSync } from "node:fs";
import { heavyRun } from ${JSON.stringify(HEAVY_MODULE)};
const cfg = JSON.parse(readFileSync(${JSON.stringify(cfgFile)}, "utf8"));
const timeout = Number(process.argv[2]);
process.exit(heavyRun(process.argv.slice(3), cfg, { timeout }));
`,
  );
  const runWithTimeout = async (timeout: number, who: string, what: string, cmd: string[]) => {
    const p = Bun.spawn([process.execPath, timeoutDriver, String(timeout), who, what, "--", ...cmd], {
      env: s.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return await p.exited;
  };

  expect(await runWithTimeout(50, "D", "slow", ["sleep", "5"])).toBe(124);
  expect(await runWithTimeout(5000, "E", "fail", ["sh", "-c", "exit 1"])).toBe(1);

  const log = readFileSync(join(s.dir, "heavy.log"), "utf8");
  expect(log).toMatch(/END\s+D \| slow \| timeout\n/);
  expect(log).toMatch(/END\s+E \| fail \| exit 1\n/);
  expect(statusOf(s)).toBe("free\n");
});

interface CiSandboxOpts {
  psOut?: string;
  lsofOut?: string;
  contextHosts?: Record<string, string>;
  initialRows?: string;
}

function ciSandbox(opts: CiSandboxOpts = {}) {
  const s = sandbox();
  const bin = join(s.dir, "bin");
  const jobsFile = join(s.dir, "ci-jobs.txt");
  const probesFile = join(s.dir, "ci-probes.txt");
  const runnerSock = join(s.dir, "runner.sock");
  const altSock = join(s.dir, "alt.sock");
  writeFileSync(runnerSock, "");
  writeFileSync(altSock, "");
  writeFileSync(jobsFile, opts.initialRows ?? "");
  writeFileSync(probesFile, "");

  const psBody = opts.psOut ?? "101 gitlab-runner\n";
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(psBody)}\n`);
  chmodSync(join(bin, "ps"), 0o755);

  const lsofBody = opts.lsofOut ?? `p101\nn${runnerSock}\n`;
  writeFileSync(join(bin, "lsof"), `#!/bin/sh\nprintf '%s' ${JSON.stringify(lsofBody)}\n`);
  chmodSync(join(bin, "lsof"), 0o755);

  const ctxMap = opts.contextHosts ?? { default: `unix://${runnerSock}` };
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
host=""
if [ "$1" = "-H" ]; then
  host="$2"
  shift 2
fi
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then
  ctx="default"
  if [ "$3" != "--format" ] && [ -n "$3" ]; then ctx="$3"; fi
  case "$ctx" in
${Object.entries(ctxMap)
  .map(([k, v]) => `    ${JSON.stringify(k)}) printf '%s\\n' ${JSON.stringify(v)}; exit 0 ;;`)
  .join("\n")}
    *) echo "context $ctx not found" >&2; exit 1 ;;
  esac
fi
if [ "$1" = "ps" ]; then
  echo "$host" >> ${JSON.stringify(probesFile)}
  if [ "$host" = ${JSON.stringify(`unix://${altSock}`)} ]; then
    exit 0
  fi
  cat ${JSON.stringify(jobsFile)}
  exit 0
fi
exit 1
`,
  );
  chmodSync(join(bin, "docker"), 0o755);

  const statusWithCode = (extraEnv: Env = {}) => {
    const r = Bun.spawnSync([process.execPath, s.driver, "--status"], {
      env: { ...s.env, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

  const runWithEnv = async (who: string, what: string, cmd: string[], extraEnv: Env = {}) => {
    const p = Bun.spawn([process.execPath, s.driver, who, what, "--", ...cmd], {
      env: { ...s.env, ...extraEnv },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, stdout, stderr };
  };

  return { ...s, jobsFile, probesFile, runnerSock, altSock, statusWithCode, runWithEnv };
}

test("(6) active CI blocks heavy-run and --status names the job; release admits once with exit code and logs", async () => {
  const s = ciSandbox({
    initialRows: "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n",
  });
  const st = s.statusWithCode();
  expect(st.code).toBe(0);
  expect(st.stdout).toBe("busy: CI job 18948423980 | https://gitlab.example/jobs/18948423980\n");

  const marker = join(s.dir, "ran.marker");
  const child = Bun.spawn(
    [process.execPath, s.driver, "sol", "ci-test", "--", "sh", "-c", `echo ran > "${marker}"; exit 7`],
    { env: s.env, stdout: "pipe", stderr: "pipe" },
  );
  try {
    let seen = "";
    const reader = child.stderr.getReader();
    const dec = new TextDecoder();
    while (!seen.includes("busy: CI job 18948423980")) {
      const { value, done } = await reader.read();
      if (done) break;
      seen += dec.decode(value);
    }
    reader.releaseLock();
    expect(seen).toContain("[heavy-run] waiting — busy: CI job 18948423980 | https://gitlab.example/jobs/18948423980");
    expect(existsSync(marker)).toBe(false);
    const logDuring = existsSync(join(s.dir, "heavy.log")) ? readFileSync(join(s.dir, "heavy.log"), "utf8") : "";
    expect(logDuring).not.toContain("START");

    // Lock is released while waiting on CI.
    expect(s.statusWithCode().stdout).toBe("busy: CI job 18948423980 | https://gitlab.example/jobs/18948423980\n");

    writeFileSync(s.jobsFile, "");
    const code = await child.exited;
    expect(code).toBe(7);
    expect(readFileSync(marker, "utf8")).toBe("ran\n");
    const logAfter = readFileSync(join(s.dir, "heavy.log"), "utf8");
    expect(logAfter).toContain("START sol | ci-test");
    expect(logAfter).toContain("END   sol | ci-test | exit 7");
    expect(readFileSync(join(s.dir, "heavy.owner"), "utf8")).toBe("");
  } finally {
    try { child.kill(); } catch {}
  }
});

test("(7) DOCKER_HOST / DOCKER_CONTEXT pointing to empty alternate Unix daemon returns unknown/1 while CI runs on runner daemon", async () => {
  const s = ciSandbox({
    initialRows: "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n",
  });
  // Write alt context support into docker stub via contextHosts:
  const sCtx = ciSandbox({
    initialRows: "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n",
    contextHosts: {
      default: `unix://${join(s.dir, "unused.sock")}`,
      alt: `unix://${s.altSock}`,
    },
  });
  writeFileSync(join(sCtx.dir, "bin", "lsof"), `#!/bin/sh\nprintf 'p101\\nn%s\\n' ${JSON.stringify(sCtx.runnerSock)}\n`);

  for (const [label, target, extraEnv] of [
    ["DOCKER_HOST", s, { DOCKER_HOST: `unix://${s.altSock}` }],
    ["DOCKER_CONTEXT", sCtx, { DOCKER_CONTEXT: "alt" }],
  ] as const) {
    const st = target.statusWithCode(extraEnv);
    expect(st.code, `${label} --status exit`).toBe(1);
    expect(st.stdout, `${label} --status stdout`).not.toContain("free");
    expect(st.stderr, `${label} --status stderr`).not.toBe("");

    const marker = join(target.dir, `ran-${label}.marker`);
    const r = await target.runWithEnv("sol", `alt-${label}`, ["sh", "-c", `touch "${marker}"`], extraEnv);
    expect(r.code, `${label} run exit`).toBe(1);
    expect(existsSync(marker), `${label} marker`).toBe(false);
    const log = existsSync(join(target.dir, "heavy.log")) ? readFileSync(join(target.dir, "heavy.log"), "utf8") : "";
    expect(log, `${label} START`).not.toContain("START");
  }
});
