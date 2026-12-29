// Members talk to the controller's board over local IPC, one JSON object per line.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardEntry, MemberId } from "../types.ts";
import type { BoardDraft, BoardPage } from "./store.ts";

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
/** Conservative POSIX `sun_path` limit (macOS is 104 bytes including NUL). */
export const MAX_UNIX_SOCKET_PATH = 100;

export interface BoardServerOptions {
	/** Parent directory for the private Unix socket folder (POSIX only; default `os.tmpdir()`). */
	baseDir?: string;
	/** Maximum buffered line length per connection, in bytes (default 16 MiB). */
	maxLineBytes?: number;
}

export interface BoardClientOptions {
	/** Optional per-request timeout in milliseconds. */
	timeoutMs?: number;
	/** Maximum buffered reply line length, in bytes (default 16 MiB). */
	maxLineBytes?: number;
}

export type BoardRequest =
	/**
	 * `tested`: the commit the member's checkout was at when its last bash command ended (none: no
	 * command yet), so a sign-off counts only for a commit that was there while something ran.
	 */
	| {
			op: "post";
			draft: BoardDraft;
			tested?: string;
			/**
			 * Without git: the member's folder (file fingerprints by path, see folderFiles) just before
			 * its last bash command started and just after it ended, so a sign-off counts only for files
			 * that were there, unchanged, the whole time the command ran.
			 */
			ran?: { before: Record<string, string>; after: Record<string, string> };
	  }
	| { op: "read"; since?: number; limit?: number }
	| { op: "park"; reason?: string };

/** A reply; `note` is a line from the controller for the member (where its checkout is, say). */
export type BoardReply = ({ entry: BoardEntry } | { page: BoardPage } | { parked: boolean; unread: BoardEntry[] }) & {
	note?: string;
};

export type BoardHandler = (member: MemberId, req: BoardRequest) => Promise<BoardReply> | BoardReply;

interface Wire {
	id: number;
	member: MemberId;
	req: BoardRequest;
}

interface ReplyWire {
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
}

function isValidWire(v: unknown): v is Wire {
	if (v === null || typeof v !== "object") return false;
	const w = v as Partial<Wire>;
	if (typeof w.id !== "number" || !Number.isFinite(w.id)) return false;
	if (typeof w.member !== "string" || !w.member) return false;
	if (w.req === null || typeof w.req !== "object") return false;
	const op = (w.req as { op?: unknown }).op;
	return op === "post" || op === "read" || op === "park";
}

function isValidReply(v: unknown): v is ReplyWire {
	if (v === null || typeof v !== "object") return false;
	const r = v as Partial<ReplyWire>;
	return typeof r.id === "number" && Number.isFinite(r.id) && typeof r.ok === "boolean";
}

export class BoardServer {
	private server: Server | undefined;
	private dir: string | undefined;
	private closing: Promise<void> | undefined;
	private sockets = new Set<Socket>();
	private maxLineBytes: number;
	private baseDir: string | undefined;
	path = "";

	constructor(
		private handler: BoardHandler,
		opts: BoardServerOptions = {},
	) {
		this.baseDir = opts.baseDir;
		this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
	}

	async listen(): Promise<string> {
		if (this.server) return this.path;
		this.closing = undefined;
		if (process.platform === "win32") {
			// Windows removes the named pipe when the last handle closes.
			this.path = `\\\\.\\pipe\\pi-swarm-${randomUUID()}`;
		} else {
			// Keep the Unix socket inside a private directory (mode 0700). Fall back to a shorter
			// name when TMPDIR is deep so the path stays within POSIX sun_path limits.
			const base = this.baseDir ?? tmpdir();
			const longEstimate = Buffer.byteLength(join(base, "pi-swarm-XXXXXX", "board.sock"), "utf8");
			const prefix = longEstimate > MAX_UNIX_SOCKET_PATH ? "ps-" : "pi-swarm-";
			const sockName = longEstimate > MAX_UNIX_SOCKET_PATH ? "b.sock" : "board.sock";
			this.dir = mkdtempSync(join(base, prefix));
			this.path = join(this.dir, sockName);
			const len = Buffer.byteLength(this.path, "utf8");
			if (len > MAX_UNIX_SOCKET_PATH) {
				const badPath = this.path;
				rmSync(this.dir, { recursive: true, force: true });
				this.dir = undefined;
				this.path = "";
				throw new Error(
					`Unix socket path is too long (${len} bytes; max ${MAX_UNIX_SOCKET_PATH}): ${badPath}. Set TMPDIR to a shorter directory.`,
				);
			}
		}
		const server = createServer((sock) => this.accept(sock));
		try {
			await new Promise<void>((res, rej) => {
				const onError = (err: Error) => rej(err);
				server.once("error", onError);
				server.listen(this.path, () => {
					server.off("error", onError);
					// Keep an error listener attached after bind so transient errors never crash the host.
					server.on("error", () => {});
					res();
				});
			});
		} catch (err) {
			server.close();
			if (this.dir) {
				rmSync(this.dir, { recursive: true, force: true });
				this.dir = undefined;
			}
			this.path = "";
			throw err;
		}
		this.server = server;
		return this.path;
	}

