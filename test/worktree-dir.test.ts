// Where a member's worktree goes when the policy sets worktreesDir.
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { resolveWorktreeDir } from "../src/controller/git.ts";

describe("resolveWorktreeDir", () => {
	it("fills in the placeholders of an absolute template", () => {
		expect(
			resolveWorktreeDir("/lanes/{repo}.worktrees/{run}/{member}", "/home/u/Code/app", "app-2026-1", "worker-1"),
		).toBe("/lanes/app.worktrees/app-2026-1/worker-1");
		expect(resolveWorktreeDir("{root}/../{repo}-lanes/{member}", "/home/u/Code/app", "r", "verifier")).toBe(
			"/home/u/Code/app/../app-lanes/verifier",
		);
	});

	it("expands a leading ~", () => {
		expect(resolveWorktreeDir("~/Code/{repo}.worktrees/{run}/{member}", "/repo", "run", "verifier")).toBe(
			`${homedir()}/Code/repo.worktrees/run/verifier`,
		);
		expect(resolveWorktreeDir("~", "/repo", "run", "verifier")).toBe(homedir());
	});

	it("refuses a relative template and an unset one, so nothing is placed by accident", () => {
		expect(
			resolveWorktreeDir("{repo}.worktrees/{run}/{member}", "/home/u/Code/app", "run", "worker-1"),
		).toBeUndefined();
		expect(resolveWorktreeDir("./lanes/{member}", "/home/u/Code/app", "run", "worker-1")).toBeUndefined();
		expect(resolveWorktreeDir("lanes/{member}", "/home/u/Code/app", "run", "worker-1")).toBeUndefined();
		expect(resolveWorktreeDir(undefined, "/home/u/Code/app", "run", "worker-1")).toBeUndefined();
		expect(resolveWorktreeDir("   ", "/home/u/Code/app", "run", "worker-1")).toBeUndefined();
	});
});
