// Product decisions, kept in one place so they are easy to change.
// Override any field in `<agent dir>/swarm.json` (personal) or `.pi/swarm.json` (project).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface SwarmPolicy {
	/**
	 * Who merges verified branches. `user`: the coordinator proposes the merge and the
	 * user runs it. `coordinator`: the coordinator merges after the user approves.
	 */
	merge: "user" | "coordinator";
	/**
	 * How user instructions reach the board. `via-coordinator`: the user talks to the
	 * coordinator, which relays. `direct`: the board overlay also lets the user post.
	 */
	userPosts: "via-coordinator" | "direct";
	/** On a stall: show an alert plus a shortcut (`shortcut`), or open triage (`auto-open`). */
	stallTriage: "shortcut" | "auto-open";
	/** Most member turns in flight at once, coordinator included. Excess wakes queue. */
	maxActiveTurns: number;
	/** Stop dispatching new turns once the run's cost reaches this many USD. */
	budgetUsd?: number;
	/** Limits on members' posts, enforced by post_message, and which posts wake whom. */
	board: BoardRules;
	/** Wall-clock budget for a run. The time-warning section goes out `warnMinutes` before it ends. */
	timeLimitMinutes?: number;
	warnMinutes: number;
	/** After the final round, how long members get to land work before a timed run stops. */
	finalMinutes: number;
	/** When every member is parked and time is left, wake the coordinator with the keep-going section. */
	keepGoing: boolean;
	/**
	 * Plan and start without the approval dialog. In a session with no dialog-capable UI (`pi -p`),
	 * where there is no `/swarm` to run, the first prompt is taken as the swarm's goal, the session
	 * holds its turn open while the swarm runs, and a failure to start exits non-zero.
	 */
	autoStart: boolean;
	/**
	 * Where members' worktrees go, instead of the run's own `worktrees/` folder. An absolute path,
	 * or one starting with `~` or `{root}`, with the placeholders `{root}` (the repository), `{repo}`
	 * (its folder name), `{run}` (the run id) and `{member}`. A relative template is reported and
	 * ignored, so nothing is ever placed by accident.
	 */
	worktreesDir?: string;
	/**
	 * A model id per role, `provider/model` (or `provider/model:pin` for the HF router), for members
	 * of that role to run on instead of the session's model: `{ "worker": "minimax/DeepSeek-Flash" }`.
	 * The coordinator is the user's own session, so `coordinator` is reported and has no effect.
	 */
	models?: { coordinator?: string; worker?: string; verifier?: string };
}

export type WakeOn = "mention" | "thread" | "channel";

export interface BoardRules {
	/** Longest post, in characters. */
	maxLen?: number;
	/** Shortest gap between two posts by the same member, in seconds. */
	minPostGapS?: number;
	/** Most posts per member in a run. */
	maxPosts?: number;
	/**
	 * Who a post wakes. `mention`: the members it @mentions. `thread`: also everyone in the thread
	 * of the post it replies to (`ref`). `channel`: every member.
	 */
	wake: WakeOn[];
}

export const DEFAULT_POLICY: Readonly<SwarmPolicy> = Object.freeze({
	merge: "user",
	userPosts: "via-coordinator",
	stallTriage: "shortcut",
	maxActiveTurns: 2,
	board: Object.freeze({ wake: ["mention"] }) as BoardRules,
	warnMinutes: 10,
	finalMinutes: 3,
	keepGoing: false,
	autoStart: false,
});

const WAKE_ON: readonly WakeOn[] = ["mention", "thread", "channel"];

function boardRules(base: BoardRules, raw: unknown, source: string, warn: (m: string) => void): BoardRules {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warn(`${source}: board must be an object`);
		return base;
	}
	const out: BoardRules = { ...base };
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (k === "maxLen" || k === "maxPosts") {
			if (Number.isInteger(v) && (v as number) >= 1) out[k] = v as number;
			else warn(`${source}: board.${k} must be an integer ≥ 1`);
		} else if (k === "minPostGapS") {
			if (typeof v === "number" && v >= 0) out.minPostGapS = v;
			else warn(`${source}: board.minPostGapS must be a number ≥ 0`);
		} else if (k === "wake") {
			if (Array.isArray(v) && v.length && v.every((w) => WAKE_ON.includes(w))) out.wake = [...new Set(v as WakeOn[])];
			else warn(`${source}: board.wake must list some of ${WAKE_ON.join(", ")}`);
		} else warn(`${source}: unknown key board.${k}`);
	}
	return out;
}