	private accept(sock: Socket): void {
		this.sockets.add(sock);
		sock.on("close", () => this.sockets.delete(sock));
		sock.on("error", () => {});
		let buf = "";
		// Serialize requests on each connection in arrival order so pipelined calls (e.g. post then park)
		// never overtake one another while an async handler awaits git or disk work.
		let tail: Promise<void> = Promise.resolve();
		sock.setEncoding("utf8");
		sock.on("data", (chunk: string) => {
			buf += chunk;
			if (Buffer.byteLength(buf, "utf8") > this.maxLineBytes) {
				this.writeReply(sock, { id: 0, ok: false, error: "Board request exceeded max frame size" });
				sock.destroy();
				buf = "";
				return;
			}
			for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
				const line = buf.slice(0, i).replace(/\r$/, "");
				buf = buf.slice(i + 1);
				if (line.trim()) tail = tail.then(() => this.answer(sock, line));
			}
		});
	}

	private writeReply(sock: Socket, reply: ReplyWire): void {
		if (sock.destroyed || !sock.writable) return;
		try {
			sock.write(`${JSON.stringify(reply)}\n`);
		} catch {}
	}

	private async answer(sock: Socket, line: string): Promise<void> {
		let id = 0;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (parsed !== null && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "number") {
				id = (parsed as { id: number }).id;
			}
			if (!isValidWire(parsed)) throw new Error("Invalid board request");
			const result = await this.handler(parsed.member, parsed.req);
			this.writeReply(sock, { id: parsed.id, ok: true, result });
		} catch (err) {
			this.writeReply(sock, { id, ok: false, error: err instanceof Error ? err.message : String(err) });
		}
	}

	async close(): Promise<void> {
		this.closing ??= (async () => {
			for (const s of this.sockets) s.destroy();
			this.sockets.clear();
			const server = this.server;
			this.server = undefined;
			if (server) await new Promise<void>((res) => server.close(() => res()));
			const dir = this.dir;
			this.dir = undefined;
			this.path = "";
			if (dir) rmSync(dir, { recursive: true, force: true });
		})();
		await this.closing;
	}
}

/** The member side: one connection, requests matched to replies by id. */
export class BoardClient {
	private sock: Socket | undefined;
	private connecting: Promise<Socket> | undefined;
	private seq = 0;
	private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void; timer?: NodeJS.Timeout }>();
	private timeoutMs: number | undefined;
	private maxLineBytes: number;

	constructor(
		private path: string,
		readonly member: MemberId,
		opts: BoardClientOptions = {},
	) {
		this.timeoutMs = opts.timeoutMs;
		this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
	}

	private rejectPending(err: Error): void {
		for (const p of this.pending.values()) {
			if (p.timer) clearTimeout(p.timer);
			p.rej(err);
		}
		this.pending.clear();
	}

	private connect(): Promise<Socket> {
		if (this.sock && !this.sock.destroyed && !this.connecting) return Promise.resolve(this.sock);
		if (this.connecting) return this.connecting;
		const promise = new Promise<Socket>((res, rej) => {
			const sock = createConnection(this.path);
			this.sock = sock;
			let settled = false;
			let buf = "";
			sock.setEncoding("utf8");
			const clearConnection = () => {
				if (this.connecting === promise) this.connecting = undefined;
				if (this.sock === sock) this.sock = undefined;
			};
			sock.once("connect", () => {
				if (this.connecting === promise) this.connecting = undefined;
				settled = true;
				res(sock);
			});
			sock.on("error", (err) => {
				clearConnection();
				if (!settled) {
					settled = true;
					rej(err);
				}
				this.rejectPending(err);
			});
			sock.on("close", () => {
				clearConnection();
				const err = new Error("The swarm board closed");
				if (!settled) {
					settled = true;
					rej(err);
				}
				this.rejectPending(err);
			});
			sock.on("data", (chunk: string) => {
				buf += chunk;
				if (Buffer.byteLength(buf, "utf8") > this.maxLineBytes) {
					this.rejectPending(new Error("Board reply exceeded max frame size"));
					sock.destroy();
					buf = "";
					return;
				}
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const raw = buf.slice(0, i).replace(/\r$/, "");
					buf = buf.slice(i + 1);
					if (!raw.trim()) continue;
					let msg: unknown;
					try {
						msg = JSON.parse(raw);
					} catch {
						this.rejectPending(new Error("Malformed reply from the swarm board"));
						sock.destroy();
						return;
					}
					if (!isValidReply(msg)) {
						this.rejectPending(new Error("Invalid reply frame from the swarm board"));
						sock.destroy();
						return;
					}
					const p = this.pending.get(msg.id);
					if (!p) continue;
					this.pending.delete(msg.id);
					if (p.timer) clearTimeout(p.timer);
					if (msg.ok) p.res(msg.result);
					else p.rej(new Error(msg.error ?? "board error"));
				}
			});
		});
		this.connecting = promise;
		return promise;
	}

	async request<T extends BoardReply>(req: BoardRequest): Promise<T> {
		const sock = await this.connect();
		if (sock.destroyed || !sock.writable) throw new Error("The swarm board closed");
		const id = ++this.seq;
		return new Promise<T>((res, rej) => {
			let timer: NodeJS.Timeout | undefined;
			if (this.timeoutMs !== undefined && this.timeoutMs > 0) {
				timer = setTimeout(() => {
					const p = this.pending.get(id);
					if (!p) return;
					this.pending.delete(id);
					p.rej(new Error(`Board request ${req.op} timed out after ${this.timeoutMs}ms`));
				}, this.timeoutMs);
				timer.unref?.();
			}
			this.pending.set(id, { res: res as (v: unknown) => void, rej, timer });
			sock.write(`${JSON.stringify({ id, member: this.member, req } satisfies Wire)}\n`, (err) => {
				if (!err) return;
				const p = this.pending.get(id);
				if (!p) return;
				this.pending.delete(id);
				if (p.timer) clearTimeout(p.timer);
				p.rej(err);
			});
		});
	}

	close(): void {
		const sock = this.sock;
		this.sock = undefined;
		this.connecting = undefined;
		this.rejectPending(new Error("The swarm board closed"));
		sock?.destroy();
	}
}
