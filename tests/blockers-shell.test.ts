// Blockers judge actions and file targets, not words in command text (guard-paths plan P1-P4).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	type BlockerCall,
	type BlockerEnv,
	BlockerRefusal,
	blockerEnv,
	denyCommand,
	denyPath,
	noPush,
	splitShell,
} from "../src/core/blockers.ts";

const root = mkdtempSync(path.join(tmpdir(), "ns-blockers-shell-"));
mkdirSync(path.join(root, ".git"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FORBIDDEN_COMMANDS = ["npm\\s+publish", "bun\\s+link", "git\\s+tag", "--no-verify", "git\\s+add\\s+(-A|--all|\\.)"];

function call(tool: string, input: Record<string, unknown>, agent = "sub", paths: string[] = []): BlockerCall {
	return { tool, input, cwd: root, agent, repo: root, plan: "", paths };
}

function bash(command: string, agent = "sub"): BlockerCall {
	return call("bash", { command }, agent);
}

function refused(check: (env: BlockerEnv) => void, c: BlockerCall, args: string[]): boolean {
	try {
		check(blockerEnv(c, args));
		return false;
	} catch (err) {
		if (err instanceof BlockerRefusal) return true;
		throw err;
	}
}

describe("splitShell", () => {
	test("splits on operators outside quotes and keeps quoted words whole", () => {
		const segs = splitShell('git commit -m "fix: no git push here" && echo ok');
		expect(segs.length).toBe(2);
		expect(segs[0]?.words.map((w) => w.text)).toEqual(["git", "commit", "-m", "fix: no git push here"]);
		expect(segs[1]?.words.map((w) => w.text)).toEqual(["echo", "ok"]);
	});

	test("keeps heredoc bodies out of the words and reports the redirection target", () => {
		const segs = splitShell("cat > s.sh <<'EOF'\nuv lock --upgrade\nEOF\necho done");
		expect(segs.some((s) => s.words.some((w) => w.text === "uv"))).toBe(false);
		expect(segs[0]?.writes).toEqual(["s.sh"]);
		expect(segs[1]?.words.map((w) => w.text)).toEqual(["echo", "done"]);
	});

	test("does not treat fd duplication (2>&1) as a write", () => {
		const segs = splitShell("make 2>&1 | tail -n 3");
		expect(segs.length).toBe(2);
		expect(segs[0]?.writes).toEqual([]);
	});

	test("emits command substitutions as their own segments, before the parent", () => {
		const segs = splitShell("echo $(git push origin main)");
		expect(segs[0]?.words.map((w) => w.text)).toEqual(["git", "push", "origin", "main"]);
		expect(segs[1]?.words.map((w) => w.text)).toEqual(["echo"]);
	});
});

describe("no-push (plan P2): commands, not words", () => {
	test("allows a commit whose message mentions push", () => {
		expect(refused(noPush, bash('git commit -m "docs: explain why we never git push here"'), [])).toBe(false);
	});

	test("refuses git push, however it is spelled", () => {
		expect(refused(noPush, bash("git push origin feat"), [])).toBe(true);
		expect(refused(noPush, bash("git -C x push origin main"), [])).toBe(true);
		expect(refused(noPush, bash("cd x && git push"), [])).toBe(true);
		expect(refused(noPush, bash('bash -c "git push"'), [])).toBe(true);
	});

	test("refuses MR and PR merges", () => {
		expect(refused(noPush, bash("glab mr merge 3"), [])).toBe(true);
		expect(refused(noPush, bash("gh pr merge 3"), [])).toBe(true);
	});

	test("never applies to the main agent", () => {
		expect(refused(noPush, bash("git push origin main", "main"), [])).toBe(false);
	});
});

describe("no-push eval path (I-20261027-266): git's subcommand, not words in arguments", () => {
	test("allows a git subcommand that is not push", () => {
		expect(refused(noPush, call("eval", { code: "Bun.$`git stash push -m wip`" }), [])).toBe(false);
		expect(refused(noPush, call("eval", { code: 'Bun.$`git log --grep push`' }), [])).toBe(false);
	});

	test("refuses the pushes and merges it refused before", () => {
		expect(refused(noPush, call("eval", { code: "Bun.$`git push origin feat`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`git -C x push origin main`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`git -c user.name=x push`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`/usr/bin/git push`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`git --git-dir=/r/.git push`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`glab mr merge 3`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`gh pr merge 3`" }), [])).toBe(true);
	});
});

describe("deny-command (plan P3): unquoted command words only", () => {
	test("allows forbidden words inside quotes and heredoc bodies", () => {
		expect(refused(denyCommand, bash('git commit -m "tag the release: git tag later"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash("cat > notes.md <<'EOF'\ngit tag v1\nEOF"), FORBIDDEN_COMMANDS)).toBe(false);
	});

	test("refuses the forbidden commands themselves", () => {
		expect(refused(denyCommand, bash("git tag v1.0"), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash("git commit --no-verify -m x"), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash("git add -A"), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash("npm publish"), FORBIDDEN_COMMANDS)).toBe(true);
	});

	test("refuses a forbidden command run through bash -c", () => {
		expect(refused(denyCommand, bash('bash -c "git tag v1"'), FORBIDDEN_COMMANDS)).toBe(true);
	});
});

describe("deny-path (plan P3): real mutation targets only", () => {
	const UV_LOCK = ["uv.lock"];

	test("allows reading or diffing a forbidden file", () => {
		expect(refused(denyPath, bash("git diff uv.lock"), UV_LOCK)).toBe(false);
		expect(refused(denyPath, bash("cat uv.lock"), UV_LOCK)).toBe(false);
	});

	test("refuses every kind of mutation of the file", () => {
		expect(refused(denyPath, bash("rm uv.lock"), UV_LOCK)).toBe(true);
		expect(refused(denyPath, bash("echo y > uv.lock"), UV_LOCK)).toBe(true);
		expect(refused(denyPath, bash("sed -i s/a/b/ uv.lock"), UV_LOCK)).toBe(true);
		expect(refused(denyPath, bash("cp a uv.lock"), UV_LOCK)).toBe(true);
		expect(refused(denyPath, bash("truncate -s 0 uv.lock"), UV_LOCK)).toBe(true);
		expect(refused(denyPath, bash("git checkout -- uv.lock"), UV_LOCK)).toBe(true);
	});

	test("reads the cp source as a read, not a write", () => {
		expect(refused(denyPath, bash("cp uv.lock backup.lock"), UV_LOCK)).toBe(false);
	});

	test("does not treat text in a heredoc or commit message as a target", () => {
		expect(refused(denyPath, bash("cat > notes.md <<'EOF'\nrm uv.lock\nEOF"), UV_LOCK)).toBe(false);
		expect(refused(denyPath, bash('git commit -m "remove uv.lock: rm uv.lock"'), UV_LOCK)).toBe(false);
	});

	test("resolves targets against a cd in the same command", () => {
		expect(refused(denyPath, bash("cd sub && rm ../uv.lock"), UV_LOCK)).toBe(true);
	});

	test("write and edit tools are still refused for the forbidden file", () => {
		expect(refused(denyPath, call("write", { path: "uv.lock" }, "sub", [path.join(root, "uv.lock")]), UV_LOCK)).toBe(true);
	});
});

describe("P3: the live blockers are the TypeScript ones (fep5d's command)", () => {
	test("a foreign plan's ln from a denied path into /tmp is allowed", () => {
		expect(refused(denyPath, { ...bash("ln -sfn /home/ukd/.bun/install/cache /tmp/fep5d-head/cache"), foreign: true }, ["/home/ukd/.bun/**"])).toBe(false);
	});
});

describe("plan files (plan P4): Progress edits are not blocked by deny-path", () => {
	const PLANS = ["docs/plans/**"];

	test("a write to a live plan file is left to plan-edit", () => {
		const file = path.join(root, "docs/plans/20261022_1930_x.md");
		expect(refused(denyPath, call("write", { path: file }, "sub", [file]), PLANS)).toBe(false);
	});

	test("a shell write to a live plan file is refused by deny-path", () => {
		expect(refused(denyPath, bash("rm docs/plans/20261022_1930_x.md"), PLANS)).toBe(true);
		expect(refused(denyPath, bash("echo x >> docs/plans/20261022_1930_x.md"), PLANS)).toBe(true);
	});

	test("archived plans are not exempt", () => {
		const file = path.join(root, "docs/plans/archive/20261022_1930_x.md");
		expect(refused(denyPath, call("write", { path: file }, "sub", [file]), PLANS)).toBe(true);
	});
});

describe("deny-path interpreter writes (I-20261024-24): code an interpreter runs is judged", () => {
	const SECRET = ["secret/**"];

	test("refuses python code writing or removing a denied file", () => {
		expect(
			refused(denyPath, bash(`python3 -c "from pathlib import Path; p=Path('secret/a.py'); p.write_text('x')"`), SECRET),
		).toBe(true);
		expect(refused(denyPath, bash(`python3 -c "import os; os.remove('secret/a.py')"`), SECRET)).toBe(true);
		expect(refused(denyPath, bash(`python3 -c "import shutil; shutil.copy('ok.txt','secret/a.py')"`), SECRET)).toBe(true);
	});

	test("refuses a python heredoc whose body writes a denied file", () => {
		expect(refused(denyPath, bash("python3 << 'PY'\nopen('secret/a.py','w').write('x')\nPY"), SECRET)).toBe(true);
	});

	test("refuses eval code writing a denied file", () => {
		expect(refused(denyPath, call("eval", { code: `Path('secret/a.py').write_text('x')` }), SECRET)).toBe(true);
	});

	test("refuses ruby File.write to a denied file", () => {
		expect(refused(denyPath, bash(`ruby -e "File.write('secret/a.rb','x')"`), SECRET)).toBe(true);
	});

	test("reading a denied file with python stays allowed", () => {
		expect(refused(denyPath, bash(`python3 -c "print(open('secret/a.py').read())"`), SECRET)).toBe(false);
	});

	test("python writes outside the deny globs stay allowed", () => {
		expect(refused(denyPath, bash(`python3 -c "Path('other/b.py').write_text('x')"`), SECRET)).toBe(false);
	});

	test("a heredoc to cat is prose, not interpreter code", () => {
		expect(refused(denyPath, bash("cat << 'EOF'\nsecret/a.py is denied\nEOF"), SECRET)).toBe(false);
	});
});

describe("deny-path foreign plan (20261028_1228 P6, I-20261028-111)", () => {
	test("a foreign plan still refuses a covered path its glob matches", () => {
		const p = path.join(root, "secret/a.ts");
		expect(refused(denyPath, { ...call("edit", { path: p, input: "x" }, "sub", [p]), foreign: true }, ["secret/**"])).toBe(true);
	});
});

describe("security hardening: shell blocker bypass regressions", () => {
	test("deny-command blocks quoted/escaped commands, subcommands, flags, and git add pathspecs", () => {
		expect(refused(denyCommand, bash("'rm' -rf /"), ["rm\\s+-rf"])).toBe(true);
		expect(refused(denyCommand, bash('"curl" https://example.test'), ["\\bcurl\\b"])).toBe(true);
		expect(refused(denyCommand, bash('"npm" "publish"'), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash("np\\m publish"), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash('gi\\t -C repo "tag" v1'), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash('git -c user.name=a "tag" v1'), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash('git commit "--no-verify" -m x'), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash('git add "."'), FORBIDDEN_COMMANDS)).toBe(true);
		expect(refused(denyCommand, bash('git -C repo "add" "."'), FORBIDDEN_COMMANDS)).toBe(true);
		// Short `-m` / `-maxdepth` on non-prose commands and subcommands must never be treated as prose flags.
		expect(refused(denyCommand, bash("python3 -m pip install foo"), ["pip\\s+install"])).toBe(true);
		expect(refused(denyCommand, bash("python -m http.server"), ["http\\.server"])).toBe(true);
		expect(refused(denyCommand, bash("git branch -m main"), ["git\\s+branch\\s+-m"])).toBe(true);
		expect(refused(denyCommand, bash("find . -maxdepth 1 -delete"), ["-maxdepth"])).toBe(true);
	});

	test("deny-command preserves prose exclusions for commit messages, echo, and heredocs", () => {
		expect(refused(denyCommand, bash('git commit -m "tag the release: git tag later"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash('git commit --message="--no-verify"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash('git commit -m"--no-verify"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash('git commit -m "--no-verify"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash('git commit -am "--no-verify"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash('echo "npm publish"'), FORBIDDEN_COMMANDS)).toBe(false);
		expect(refused(denyCommand, bash("cat <<'EOF'\nnpm publish\ngit tag v1\nEOF"), FORBIDDEN_COMMANDS)).toBe(false);
	});

	test("deny-path blocks expanded mutators, destination-last tools, dd, curl/wget, tar -x -C, and git mutators", () => {
		const UV = ["uv.lock"];
		const SECRET = ["secret/**"];

		expect(refused(denyPath, bash("ln -sf other uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("ln -sf uv.lock other.lock"), UV)).toBe(false);
		expect(refused(denyPath, bash("dd if=/dev/zero of=uv.lock bs=1 count=1"), UV)).toBe(true);
		expect(refused(denyPath, bash("dd if=uv.lock of=/dev/null bs=1 count=1"), UV)).toBe(false);
		expect(refused(denyPath, bash("chmod 777 uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("chown root:root uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("touch uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("mkdir -p secret/sub"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("rmdir secret/sub"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("unlink uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("install -m 644 a.txt uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("cp -t secret a.txt"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("cp --target-directory=secret a.txt"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("rsync -a src/ secret/"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("curl -sL https://example.test -o uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("curl --output=uv.lock https://example.test"), UV)).toBe(true);
		expect(refused(denyPath, bash("wget -O uv.lock https://example.test"), UV)).toBe(true);
		expect(refused(denyPath, bash("wget --output-document=uv.lock https://example.test"), UV)).toBe(true);
		expect(refused(denyPath, bash("tar -xf a.tar -C secret"), SECRET)).toBe(true);
		expect(refused(denyPath, bash("tar -xf a.tar -C secret"), ["secret"])).toBe(true);
		expect(refused(denyPath, bash("tar -tf a.tar -C secret"), SECRET)).toBe(false);
		expect(refused(denyPath, bash("git reset -- uv.lock"), UV)).toBe(true);
		expect(refused(denyPath, bash("git clean -f uv.lock"), UV)).toBe(true);
		// git apply's patch filename is read, not treated as a mutated target path.
		expect(refused(denyPath, bash("git apply uv.lock"), UV)).toBe(false);

		// Eval parity via CODE_MUTATING.
		expect(refused(denyPath, call("eval", { code: "Bun.$`chmod 777 uv.lock`" }), UV)).toBe(true);
		expect(refused(denyPath, call("eval", { code: "Bun.$`curl -o uv.lock https://example.test`" }), UV)).toBe(true);
		expect(refused(denyPath, call("eval", { code: "Bun.$`git reset -- uv.lock`" }), UV)).toBe(true);
	});

	test("no-push blocks flag-prefixed gh/glab merge commands in both bash and eval", () => {
		expect(refused(noPush, bash("gh -R owner/repo pr merge 3"), [])).toBe(true);
		expect(refused(noPush, bash("gh --repo=owner/repo pr merge 3"), [])).toBe(true);
		expect(refused(noPush, bash("glab --repo group/proj mr merge 3"), [])).toBe(true);
		expect(refused(noPush, bash("glab -H gitlab.example -R group/proj mr merge 3"), [])).toBe(true);
		expect(refused(noPush, bash("gh -R owner/repo pr view 3"), [])).toBe(false);
		expect(refused(noPush, bash("glab --repo group/proj mr list"), [])).toBe(false);

		expect(refused(noPush, call("eval", { code: "Bun.$`gh -R owner/repo pr merge 3`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`glab --repo group/proj mr merge 3`" }), [])).toBe(true);
		expect(refused(noPush, call("eval", { code: "Bun.$`gh -R owner/repo pr view 3`" }), [])).toBe(false);
	});
});
