// Reliability tests for board IPC framing/ordering/cleanup, store cursor & reload invariants,
// mention parsing edge cases, and RpcChild stream/shutdown handling.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseMentions } from "../src/board/mentions.ts";
import { BoardClient, BoardServer, MAX_UNIX_SOCKET_PATH } from "../src/board/socket.ts";
import { type BoardPage, LocalBoard } from "../src/board/store.ts";
import { RpcChild, type RpcEvent } from "../src/controller/rpc.ts";
import type { BoardEntry } from "../src/types.ts";

const ROSTER = ["coordinator", "worker-1", "worker-2", "2fa-worker", "verifier"];
const makeTmp = (prefix = "swarm-proto-") => mkdtempSync(join(tmpdir(), prefix));
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parseMentions edge cases", () => {
	it("ignores tilde fences, 4-backtick fences and multi-backtick inline spans", () => {
		const text = [
			"Start @worker-1",
			"~~~python",
			"@worker-2 inside tilde fence",
			"~~~",
			"````markdown",
			"```py",
			"@verifier inside nested fence",
			"```",
			"````",
			"Inline ``@worker-2 and `@verifier` `` done, now @2fa-worker!",
		].join("\n");
		expect(parseMentions(text, ROSTER)).toEqual(["worker-1", "2fa-worker"]);
	});

	it("matches digit-prefixed roster member ids", () => {
		expect(parseMentions("Handing off to @2fa-worker and @2FA-WORKER.", ROSTER)).toEqual(["2fa-worker"]);
		expect(parseMentions("Port @8080 is not on roster.", ROSTER)).toEqual([]);
	});
});

