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
  contextHosts?: Record<string, string>;
  defaultHost?: string;
  initialRows?: string;
}

function ciSandbox(opts: CiSandboxOpts = {}) {
  const s = sandbox();
  const bin = join(s.dir, "bin");
  const jobsFile = join(s.dir, "ci-jobs.txt");
  const probesFile = join(s.dir, "ci-probes.txt");
  const dockerCallsFile = join(s.dir, "docker-calls.txt");
  const runnerSock = join(s.dir, "runner.sock");
  const altSock = join(s.dir, "alt.sock");
  writeFileSync(runnerSock, "");
  writeFileSync(altSock, "");
  writeFileSync(jobsFile, opts.initialRows ?? "");
  writeFileSync(probesFile, "");
  writeFileSync(dockerCallsFile, "");

  const psBody = opts.psOut ?? "gitlab-runner\n";
  writeFileSync(join(bin, "ps"), `#!/bin/sh\nprintf '%b' ${JSON.stringify(psBody)}\n`);
  chmodSync(join(bin, "ps"), 0o755);

  const defaultEndpoint = opts.defaultHost ?? `unix://${runnerSock}`;
  const ctxMap: Record<string, string> = opts.contextHosts ?? { default: defaultEndpoint };
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "env:DH=\${DOCKER_HOST-<unset>}:DC=\${DOCKER_CONTEXT-<unset>}:args=$*" >> ${JSON.stringify(dockerCallsFile)}
host=""
if [ "$1" = "--host" ] || [ "$1" = "-H" ]; then
  host="$2"
  shift 2
fi
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then
  ctx=""
  if [ "$3" != "--format" ] && [ -n "$3" ]; then ctx="$3"; fi
  if [ -n "\${DOCKER_HOST+x}" ]; then printf 'unix://%s\\n' ${JSON.stringify(altSock)}; exit 0; fi
  if [ -n "\${DOCKER_CONTEXT+x}" ]; then ctx="$DOCKER_CONTEXT"; fi
  case "$ctx" in
${Object.entries(ctxMap)
  .map(([k, v]) => `    ${JSON.stringify(k)}) printf '%b' ${JSON.stringify(v.endsWith("\n") ? v : `${v}\n`)}; exit 0 ;;`)
  .join("\n")}
    *) echo "context $ctx not found" >&2; exit 1 ;;
  esac
fi
if [ "$1" = "ps" ]; then
  echo "$host" >> ${JSON.stringify(probesFile)}
  if [ -n "\${DOCKER_HOST+x}" ] || [ -n "\${DOCKER_CONTEXT+x}" ] || [ "$host" != ${JSON.stringify(`unix://${runnerSock}`)} ]; then
    exit 0
  fi
  while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < ${JSON.stringify(jobsFile)}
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

  return { ...s, jobsFile, probesFile, dockerCallsFile, runnerSock, altSock, statusWithCode, runWithEnv };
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

test("(7) caller DOCKER_HOST / DOCKER_CONTEXT overrides cannot redirect probe away from default daemon; workload keeps caller env", async () => {
  const sOv = ciSandbox({
    initialRows: "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n",
  });
  // Add alt and current contexts to sOv's docker stub.
  const bin = join(sOv.dir, "bin");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "env:DH=\${DOCKER_HOST-<unset>}:DC=\${DOCKER_CONTEXT-<unset>}:args=$*" >> ${JSON.stringify(sOv.dockerCallsFile)}
host=""
if [ "$1" = "--host" ] || [ "$1" = "-H" ]; then
  host="$2"
  shift 2
fi
if [ "$1" = "context" ] && [ "$2" = "inspect" ]; then
  ctx=""
  if [ "$3" != "--format" ] && [ -n "$3" ]; then ctx="$3"; fi
  if [ -n "\${DOCKER_HOST+x}" ]; then printf 'unix://%s\\n' ${JSON.stringify(sOv.altSock)}; exit 0; fi
  if [ -n "\${DOCKER_CONTEXT+x}" ]; then ctx="$DOCKER_CONTEXT"; fi
  case "$ctx" in
    default) printf 'unix://%s\\n' ${JSON.stringify(sOv.runnerSock)}; exit 0 ;;
    alt|current) printf 'unix://%s\\n' ${JSON.stringify(sOv.altSock)}; exit 0 ;;
    *) echo "context $ctx not found" >&2; exit 1 ;;
  esac
