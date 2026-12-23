import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMPLATE = join(import.meta.dir, "..", "templates", "tmp-snapshot.sh");
const DIRS: string[] = [];
afterAll(() => {
	for (const d of DIRS) rmSync(d, { recursive: true, force: true });
});

// A stub rsync that empties its destination acts like --delete-after with an empty /tmp.
function sandbox(): { snap: string; run: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "tmp-snap-boot-"));
	DIRS.push(dir);
	const bin = join(dir, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "rsync"), '#!/bin/sh\nfor d; do :; done\nrm -rf "$d"*\n');
	chmodSync(join(bin, "rsync"), 0o755);
	const snap = join(dir, "snap");
	const run = (): void => {
		const r = spawnSync("bash", [TEMPLATE], {
			encoding: "utf8",
			env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: dir, SNAP_DEST: snap },
		});
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
	};
	return { snap, run };
}
const kept = (snap: string): string[] => readdirSync(snap).filter((n) => n.startsWith("before-boot-")).sort();

test("the first run after a reboot keeps the last snapshot, later runs of that boot do not add one", () => {
	const { snap, run } = sandbox();
	run();
	expect(kept(snap)).toEqual([]);
	writeFileSync(join(snap, "tmp/plan.md"), "work\n");
	writeFileSync(join(snap, "BOOT_ID"), "an-earlier-boot\n");
	run();
	run();
	const dirs = kept(snap);
	expect(dirs).toHaveLength(1);
	expect(readFileSync(join(snap, dirs[0] ?? "", "plan.md"), "utf8")).toBe("work\n");
	expect(existsSync(join(snap, "tmp/plan.md"))).toBe(false);
});

test("only the newest 3 kept snapshots stay", () => {
	const { snap, run } = sandbox();
	run();
	for (const day of ["01", "02", "03"]) mkdirSync(join(snap, `before-boot-202001${day}-000000`));
	writeFileSync(join(snap, "BOOT_ID"), "an-earlier-boot\n");
	run();
	const dirs = kept(snap);
	expect(dirs).toHaveLength(3);
	expect(dirs.slice(0, 2)).toEqual(["before-boot-20200102-000000", "before-boot-20200103-000000"]);
});
