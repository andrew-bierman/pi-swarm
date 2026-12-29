// The local board. The controller is its only writer: it appends to board.jsonl and keeps
// plan.json, members.json and results.json beside it. Members reach it through the socket server.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BoardRules } from "../policy.ts";
import type { BoardEntry, MemberId, PostKind } from "../types.ts";
import { parseMentions } from "./mentions.ts";

export interface BoardDraft {
	to?: MemberId[];
	kind?: PostKind;
	text: string;
	ref?: number;
}

export interface BoardPage {
	entries: BoardEntry[];
	last: number;
}

export interface BoardStatus {
	posts: number;
	cursors: Record<MemberId, number>;
	unread: Record<MemberId, number[]>;
}

export interface BoardStoreOptions {
	/**
	 * Tolerate a truncated trailing line in `board.jsonl` on reload (e.g. after an abrupt crash)
	 * instead of throwing. Corrupt lines earlier in the file still throw.
	 */
	recoverTruncated?: boolean;
}

/** The board's storage seam: a hosted board can replace the local one later. */
export interface BoardBackend {
	post(author: BoardEntry["from"], message: BoardDraft): Promise<BoardEntry>;
	read(since: number, reader?: MemberId): Promise<BoardPage>;
	status(): Promise<BoardStatus>;
	subscribe(wake: (entry: BoardEntry) => void): () => void;
}

export class LocalBoard implements BoardBackend {
	readonly entries: BoardEntry[] = [];
	readonly cursors = new Map<MemberId, number>();
	private bySeq = new Map<number, BoardEntry>();
	private rosterByLower: Map<string, MemberId>;
	private maxSeq = 0;
	private listeners = new Set<(e: BoardEntry) => void>();
	readonly file: string;

	constructor(
		readonly dir: string,
		readonly roster: MemberId[],
		private clock: () => number = Date.now,
		readonly rules: BoardRules = { wake: ["mention"] },
		options: BoardStoreOptions = {},
	) {
		mkdirSync(dir, { recursive: true });
		this.file = join(dir, "board.jsonl");
		this.rosterByLower = new Map(roster.map((id) => [id.toLowerCase(), id]));
		if (existsSync(this.file)) {
			const rawLines = readFileSync(this.file, "utf8").split(/\r?\n/);
			const nonEmpty: { line: string; lineNo: number }[] = [];
			for (let i = 0; i < rawLines.length; i++) {
				const trimmed = rawLines[i]!.trim();
				if (trimmed) nonEmpty.push({ line: trimmed, lineNo: i + 1 });
			}
			for (let i = 0; i < nonEmpty.length; i++) {
				const { line, lineNo } = nonEmpty[i]!;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch (err) {
					if (options.recoverTruncated && i === nonEmpty.length - 1) break;
					throw new Error(`board.jsonl:${lineNo}: ${err instanceof Error ? err.message : String(err)}`);
				}
				if (
					parsed === null ||
					typeof parsed !== "object" ||
					!Number.isInteger((parsed as BoardEntry).seq) ||
					(parsed as BoardEntry).seq < 1
				) {
					if (options.recoverTruncated && i === nonEmpty.length - 1) break;
					throw new Error(`board.jsonl:${lineNo}: invalid board entry`);
				}
				const entry = parsed as BoardEntry;
				this.entries.push(entry);
				this.bySeq.set(entry.seq, entry);
				if (entry.seq > this.maxSeq) this.maxSeq = entry.seq;
			}
			// Keep entries ordered by seq so reads and `last` stay consistent after manual or partial edits.
			for (let i = 1; i < this.entries.length; i++) {
				if (this.entries[i]!.seq < this.entries[i - 1]!.seq) {
					this.entries.sort((a, b) => a.seq - b.seq);
					break;
				}
			}
		}
		for (const id of roster) this.cursors.set(id, 0);
	}

	get last(): number {
		return this.maxSeq;
	}

	/** Mentioned roster members: explicit recipients plus @names in the text, minus the author. */
	recipients(entry: Pick<BoardEntry, "from" | "to" | "text">): MemberId[] {
		const ids = [...entry.to, ...parseMentions(entry.text, this.roster)];
		return [...new Set(ids)].filter((id) => id !== entry.from && this.roster.includes(id));
	}

	/** Members a post wakes: its recipients, plus its thread or every member under the wake rules. */
	wakeesFor(entry: Pick<BoardEntry, "from" | "to" | "ref">): MemberId[] {
		const ids = new Set(entry.to);
		if (this.rules.wake.includes("channel")) for (const id of this.roster) ids.add(id);
		if (this.rules.wake.includes("thread") && entry.ref) {
			const root = this.threadRoot(entry.ref);
			for (const e of this.entries) if (this.threadRoot(e.seq) === root) ids.add(e.from);
		}
		ids.delete(entry.from);
		return [...ids].filter((id) => this.roster.includes(id) && (id !== "monitor" || entry.to.includes(id)));
	}

	/** The first post of the thread `seq` belongs to, following `ref` links up (a reply to a reply included). */
	threadRoot(seq: number): number {
		const seen = new Set<number>();
		let cur = seq;
		for (;;) {
			const ref = this.bySeq.get(cur)?.ref;
			if (!ref || seen.has(ref)) return cur;
			seen.add(cur);
			cur = ref;
		}
	}