fi
if [ "$1" = "ps" ]; then
  echo "$host" >> ${JSON.stringify(sOv.probesFile)}
  if [ -n "\${DOCKER_HOST+x}" ] || [ -n "\${DOCKER_CONTEXT+x}" ] || [ "$host" != ${JSON.stringify(`unix://${sOv.runnerSock}`)} ]; then
    exit 0
  fi
  while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < ${JSON.stringify(sOv.jobsFile)}
  exit 0
fi
exit 1
`,
  );
  chmodSync(join(bin, "docker"), 0o755);

  const expectedBusy = "busy: CI job 18948423980 | https://gitlab.example/jobs/18948423980\n";
  const statusCases: Array<[string, Env]> = [
    ["DOCKER_HOST alt", { DOCKER_HOST: `unix://${sOv.altSock}` }],
    ["DOCKER_CONTEXT alt", { DOCKER_CONTEXT: "alt" }],
    ["both overrides", { DOCKER_HOST: `unix://${sOv.altSock}`, DOCKER_CONTEXT: "alt" }],
    ["changed current context", { DOCKER_CONTEXT: "current" }],
    ["invalid/remote overrides", { DOCKER_HOST: "tcp://127.0.0.1:2375", DOCKER_CONTEXT: "nonexistent" }],
    ["override equal to default", { DOCKER_HOST: `unix://${sOv.runnerSock}`, DOCKER_CONTEXT: "default" }],
  ];
  for (const [label, extraEnv] of statusCases) {
    const st = sOv.statusWithCode(extraEnv);
    expect(st.code, `${label} --status exit`).toBe(0);
    expect(st.stdout, `${label} --status stdout`).toBe(expectedBusy);
  }

  for (const [label, extraEnv] of [
    ["DOCKER_HOST", { DOCKER_HOST: `unix://${sOv.altSock}` }],
    ["DOCKER_CONTEXT", { DOCKER_CONTEXT: "alt" }],
    ["both", { DOCKER_HOST: `unix://${sOv.altSock}`, DOCKER_CONTEXT: "alt" }],
  ] as Array<[string, Env]>) {
    writeFileSync(sOv.jobsFile, "c111\t18948423980\thttps://gitlab.example/jobs/18948423980\n");
    writeFileSync(sOv.dockerCallsFile, "");
    writeFileSync(sOv.probesFile, "");
    const marker = join(sOv.dir, `ran-${label}.marker`);
    const child = Bun.spawn(
      [
        process.execPath,
        sOv.driver,
        "sol",
        `ov-${label}`,
        "--",
        "sh",
        "-c",
        `printf 'DH=%s;DC=%s\\n' "\${DOCKER_HOST-<unset>}" "\${DOCKER_CONTEXT-<unset>}" > "${marker}"`,
      ],
      { env: { ...sOv.env, ...extraEnv }, stdout: "pipe", stderr: "pipe" },
    );
    try {
      await readUntil(child.stderr, "busy: CI job 18948423980");
      expect(existsSync(marker), `${label} marker before release`).toBe(false);
      const logDuring = existsSync(join(sOv.dir, "heavy.log")) ? readFileSync(join(sOv.dir, "heavy.log"), "utf8") : "";
      expect(logDuring, `${label} START before release`).not.toContain(`START sol | ov-${label}`);
      // Lock remains acquirable while waiting.
      expect(sOv.statusWithCode(extraEnv)).toEqual({ code: 0, stdout: expectedBusy, stderr: "" });

      writeFileSync(sOv.jobsFile, "");
      expect(await child.exited, `${label} exit`).toBe(0);
      const got = readFileSync(marker, "utf8").trim();
      expect(got, `${label} workload env`).toBe(
        `DH=${extraEnv.DOCKER_HOST ?? "<unset>"};DC=${extraEnv.DOCKER_CONTEXT ?? "<unset>"}`,
      );
      const calls = readFileSync(sOv.dockerCallsFile, "utf8").trim().split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c).toContain("env:DH=<unset>:DC=<unset>:");
      }
      const probedHosts = readFileSync(sOv.probesFile, "utf8").trim().split("\n").filter(Boolean);
      expect(probedHosts.length).toBeGreaterThan(0);
      for (const h of probedHosts) {
        expect(h).toBe(`unix://${sOv.runnerSock}`);
      }
    } finally {
      try { child.kill(); } catch {}
    }
  }

  // Empty default output admits normally despite overrides.
  writeFileSync(sOv.jobsFile, "");
  expect(sOv.statusWithCode({ DOCKER_HOST: `unix://${sOv.altSock}`, DOCKER_CONTEXT: "alt" })).toEqual({
    code: 0,
    stdout: "free\n",
    stderr: "",
  });
  const rEmpty = await sOv.runWithEnv("sol", "empty-ov", ["sh", "-c", "echo ok"], {
    DOCKER_HOST: `unix://${sOv.altSock}`,
    DOCKER_CONTEXT: "alt",
  });
  expect(rEmpty.code).toBe(0);
  expect(rEmpty.stdout).toBe("ok\n");
}, 15_000);