describe("LocalBoard ordering, cursor safety and atomic persistence", () => {
	it("never advances a read cursor past board.last when since is ahead of last", () => {
		const dir = makeTmp();
		try {
			const board = new LocalBoard(dir, ROSTER, () => 1000);
			board.postSync("coordinator", { to: ["worker-1"], text: "first" });
			const page = board.readSync(99, "worker-1");
			expect(page).toEqual({ entries: [], last: 1 });
			expect(board.cursors.get("worker-1")).toBe(1);
			// A subsequent post #2 must stay unread for worker-1.
			const second = board.postSync("coordinator", { to: ["worker-1"], text: "second" });
			expect(second.seq).toBe(2);
			expect(board.unreadFor("worker-1")).toEqual([2]);
			// Direct markRead is clamped to board.last as well.
			board.markRead("worker-1", 500);
			expect(board.cursors.get("worker-1")).toBe(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("normalizes negative, zero and non-finite since and limit values in readSync", () => {
		const dir = makeTmp();
		try {
			const board = new LocalBoard(dir, ROSTER, () => 1000);
			board.postSync("coordinator", { text: "one" });
			board.postSync("coordinator", { text: "two" });
			board.postSync("coordinator", { text: "three" });
			// Negative limit must NOT invoke Array.slice(0, -1).
			expect(board.readSync(0, "worker-1", -1)).toEqual({ entries: [], last: 0 });
			expect(board.readSync(0, "worker-1", 0)).toEqual({ entries: [], last: 0 });
			expect(board.cursors.get("worker-1")).toBe(0);
			// Negative or NaN since reads from 0; NaN limit uses default 50.
			const all = board.readSync(-10, "worker-1", Number.NaN);
			expect(all.entries.map((e) => e.seq)).toEqual([1, 2, 3]);
			expect(all.last).toBe(3);
			expect(board.readSync(Number.NaN).entries).toHaveLength(3);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("resolves explicit draft.to recipients case-insensitively and validates ref", () => {
		const dir = makeTmp();
		try {
			const board = new LocalBoard(dir, ROSTER, () => 1000);
			const entry = board.postSync("worker-1", { to: ["@Verifier", "  COORDINATOR "], text: "ready" });
			expect(entry.to).toEqual(["verifier", "coordinator"]);
			expect(() => board.postSync("worker-1", { text: "bad ref", ref: -1 })).toThrow(/Invalid ref/);
			expect(() => board.postSync("worker-1", { text: "float ref", ref: 1.5 })).toThrow(/Invalid ref/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reloads CRLF/out-of-order board.jsonl monotonically and recovers truncated trailing line when requested", () => {
		const dir = makeTmp();
		try {
			const e3: BoardEntry = {
				seq: 5,
				ts: 3000,
				from: "verifier",
				to: ["worker-1"],
				kind: "message",
				text: "third",
				ref: 2,
			};
			const e1: BoardEntry = { seq: 2, ts: 1000, from: "worker-1", to: ["verifier"], kind: "message", text: "first" };
			writeFileSync(
				join(dir, "board.jsonl"),
				`${JSON.stringify(e3)}\r\n${JSON.stringify(e1)}\r\n{"seq":6,"ts":4000,"from":"worker-1`,
			);
			expect(() => new LocalBoard(dir, ROSTER)).toThrow(/board\.jsonl:3:/);
			const recovered = new LocalBoard(
				dir,
				ROSTER,
				() => 5000,
				{ wake: ["mention", "thread"] },
				{ recoverTruncated: true },
			);
			expect(recovered.entries.map((e) => e.seq)).toEqual([2, 5]);
			expect(recovered.last).toBe(5);
			expect(recovered.threadRoot(5)).toBe(2);
			const next = recovered.postSync("coordinator", { text: "follow up", ref: 5 });
			expect(next.seq).toBe(6);
			expect(next.wake?.sort()).toEqual(["verifier", "worker-1"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes metadata JSON atomically without leaving temp files behind", () => {
		const dir = makeTmp();
		try {
			const board = new LocalBoard(dir, ROSTER);
			board.writeJson("members.json", [{ id: "worker-1", state: "waiting" }]);
			board.writeJson("members.json", [{ id: "worker-1", state: "working" }]);
			expect(JSON.parse(readFileSync(join(dir, "members.json"), "utf8"))).toEqual([
				{ id: "worker-1", state: "working" },
			]);
			expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("BoardServer and BoardClient protocol reliability", () => {
	it("serializes pipelined requests per connection in strict FIFO order", async () => {
		const order: string[] = [];
		const server = new BoardServer(async (_member, req) => {
			order.push(`start:${req.op}`);
			if (req.op === "post") {
				await delay(60);
				order.push("end:post");
				return {
					entry: { seq: 1, ts: 1, from: "worker-1", to: [], kind: "message", text: req.draft.text },
				};
			}
			order.push(`end:${req.op}`);
			return { parked: true, unread: [] };
		});
		const path = await server.listen();
		const client = new BoardClient(path, "worker-1");
		try {
			const [postReply, parkReply] = await Promise.all([
				client.request<{ entry: BoardEntry }>({ op: "post", draft: { text: "first" } }),
				client.request<{ parked: boolean; unread: BoardEntry[] }>({ op: "park" }),
			]);
			expect(postReply.entry.text).toBe("first");
			expect(parkReply.parked).toBe(true);
			expect(order).toEqual(["start:post", "end:post", "start:park", "end:park"]);
		} finally {
			client.close();
			await server.close();
		}
	});

	it("coalesces concurrent initial connect() calls onto a single socket", async () => {
		let connections = 0;
		const seen = new Set<Socket>();
		const dir = makeTmp();
		const sockPath = process.platform === "win32" ? `\\\\.\\pipe\\pi-swarm-test-${Date.now()}` : join(dir, "test.sock");
		const rawServer = createServer((sock) => {
			connections++;
			seen.add(sock);
			let buf = "";
			sock.setEncoding("utf8");
			sock.on("data", (chunk: string) => {
				buf += chunk;
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const w = JSON.parse(buf.slice(0, i)) as { id: number };
					buf = buf.slice(i + 1);
					sock.write(`${JSON.stringify({ id: w.id, ok: true, result: { parked: true, unread: [] } })}\r\n`);
				}
			});
		});
		await new Promise<void>((res) => rawServer.listen(sockPath, () => res()));
		const client = new BoardClient(sockPath, "worker-1");
		try {
			const replies = await Promise.all([
				client.request({ op: "park" }),
				client.request({ op: "park" }),
				client.request({ op: "park" }),
			]);
			expect(replies).toHaveLength(3);
			expect(connections).toBe(1);
		} finally {
			client.close();
			for (const s of seen) s.destroy();
			await new Promise<void>((res) => rawServer.close(() => res()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects malformed frames on the server without breaking subsequent valid requests", async () => {
		const board = new LocalBoard(makeTmp(), ROSTER);
		const server = new BoardServer((member, req) => {
			if (req.op === "read") return { page: board.readSync(req.since ?? 0, member, req.limit) };
			return { parked: true, unread: [] };
		});
		const path = await server.listen();
		try {
			const sock = createConnection(path);
			await new Promise<void>((res) => sock.once("connect", () => res()));
			const replies: { id: number; ok: boolean; error?: string; result?: { page: BoardPage } }[] = [];
			let buf = "";
			sock.setEncoding("utf8");
			const done = new Promise<void>((res) => {
				sock.on("data", (chunk: string) => {
					buf += chunk;
					for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
						replies.push(JSON.parse(buf.slice(0, i)));
						buf = buf.slice(i + 1);
						if (replies.length === 3) res();
					}
				});
			});
			sock.write("not-json\r\n");
			sock.write(`${JSON.stringify({ id: 7, member: "worker-1", req: { op: "bogus" } })}\r\n`);
			sock.write(`${JSON.stringify({ id: 8, member: "worker-1", req: { op: "read" } })}\r\n`);
			await done;
			sock.destroy();
			expect(replies[0]).toMatchObject({ id: 0, ok: false });
			expect(replies[1]).toMatchObject({ id: 7, ok: false, error: "Invalid board request" });
			expect(replies[2]).toMatchObject({ id: 8, ok: true, result: { page: { entries: [], last: 0 } } });
		} finally {
			await server.close();
			rmSync(board.dir, { recursive: true, force: true });
		}
	});

	it("handles client timeout, corrupt server replies and client disconnect during async handler", async () => {
		let releaseSlow: (() => void) | undefined;
		const server = new BoardServer(async (_member, req) => {
			if (req.op === "park" && req.reason === "slow") {
				await new Promise<void>((res) => {
					releaseSlow = res;
				});
			}
			return { parked: true, unread: [] };
		});
		const path = await server.listen();
		const client = new BoardClient(path, "worker-1", { timeoutMs: 50 });
		try {
			await expect(client.request({ op: "park", reason: "slow" })).rejects.toThrow(/timed out/);
			// Disconnect mid-handler, then let the handler resolve: server must not throw on write.
			client.close();
			releaseSlow?.();
			await delay(20);
			// Reconnecting with a fresh request succeeds cleanly.
			expect(await client.request({ op: "park" })).toEqual({ parked: true, unread: [] });
		} finally {
			client.close();
			await server.close();
		}

		// Corrupt server reply rejects pending request cleanly instead of throwing uncaught.
		const dir = makeTmp();
		const badPath = process.platform === "win32" ? `\\\\.\\pipe\\pi-swarm-bad-${Date.now()}` : join(dir, "bad.sock");
		const badServer = createServer((sock) => {
			sock.once("data", () => {
				sock.write("{corrupt-json\n");
			});
		});
		await new Promise<void>((res) => badServer.listen(badPath, () => res()));
		const badClient = new BoardClient(badPath, "worker-1");
		try {
			await expect(badClient.request({ op: "park" })).rejects.toThrow(/Malformed reply/);
		} finally {
			badClient.close();
			await new Promise<void>((res) => badServer.close(() => res()));
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"cleans up socket directory on close and rejects overly long Unix socket paths cleanly",
		async () => {
			const base = makeTmp();
			try {
				const server = new BoardServer(() => ({ parked: true, unread: [] }), { baseDir: base });
				const sockPath = await server.listen();
				const sockDir = dirname(sockPath);
				expect(existsSync(sockPath)).toBe(true);
				// Calling close() concurrently and repeatedly is safe and removes the directory.
				await Promise.all([server.close(), server.close()]);
				await server.close();
				expect(existsSync(sockDir)).toBe(false);

				// Deep baseDir exceeding POSIX sun_path limit fails cleanly without leaking a temp folder.
				const deep = join(base, "a".repeat(50), "b".repeat(50));
				mkdirSync(deep, { recursive: true });
				expect(deep.length).toBeGreaterThan(MAX_UNIX_SOCKET_PATH);
				const tooLong = new BoardServer(() => ({ parked: true, unread: [] }), { baseDir: deep });
				await expect(tooLong.listen()).rejects.toThrow(/Unix socket path is too long.*TMPDIR/);
				expect(readdirSync(deep)).toEqual([]);
			} finally {
				rmSync(base, { recursive: true, force: true });
			}
		},
	);
});

describe("RpcChild stream flush, pipe error and shutdown reliability", () => {
	it("flushes a final stdout line without a trailing newline and handles CRLF", async () => {
		const events: RpcEvent[] = [];
		const exited = new Promise<number | null>((res) => {
			const child = new RpcChild({
				command: process.execPath,
				args: [
					"-e",
					'process.stdout.write(JSON.stringify({type:"first"}) + "\\r\\n" + JSON.stringify({type:"final"}));',
				],
				cwd: process.cwd(),
				env: process.env,
				onEvent: (e) => events.push(e),
				onExit: (code) => res(code),
			});
			child.start();
		});
		expect(await exited).toBe(0);
		expect(events.map((e) => e.type)).toEqual(["first", "final"]);
	});

	it("rejects send() promptly after exit and makes concurrent stop() idempotent", async () => {
		let exitCode: number | null | undefined;
		const child = new RpcChild({
			command: process.execPath,
			args: [
				"-e",
				'process.stdin.on("data", d => { const m = JSON.parse(d.toString().trim()); process.stdout.write(JSON.stringify({type:"response",id:m.id,success:true,data:{ok:true}}) + "\\n"); });',
			],
			cwd: process.cwd(),
			env: process.env,
			onEvent: () => {},
			onExit: (code) => {
				exitCode = code;
			},
			timeoutMs: 5000,
		});
		child.start();
		expect(await child.send<{ ok: boolean }>({ type: "ping" })).toEqual({ ok: true });
		await Promise.all([child.stop(500), child.stop(500)]);
		await child.stop(500);
		expect(child.exited).toBe(true);
		expect(exitCode).not.toBeUndefined();
		await expect(child.send({ type: "ping" })).rejects.toThrow(/not running/);
	});
});
