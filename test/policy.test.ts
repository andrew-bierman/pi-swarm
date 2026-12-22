import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPolicy, DEFAULT_POLICY, loadPolicy } from "../src/policy.ts";

describe("policy", () => {
	it("defaults match the decisions for v1", () => {
		expect(DEFAULT_POLICY).toEqual({
			merge: "user",
			userPosts: "via-coordinator",
			stallTriage: "shortcut",
			maxActiveTurns: 2,
			board: { wake: ["mention"] },
			warnMinutes: 10,
			finalMinutes: 3,
			keepGoing: false,
		});
	});

	it("validates board rules and run timing", () => {
		const warnings: string[] = [];
		const p = applyPolicy(
			{ ...DEFAULT_POLICY },
			{
				board: { maxLen: 4000, minPostGapS: 5, maxPosts: 40, wake: ["mention", "thread", "channel"], bogus: 1 },
				timeLimitMinutes: 60,
				keepGoing: true,
				warnMinutes: -1,
			},
			"swarm.json",
			(m) => warnings.push(m),
		);
		expect(p.board).toEqual({ maxLen: 4000, minPostGapS: 5, maxPosts: 40, wake: ["mention", "thread", "channel"] });
		expect(p.timeLimitMinutes).toBe(60);
		expect(p.keepGoing).toBe(true);
		expect(p.warnMinutes).toBe(10);
		expect(warnings).toEqual([
			"swarm.json: unknown key board.bogus",
			"swarm.json: warnMinutes must be a positive number",
		]);
		const bad: string[] = [];
		expect(applyPolicy({ ...DEFAULT_POLICY }, { board: { wake: ["shout"] } }, "x", (m) => bad.push(m)).board).toEqual({
			wake: ["mention"],
		});
		expect(bad).toEqual(["x: board.wake must list some of mention, thread, channel"]);
	});

	it("applies valid overrides and reports bad ones", () => {
		const warnings: string[] = [];
		const p = applyPolicy(
			{ ...DEFAULT_POLICY },
			{ merge: "coordinator", stallTriage: "sometimes", maxActiveTurns: 0, budgetUsd: 2, extra: 1 },
			"test",
			(m) => warnings.push(m),
		);
		expect(p.merge).toBe("coordinator");
		expect(p.stallTriage).toBe("shortcut");
		expect(p.maxActiveTurns).toBe(2);
		expect(p.budgetUsd).toBe(2);
		expect(warnings).toHaveLength(3);
	});

	it("takes a worktreesDir, and reports a bad one", () => {
		const warnings: string[] = [];
		const p = applyPolicy(
			{ ...DEFAULT_POLICY },
			{ worktreesDir: "  ~/Code/{repo}.worktrees/{run}/{member}  " },
			"test",
			(m) => warnings.push(m),
		);
		expect(p.worktreesDir).toBe("~/Code/{repo}.worktrees/{run}/{member}");
		expect(warnings).toEqual([]);
		const bad: string[] = [];
		const kept = applyPolicy({ ...DEFAULT_POLICY }, { worktreesDir: "   " }, "test", (m) => bad.push(m));
		expect(kept.worktreesDir).toBeUndefined();
		expect(bad).toEqual(["test: worktreesDir must be a non-empty string"]);
	});

	it("layers the project file over the personal file", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "swarm-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-cwd-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(agentDir, "swarm.json"), JSON.stringify({ merge: "coordinator", maxActiveTurns: 3 }));
		writeFileSync(join(cwd, ".pi", "swarm.json"), JSON.stringify({ userPosts: "direct", maxActiveTurns: 4 }));
		const p = loadPolicy(cwd, () => {}, agentDir);
		expect(p).toMatchObject({ merge: "coordinator", userPosts: "direct", maxActiveTurns: 4 });
	});

	it("reads the personal file from the active agent dir, not ~/.pi/agent", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "swarm-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-cwd-"));
		writeFileSync(join(agentDir, "swarm.json"), JSON.stringify({ merge: "coordinator" }));
		const before = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			expect(loadPolicy(cwd)).toMatchObject({ merge: "coordinator" });
		} finally {
			if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = before;
		}
	});

	it("survives malformed JSON", () => {
		const agentDir = mkdtempSync(join(tmpdir(), "swarm-agent-"));
		const cwd = mkdtempSync(join(tmpdir(), "swarm-cwd-"));
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "swarm.json"), "{nope");
		const warnings: string[] = [];
		expect(loadPolicy(cwd, (m) => warnings.push(m), agentDir)).toEqual(DEFAULT_POLICY);
		expect(warnings).toHaveLength(1);
	});
});