test("(8) two CI jobs: ending one updates message without admitting; reordered rows do not spam; absent URL falls back to ID", async () => {
  const s = ciSandbox({
    initialRows: "c222\t2002\t\nc111\t1001\thttps://gitlab.example/jobs/1001\n",
  });
  const marker = join(s.dir, "two-jobs.marker");
  const child = Bun.spawn(
    [process.execPath, s.driver, "sol", "two-jobs", "--", "sh", "-c", `echo ok > "${marker}"`],
    { env: s.env, stdout: "pipe", stderr: "pipe" },
  );
  let seen = "";
  let closed = false;
  const reader = child.stderr.getReader();
  const dec = new TextDecoder();
  const pump = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        closed = true;
        break;
      }
      seen += dec.decode(value);
    }
  })();
  try {
    while (!closed && !seen.includes("busy: CI job 1001 | https://gitlab.example/jobs/1001; CI job 2002")) {
      await Bun.sleep(50);
    }
    expect(seen).toContain("busy: CI job 1001 | https://gitlab.example/jobs/1001; CI job 2002");
    const probesBefore = readFileSync(s.probesFile, "utf8").split("\n").filter(Boolean).length;
    // Reorder rows: should not emit duplicate waiting line on next probe.
    writeFileSync(s.jobsFile, "c111\t1001\thttps://gitlab.example/jobs/1001\nc222\t2002\t\n");
    while (readFileSync(s.probesFile, "utf8").split("\n").filter(Boolean).length <= probesBefore + 1) {
      await Bun.sleep(50);
    }
    expect(seen.split("busy: CI job 1001 | https://gitlab.example/jobs/1001; CI job 2002").length - 1).toBe(1);

    // End job 1001, keep job 2002 (no URL): updates message, still does not admit.
    writeFileSync(s.jobsFile, "c222\t2002\t\n");
    while (!seen.includes("[heavy-run] waiting — busy: CI job 2002\n")) {
      await Bun.sleep(50);
    }
    expect(existsSync(marker)).toBe(false);

    writeFileSync(s.jobsFile, "");
    expect(await child.exited).toBe(0);
    await pump;
    expect(existsSync(marker)).toBe(true);
  } finally {
    try { child.kill(); } catch {}
    reader.releaseLock();
  }
}, 15_000);

test("(9) no runner skips docker/lsof; two persistent runners without lsof use default-local Docker", async () => {
  const sNo = ciSandbox({ psOut: "my-gitlab-runner\n" });
  rmSync(join(sNo.dir, "bin", "docker"));
  expect(Bun.which("lsof", { PATH: sNo.env.PATH })).toBeNull();
  expect(sNo.statusWithCode()).toEqual({ code: 0, stdout: "free\n", stderr: "" });
  const rNo = await sNo.runWithEnv("sol", "no-runner", ["sh", "-c", "echo ok"]);
  expect(rNo.code).toBe(0);
  expect(rNo.stdout).toBe("ok\n");

  const sTwo = ciSandbox({
    psOut: "gitlab-runner\n/usr/bin/gitlab-runner\n",
    initialRows: "c111\t9001\thttps://gitlab.example/jobs/9001\n",
  });
  expect(Bun.which("lsof", { PATH: sTwo.env.PATH })).toBeNull();
  expect(sTwo.statusWithCode()).toEqual({
    code: 0,
    stdout: "busy: CI job 9001 | https://gitlab.example/jobs/9001\n",
    stderr: "",
  });
  writeFileSync(sTwo.jobsFile, "");
  expect(sTwo.statusWithCode()).toEqual({ code: 0, stdout: "free\n", stderr: "" });
  const rTwo = await sTwo.runWithEnv("sol", "two-runners-idle", ["sh", "-c", "echo ok"]);
  expect(rTwo.code).toBe(0);
  expect(rTwo.stdout).toBe("ok\n");
});

