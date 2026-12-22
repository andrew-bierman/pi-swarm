// The policy's per-role models: `provider/model` ids resolved into models members can run on.
import { describe, expect, it } from "vitest";
import { buildPlan, modelFromRef, type PlanInput, roleModels, type SessionModel } from "../src/plan.ts";
import type { HostedModel } from "../src/types.ts";

const SESSION: HostedModel = {
	provider: "minimax",
	model: "MiniMax-M4",
	route: "minimax",
	contextWindow: 200_000,
	maxOutputTokens: 32_000,
	price: { input: 0.1, output: 0.4 },
};

/** Pi's model registry, as ctx.modelRegistry.find answers it. */
const REGISTRY: Record<string, SessionModel> = {
	"minimax/DeepSeek-Flash": {
		id: "DeepSeek-Flash",
		provider: "minimax",
		contextWindow: 128_000,
		maxTokens: 16_000,
		cost: { input: 0.02, output: 0.08 },
	},
	"huggingface/Qwen/Qwen3.8-27B:wafer": {
		id: "Qwen/Qwen3.8-27B:wafer",
		provider: "huggingface",
		contextWindow: 262_144,
		maxTokens: 32_768,
		cost: { input: 0.06, output: 1.96 },
	},
};
const find = (provider: string, id: string) => REGISTRY[`${provider}/${id}`];

const input: PlanInput = {
	id: "math",
	goal: "add mul and sub",
	members: [
		{ id: "worker-1", role: "worker", brief: "mul" },
		{ id: "worker-2", role: "worker", brief: "sub" },
		{ id: "verifier", role: "verifier", brief: "check" },
	],
};

describe("modelFromRef", () => {
	it("takes a registry's context window and price for an id it knows", () => {
		expect(modelFromRef("minimax/DeepSeek-Flash", find)).toEqual({
			provider: "minimax",
			model: "DeepSeek-Flash",
			route: "minimax",
			contextWindow: 128_000,
			maxOutputTokens: 16_000,
			price: { input: 0.02, output: 0.08 },
		});
	});

	it("takes an id the registry does not know at face value, so Pi can still resolve it", () => {
		expect(modelFromRef("ollama/llama3:8b", find)).toEqual({
			provider: "ollama",
			model: "llama3:8b",
			route: "ollama",
			contextWindow: 0,
			maxOutputTokens: 0,
			price: { input: 0, output: 0 },
		});
		expect(modelFromRef("minimax/DeepSeek-Flash")).toEqual({
			provider: "minimax",
			model: "DeepSeek-Flash",
			route: "minimax",
			contextWindow: 0,
			maxOutputTokens: 0,
			price: { input: 0, output: 0 },
		});
	});

	it("reads an HF router pin, and only there", () => {
		expect(modelFromRef("huggingface/Qwen/Qwen3.8-27B:wafer", find)).toMatchObject({
			provider: "huggingface",
			model: "Qwen/Qwen3.8-27B",
			pin: "wafer",
			route: "HF router",
			contextWindow: 262_144,
		});
		expect(modelFromRef("huggingface/Qwen/Qwen3.8-27B:wafer")).toMatchObject({
			model: "Qwen/Qwen3.8-27B",
			pin: "wafer",
		});
		// A colon in another provider's model id is part of the id.
		expect(modelFromRef("ollama/llama3:8b")).toMatchObject({ model: "llama3:8b" });
		expect(modelFromRef("ollama/llama3:8b")?.pin).toBeUndefined();
	});

	it("refuses anything that is not provider/model", () => {
		for (const ref of ["", "   ", "DeepSeek-Flash", "/DeepSeek-Flash", "minimax/", "minimax", "a b/c"]) {
			expect(modelFromRef(ref), ref).toBeUndefined();
		}
	});
});

describe("roleModels", () => {
	it("resolves the roles it can and leaves the coordinator out", () => {
		const models = roleModels({ worker: "minimax/DeepSeek-Flash", verifier: "minimax/MiniMax-M4" }, find);
		expect(models.worker).toMatchObject({ provider: "minimax", model: "DeepSeek-Flash", contextWindow: 128_000 });
		// Not in the registry: still usable, with no context window or price.
		expect(models.verifier).toMatchObject({ provider: "minimax", model: "MiniMax-M4", contextWindow: 0 });
		expect(roleModels({ coordinator: "minimax/DeepSeek-Flash" }, find)).toEqual({});
		expect(roleModels(undefined, find)).toEqual({});
		expect(roleModels({ worker: "nope" }, find)).toEqual({});
	});
});

describe("buildPlan with per-role models", () => {
	it("gives each member of a role the policy's model, and nobody else one", () => {
		const plan = buildPlan(input, SESSION, { models: roleModels({ worker: "minimax/DeepSeek-Flash" }, find) });
		expect(plan.members.filter((m) => m.role === "worker").map((m) => m.model?.model)).toEqual([
			"DeepSeek-Flash",
			"DeepSeek-Flash",
		]);
		expect(plan.members.filter((m) => m.role !== "worker").map((m) => m.model)).toEqual([
			undefined,
			undefined,
			undefined,
		]);
		expect(plan.model).toBe(SESSION);
	});

	it("estimates cost at each member's own rates", () => {
		const per = (m: HostedModel) => (60_000 * m.price.input + 8_000 * m.price.output) / 1e6;
		const same = buildPlan(input, SESSION);
		expect(same.estimatedCostUsd).toBeCloseTo(per(SESSION) * 4, 10);
		const mixed = buildPlan(input, SESSION, { models: roleModels({ worker: "minimax/DeepSeek-Flash" }, find) });
		const flash = roleModels({ worker: "minimax/DeepSeek-Flash" }, find).worker!;
		expect(mixed.estimatedCostUsd).toBeCloseTo(per(flash) * 2 + per(SESSION) * 2, 10);
	});
});