	/**
	 * The board rules for a member's own post, as an error the member can act on. The controller's
	 * posts (briefs, alerts) are not checked.
	 */
	checkRules(author: MemberId, text: string): void {
		const { maxLen, minPostGapS, maxPosts } = this.rules;
		const len = text.trim().length;
		if (maxLen && len > maxLen)
			throw new Error(
				`Post not sent: it is ${len} characters and the board allows ${maxLen}. Shorten it and post again.`,
			);
		const mine = this.entries.filter((e) => e.from === author && e.kind !== "brief");
		if (maxPosts && mine.length >= maxPosts)
			throw new Error(
				`Post not sent: you have used all ${maxPosts} of your posts in this run. Keep working without posting.`,
			);
		const last = mine.at(-1);
		if (minPostGapS && last) {
			const wait = Math.ceil(minPostGapS - (this.clock() - last.ts) / 1000);
			if (wait > 0)
				throw new Error(`Post not sent: wait ${wait}s; the board allows one post every ${minPostGapS}s per member.`);
		}
	}

	/** How many more posts `author` may make in this run under board.maxPosts (Infinity without it). */
	postsLeft(author: MemberId): number {
		const { maxPosts } = this.rules;
		if (!maxPosts) return Number.POSITIVE_INFINITY;
		return Math.max(0, maxPosts - this.entries.filter((e) => e.from === author && e.kind !== "brief").length);
	}

	postSync(author: BoardEntry["from"], draft: BoardDraft): BoardEntry {
		const text = draft.text.trim();
		if (!text) throw new Error("post_message needs some text");
		const rawTo = (draft.to ?? []).map((t) => t.trim().replace(/^@/, "")).filter(Boolean);
		const unknown: string[] = [];
		const to: MemberId[] = [];
		for (const t of rawTo) {
			const canonical = this.rosterByLower.get(t.toLowerCase());
			if (!canonical) unknown.push(t);
			else to.push(canonical);
		}
		if (unknown.length) throw new Error(`Unknown member ${unknown.map((u) => `@${u}`).join(", ")}`);
		if (draft.ref !== undefined && draft.ref !== 0 && (!Number.isInteger(draft.ref) || draft.ref < 1))
			throw new Error(`Invalid ref ${draft.ref}: must be a positive post number`);
		const entry: BoardEntry = {
			seq: this.maxSeq + 1,
			ts: this.clock(),
			from: author,
			to,
			kind: draft.kind ?? "message",
			text,
			...(draft.ref ? { ref: draft.ref } : {}),
		};
		entry.to = this.recipients(entry);
		const wake = this.wakeesFor(entry);
		if (wake.length !== entry.to.length || wake.some((id) => !entry.to.includes(id))) entry.wake = wake;
		appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
		this.entries.push(entry);
		this.bySeq.set(entry.seq, entry);
		this.maxSeq = entry.seq;
		// Posting does not advance the author's read cursor: a mention that arrived after its last
		// read must stay unread until it is read or delivered.
		for (const l of this.listeners) l(entry);
		return entry;
	}

	async post(author: BoardEntry["from"], draft: BoardDraft): Promise<BoardEntry> {
		return this.postSync(author, draft);
	}

	readSync(since: number, reader?: MemberId, limit = 50): BoardPage {
		const from = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0;
		const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 50;
		const entries = max === 0 ? [] : this.entries.filter((e) => e.seq > from).slice(0, max);
		const last = entries.at(-1)?.seq ?? Math.min(from, this.last);
		if (reader) this.markRead(reader, last);
		return { entries, last };
	}

	async read(since: number, reader?: MemberId): Promise<BoardPage> {
		return this.readSync(since, reader);
	}

	markRead(member: MemberId, seq: number): void {
		if (!Number.isFinite(seq)) return;
		const clamped = Math.min(Math.max(0, Math.floor(seq)), this.last);
		this.cursors.set(member, Math.max(this.cursors.get(member) ?? 0, clamped));
	}

	/** Posts addressed to `member` after its read cursor. */
	unreadFor(member: MemberId): number[] {
		const cursor = this.cursors.get(member) ?? 0;
		return this.entries.filter((e) => e.seq > cursor && (e.wake ?? e.to).includes(member)).map((e) => e.seq);
	}

	async status(): Promise<BoardStatus> {
		return {
			posts: this.entries.length,
			cursors: Object.fromEntries(this.cursors),
			unread: Object.fromEntries(this.roster.map((id) => [id, this.unreadFor(id)])),
		};
	}

	subscribe(wake: (entry: BoardEntry) => void): () => void {
		this.listeners.add(wake);
		return () => this.listeners.delete(wake);
	}

	writeJson(name: "plan.json" | "members.json" | "results.json", data: unknown): void {
		const target = join(this.dir, name);
		const tmp = join(this.dir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
		try {
			writeFileSync(tmp, `${JSON.stringify(data, null, "\t")}\n`);
			renameSync(tmp, target);
		} catch (err) {
			rmSync(tmp, { force: true });
			throw err;
		}
	}
}