const ENUMS: Partial<Record<keyof SwarmPolicy, readonly string[]>> = {
	merge: ["user", "coordinator"],
	userPosts: ["via-coordinator", "direct"],
	stallTriage: ["shortcut", "auto-open"],
};

const MODEL_ROLES = ["coordinator", "worker", "verifier"] as const;

/** The policy's `models`: one `provider/model` id per role. Unknown roles and bad ids are reported. */
function roleModels(
	base: SwarmPolicy["models"],
	raw: unknown,
	source: string,
	warn: (m: string) => void,
): SwarmPolicy["models"] {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warn(`${source}: models must be an object of role → "provider/model"`);
		return base;
	}
	const out: NonNullable<SwarmPolicy["models"]> = { ...base };
	for (const [role, id] of Object.entries(raw as Record<string, unknown>)) {
		if (!MODEL_ROLES.includes(role as (typeof MODEL_ROLES)[number])) {
			warn(`${source}: models.${role} is not a role (${MODEL_ROLES.join(", ")})`);
		} else if (typeof id !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(id.trim())) {
			warn(`${source}: models.${role} must be a "provider/model" id`);
		} else if (role === "coordinator") {
			warn(`${source}: models.coordinator has no effect: the coordinator is your own session, on its own model`);
		} else {
			out[role as "worker" | "verifier"] = id.trim();
		}
	}
	return Object.keys(out).length ? out : undefined;
}

/** Merge validated overrides into a policy. Unknown keys and bad values are reported, not applied. */
export function applyPolicy(base: SwarmPolicy, raw: unknown, source: string, warn: (m: string) => void): SwarmPolicy {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		warn(`${source}: expected a JSON object`);
		return base;
	}
	const out: SwarmPolicy = { ...base };
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const key = k as keyof SwarmPolicy;
		if (key in ENUMS) {
			if (typeof v === "string" && ENUMS[key]?.includes(v)) (out as unknown as Record<string, unknown>)[key] = v;
			else warn(`${source}: ${k} must be one of ${ENUMS[key]?.join(", ")}`);
		} else if (key === "maxActiveTurns") {
			if (Number.isInteger(v) && (v as number) >= 1) out.maxActiveTurns = v as number;
			else warn(`${source}: maxActiveTurns must be an integer ≥ 1`);
		} else if (key === "board") {
			out.board = boardRules(out.board, v, source, warn);
		} else if (key === "timeLimitMinutes" || key === "warnMinutes" || key === "finalMinutes") {
			if (typeof v === "number" && v > 0) out[key] = v;
			else warn(`${source}: ${k} must be a positive number`);
		} else if (key === "keepGoing") {
			if (typeof v === "boolean") out.keepGoing = v;
			else warn(`${source}: keepGoing must be true or false`);
		} else if (key === "autoStart") {
			if (typeof v === "boolean") out.autoStart = v;
			else warn(`${source}: autoStart must be true or false`);
		} else if (key === "budgetUsd") {
			if (typeof v === "number" && v > 0) out.budgetUsd = v;
			else warn(`${source}: budgetUsd must be a positive number`);
		} else if (key === "worktreesDir") {
			if (typeof v === "string" && v.trim()) out.worktreesDir = v.trim();
			else warn(`${source}: worktreesDir must be a non-empty string`);
		} else if (key === "models") {
			out.models = roleModels(out.models, v, source, warn);
		} else if (k !== "$schema") {
			warn(`${source}: unknown key ${k}`);
		}
	}
	return out;
}

/**
 * The policy for `cwd`: the personal file in the active agent dir (`--agent-dir` or
 * `PI_CODING_AGENT_DIR`, else `~/.pi/agent`), then the project's `.pi/swarm.json` over it.
 */
export function loadPolicy(cwd: string, warn: (m: string) => void = () => {}, agentDir = getAgentDir()): SwarmPolicy {
	let policy: SwarmPolicy = { ...DEFAULT_POLICY, board: { ...DEFAULT_POLICY.board } };
	for (const file of [join(agentDir, "swarm.json"), join(cwd, ".pi", "swarm.json")]) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		try {
			policy = applyPolicy(policy, JSON.parse(text), file, warn);
		} catch (e) {
			warn(`${file}: ${(e as Error).message}`);
		}
	}
	return policy;
}