test("(10) runner + probe/endpoint/timeout/malformed failures return unknown/1 and never run", async () => {
  const cases: Array<{ name: string; setup: () => { s: ReturnType<typeof ciSandbox>; env?: Env } }> = [
    {
      name: "missing docker",
      setup: () => {
        const s = ciSandbox();
        rmSync(join(s.dir, "bin", "docker"));
        return { s };
      },
    },
    {
      name: "failing docker context inspect default",
      setup: () => ({ s: ciSandbox({ contextHosts: {} }) }),
    },
    {
      name: "empty default-context endpoint",
      setup: () => ({ s: ciSandbox({ contextHosts: { default: "" } }) }),
    },
    {
      name: "multi-line default-context endpoint",
      setup: () => {
        const s = ciSandbox();
        return { s: ciSandbox({ contextHosts: { default: `unix://${s.runnerSock}\nunix://${s.altSock}\n` } }) };
      },
    },
    {
      name: "non-Unix default-context endpoint tcp://",
      setup: () => ({ s: ciSandbox({ contextHosts: { default: "tcp://127.0.0.1:2375" } }) }),
    },
    {
      name: "relative Unix default-context endpoint",
      setup: () => ({ s: ciSandbox({ contextHosts: { default: "unix://relative.sock" } }) }),
    },
    {
      name: "failing docker ps",
      setup: () => {
        const s = ciSandbox();
        writeFileSync(
          join(s.dir, "bin", "docker"),
          `#!/bin/sh\nif [ "$1" = "context" ]; then printf 'unix://%s\\n' ${JSON.stringify(s.runnerSock)}; exit 0; fi\nexit 1\n`,
        );
        return { s };
      },
    },
    {
      name: "malformed docker ps output",
      setup: () => ({ s: ciSandbox({ initialRows: "garbage-no-tabs\n" }) }),
    },
    {
      name: "failed ps enumeration",
      setup: () => {
        const s = ciSandbox();
        writeFileSync(join(s.dir, "bin", "ps"), "#!/bin/sh\nexit 1\n");
        return { s };
      },
    },
    {
      name: "timeout (>2s)",
      setup: () => {
        const s = ciSandbox();
        writeFileSync(
          join(s.dir, "bin", "docker"),
          `#!/bin/sh\nif [ "$1" = "context" ]; then printf 'unix://%s\\n' ${JSON.stringify(s.runnerSock)}; exit 0; fi\nsleep 3\n`,
        );
        return { s };
      },
    },
  ];

  for (const c of cases) {
    const { s, env } = c.setup();
    const st = s.statusWithCode(env);
    expect(st.code, `${c.name} status code`).toBe(1);
    expect(st.stdout, `${c.name} status stdout`).not.toContain("free");
    expect(st.stderr, `${c.name} status stderr`).not.toBe("");

    const marker = join(s.dir, "never.marker");
    const r = await s.runWithEnv("sol", c.name, ["sh", "-c", `echo ok > "${marker}"`], env);
    expect(r.code, `${c.name} run code`).toBe(1);
    expect(existsSync(marker), `${c.name} marker`).toBe(false);
    if (c.name === "non-Unix default-context endpoint tcp://" || c.name === "relative Unix default-context endpoint") {
      expect(readFileSync(s.probesFile, "utf8")).toBe("");
    }
  }
}, 15_000);

