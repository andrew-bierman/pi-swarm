// The members' git hooks (src/controller/hooks.ts), with real git: whatever the guard did not read
// (a script, an alias, a variable) cannot move a ref the run's rules keep.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitHooks, hookConfig } from "../src/controller/hooks.ts";

const ident = {
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@e",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@e",
};

describe.skipIf(process.platform === "win32")("the members' git hooks", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "swarm-hooks-")));
	const root = join(base, "app");
	mkdirSync(root);
	const plain = (cwd: string, ...a: string[]) =>
		execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, ...ident } }).trim();
	plain(root, "init", "-q", "-b", "main");
	plain(root, "commit", "-q", "--allow-empty", "-m", "base");
	plain(root, "update-ref", "refs/remotes/origin/main", "HEAD");
	plain(root, "tag", "v1");
	// The repository's own hook still runs for members.
	const ran = join(base, "user-hook-ran");
	writeFileSync(join(root, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho yes >> "${ran}"\n`);
	chmodSync(join(root, ".git", "hooks", "pre-commit"), 0o755);

	const team = "swarm/run/main";
	const own = "swarm/run/worker-1";
	const mate = "swarm/run/worker-2";
	plain(root, "branch", team);
	plain(root, "branch", mate);
	const runDir = join(base, "run");
	const wt = join(runDir, "worktrees", "worker-1");
	const scratch = join(runDir, "scratch", "worker-1");
	mkdirSync(scratch, { recursive: true });
	plain(root, "worktree", "add", "-q", "-b", own, wt);
	const env = {
		...process.env,
		...ident,
		GIT_CONFIG_GLOBAL: "/dev/null",
		...hookConfig(gitHooks(runDir)!, process.env),
		PI_SWARM_COMMON_DIR: join(root, ".git"),
		PI_SWARM_WORKTREE: wt,
		PI_SWARM_SCRATCH_DIR: scratch,
		PI_SWARM_REFS: "swarm/run/",
		PI_SWARM_OWN_BRANCH: own,
		PI_SWARM_TEAM_BRANCH: team,
		PI_SWARM_BRANCHES: `${own} ${mate}`,
	};
	const sh = (cmd: string, cwd = wt, more: NodeJS.ProcessEnv = {}) =>
		spawnSync("sh", ["-c", cmd], { cwd, env: { ...env, ...more }, encoding: "utf8" });
	/** Every ref outside the member's own branches. */
	const kept = () =>
		plain(root, "for-each-ref", "--format=%(refname) %(objectname)")
			.split("\n")
			.filter((l) => !l.startsWith(`refs/heads/${own}`));

	it("lets a member commit, land, branch, rebase and pack refs, and runs the repository's hooks", () => {
		const r = sh(
			`set -e
			git commit -q --allow-empty -m one
			git push -q . HEAD:${team}
			git branch ${own}-try && git branch -D ${own}-try
			git commit -q --allow-empty -m two && git reset -q --hard HEAD~1
			git checkout -q --detach && git checkout -q ${own} && git rebase -q ${team}
			git fetch -q . ${team}
			git pack-refs --all && git gc -q
			git commit -q --allow-empty -m three && git push -q . HEAD:${team}`,
		);
		expect(r.stderr).not.toMatch(/refused/);
		expect(r.status).toBe(0);
		expect(plain(root, "rev-parse", team)).toBe(plain(wt, "rev-parse", "HEAD"));
		expect(existsSync(ran)).toBe(true);
		expect(readFileSync(ran, "utf8")).toContain("yes");
	});

	it("refuses every other ref update, however git is reached", () => {
		plain(root, "pack-refs", "--all");
		sh("git commit -q --allow-empty -m ahead");
		const before = kept();
		for (const cmd of [
			"git update-ref refs/remotes/origin/main HEAD",
			"git update-ref -d refs/remotes/origin/main",
			"git update-ref refs/heads/main HEAD",
			"git update-ref -d refs/heads/main",
			"git update-ref main HEAD",
			"git fetch -q . HEAD:refs/remotes/origin/main",
			"git fetch -q . +HEAD:refs/tags/v1",
			"git pull -q . HEAD:refs/remotes/origin/new",
			"git push -q . HEAD:refs/remotes/origin/main",
			"git push -q . +HEAD:main",
			"git push -q . :main",
			"git push -q . HEAD:refs/heads/elsewhere",
			`git push -q . HEAD:${mate}`,
			`git push -q . :${team}`,
			`git push -q -f . HEAD~3:${team}`,
			`git push -q "${root}" HEAD:refs/remotes/origin/main`,
			"git branch -r -d origin/main",
			"git branch -f main HEAD",
			`git branch -D ${mate}`,
			`git branch -D ${team}`,
			`git branch -m ${mate} swarm/run/mine`,
			"git tag escaped",
			"git tag -f v1 HEAD",
			"git tag -d v1",
			"git notes add -m note",
			"echo x > f && git stash -u",
			"git -c alias.x='update-ref refs/remotes/origin/main' x HEAD",
			"r=refs/remotes/origin/main; git update-ref $r HEAD",
		]) {
			const r = sh(cmd);
			expect(kept(), `${cmd}\n${r.stderr}`).toEqual(before);
		}
	});

	it("keeps a repository nested in the worktree from pushing into the run's", () => {
		const before = kept();
		const r = sh(
			`git init -q nested && cd nested && git commit -q --allow-empty -m n && git push -q -f "${root}" HEAD:refs/remotes/origin/main`,
		);
		expect(r.status).not.toBe(0);
		expect(kept()).toEqual(before);
	});

	it("leaves other repositories alone", () => {
		const r = sh(
			`set -e
			git init -q -b main fixture && cd fixture && git commit -q --allow-empty -m a
			git tag t && git update-ref refs/remotes/origin/main HEAD && git branch other
			git init -q --bare ../bare && git push -q ../bare HEAD:main`,
			scratch,
		);
		expect(r.stderr).not.toMatch(/refused/);
		expect(r.status).toBe(0);
	});

	it("gives a read-only member no way to move the team branch", () => {
		const before = kept();
		sh(`git push -q . HEAD:${team}; git update-ref refs/heads/${team} HEAD`, wt, { PI_SWARM_OWN_BRANCH: "" });
		expect(kept()).toEqual(before);
	});

	it("adds its config after any the environment already passes", () => {
		expect(hookConfig("/h", { GIT_CONFIG_COUNT: "2" })).toEqual({
			GIT_CONFIG_COUNT: "3",
			GIT_CONFIG_KEY_2: "core.hooksPath",
			GIT_CONFIG_VALUE_2: "/h",
		});
	});
});