test("(11) local holder + CI ordering, two CI waiters serialize, and canonical vs different-lock nesting", async () => {
  const s = ciSandbox({ initialRows: "c111\t3003\thttps://gitlab.example/jobs/3003\n" });
  // Local holder starts when CI is already active (testing re-entry / local-then-CI wait).
  // Use a separate no-runner holder env to acquire first, then waiter has CI active.
  const holderBin = join(s.dir, "holder-bin");
  mkdirSync(holderBin);
  for (const name of ["sh", "date", "sleep"]) symlinkSync(Bun.which(name)!, join(holderBin, name));
  writeFileSync(join(holderBin, "ps"), "#!/bin/sh\necho '1 sh'\n");
  chmodSync(join(holderBin, "ps"), 0o755);

  const holder = Bun.spawn([process.execPath, s.driver, "holder", "local", "--", "sh", "-c", "echo READY; read x"], {
    env: { ...s.env, PATH: holderBin },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await readUntil(holder.stdout, "READY");

  const waiter = Bun.spawn([process.execPath, s.driver, "waiter", "ci", "--", "sh", "-c", "echo WAITER_DONE"], {
    env: s.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await readUntil(waiter.stderr, "[heavy-run] waiting — busy: holder | local");
    holder.stdin.end();
    await holder.exited;

    await readUntil(waiter.stderr, "[heavy-run] waiting — busy: CI job 3003 | https://gitlab.example/jobs/3003");
    writeFileSync(s.jobsFile, "");
    expect(await waiter.exited).toBe(0);
  } finally {
    try { holder.kill(); } catch {}
    try { waiter.kill(); } catch {}
  }

  // Two CI waiters serialize on release.
  writeFileSync(s.jobsFile, "c111\t4004\t\n");
  const stamps = join(s.dir, "ci-stamps");
  const script = 'echo "start $0" >> "$1"; sleep 0.3; echo "end $0" >> "$1"';
  const w1 = Bun.spawn([process.execPath, s.driver, "W1", "ci", "--", "sh", "-c", script, "W1", stamps], {
    env: s.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const w2 = Bun.spawn([process.execPath, s.driver, "W2", "ci", "--", "sh", "-c", script, "W2", stamps], {
    env: s.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    await Promise.all([readUntil(w1.stderr, "busy: CI job 4004"), readUntil(w2.stderr, "busy: CI job 4004")]);
    writeFileSync(s.jobsFile, "");
    expect(await w1.exited).toBe(0);
    expect(await w2.exited).toBe(0);
    const lines = readFileSync(stamps, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(lines[0]!.replace("start", "end"));
    expect(lines[3]).toBe(lines[2]!.replace("start", "end"));
  } finally {
    try { w1.kill(); } catch {}
    try { w2.kill(); } catch {}
  }

  // Canonical same-lock nesting bypasses CI; different-lock nesting obeys CI.
  const otherLockCfg = join(s.dir, "other-cfg.json");
  writeFileSync(
    otherLockCfg,
    JSON.stringify({
      paths: {
        heavy_lock: join(s.dir, "other.lock"),
        heavy_owner: join(s.dir, "other.owner"),
        heavy_log: join(s.dir, "other.log"),
      },
    }),
  );
  const otherDriver = join(s.dir, "other-driver.ts");
  writeFileSync(
    otherDriver,
    `import { readFileSync } from "node:fs";
import { heavyRun } from ${JSON.stringify(HEAVY_MODULE)};
const cfg = JSON.parse(readFileSync(${JSON.stringify(otherLockCfg)}, "utf8"));
process.exit(heavyRun(process.argv.slice(2), cfg));
`,
  );
  writeFileSync(s.jobsFile, "");
  const outer = await s.runWithEnv("outer", "nest", [
    "sh",
    "-c",
    `printf 'c111\\t5005\\t\\n' > "${s.jobsFile}" && ${JSON.stringify(process.execPath)} "${s.driver}" inner same -- sh -c 'echo SAME_OK' && while IFS= read -r l || [ -n "$l" ]; do printf '%s\\n' "$l"; done < "${join(s.dir, "heavy.owner")}"`,
  ]);
  expect(outer.code).toBe(0);
  expect(outer.stdout).toContain("SAME_OK");
  expect(outer.stdout).toContain("outer | nest | since");

  writeFileSync(s.jobsFile, "");
  const noDockerBin = join(s.dir, "no-docker-bin");
  mkdirSync(noDockerBin);
  for (const name of ["sh", "date", "sleep"]) symlinkSync(Bun.which(name)!, join(noDockerBin, name));
  writeFileSync(join(noDockerBin, "ps"), "#!/bin/sh\necho 'gitlab-runner'\n");
  chmodSync(join(noDockerBin, "ps"), 0o755);
  const diffFail = await s.runWithEnv("outer", "diff", [
    "sh",
    "-c",
    `PATH=${JSON.stringify(noDockerBin)} ${JSON.stringify(process.execPath)} "${otherDriver}" inner diff -- echo DIFF`,
  ]);
  expect(diffFail.code).toBe(1);
  expect(diffFail.stdout).not.toContain("DIFF");
}, 15_000);
