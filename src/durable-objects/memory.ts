import { DurableObject } from "cloudflare:workers";

/**
 * UniiChat-style, per-user persistent agent memory.
 *
 * Storage model:
 *   - events: immutable source messages (never compacted or deleted)
 *   - nodes: binary summary tree; a node (level, index) covers 2 ** level events
 *   - compaction_queue: durable work queue for summaries requiring an LLM
 *   - meta.view_parts: persisted context projection
 *
 * A short leaf / parent is stored verbatim. A node whose source exceeds 512 UTF-8
 * bytes is summarized asynchronously through the MEMORY_COMPACTOR service binding.
 * The compactor contract is POST /summarize with JSON { prompt, maxBytes, ... } and
 * a response containing either { text: string } or plain text.
 *
 * This class is deliberately independent of ATProto authentication and PDS writes.
 * Route an authenticated user's request to idFromName(their verified DID). The DO
 * is that user's durable memory engine; an ATProto repository adapter can replicate
 * app.memory.* records without coupling the binary-tree algorithm to ATProto.
 *
 * Public instance methods are callable over Cloudflare RPC; every helper is
 * `#`-private so it is not part of the wire contract.
 */

export interface AgentMemoryEnv {
  MEMORY_COMPACTOR?: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

type Part = { l: number; i: number };
type NodeRow = {
  level: number;
  node_index: number;
  start_id: number;
  end_id: number;
  status: "ready" | "pending";
  text: string | null;
};
type EventRow = {
  id: number;
  kind: string;
  text: string;
  author: string | null;
  created_at: string;
  metadata_json: string | null;
};
type Candidate = {
  d: number;
  k: number;
  a: Part;
  b: Part;
  parentSize: number;
};
type MemoryEventInput = {
  kind?: string;
  text: string;
  author?: string;
  createdAt?: string;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
};
type MemoryEvent = {
  id: number;
  kind: string;
  text: string;
  author: string | null;
  createdAt: string;
  metadata: Record<string, unknown> | null;
};

type CompactionJob = {
  id: number;
  level: number;
  node_index: number;
  attempts: number;
  start_id: number;
  end_id: number;
};

const NODE_BYTES = 512;
const VIEW_HIGH_BYTES = 128_000;
const COMPACTOR_CONTEXT_BYTES = 32_000;
const MAX_EVENT_BYTES = 1_000_000;
const MAX_BATCH = 100;
const WAIT = "(not summarized yet: zoom it)";
const encoder = new TextEncoder();

export class AgentMemory extends DurableObject<AgentMemoryEnv> {
  readonly #sql: DurableObjectState["storage"]["sql"];

  constructor(ctx: DurableObjectState, env: AgentMemoryEnv) {
    super(ctx, env);
    this.#sql = ctx.storage.sql;

    // Schema creation must finish before the first RPC is admitted.
    this.ctx.blockConcurrencyWhile(async () => {
      this.#migrate();
    });
  }

  // ---------------------------------------------------------------------------
  // Public RPC surface
  // ---------------------------------------------------------------------------

  /** Append one or more immutable events. Returns the stored events plus the count. */
  async append(
    body: { events?: MemoryEventInput[] } | MemoryEventInput,
  ): Promise<{ events: MemoryEvent[]; count: number }> {
    const inputs = Array.isArray((body as { events?: MemoryEventInput[] }).events)
      ? (body as { events: MemoryEventInput[] }).events
      : [body as MemoryEventInput];

    if (inputs.length < 1 || inputs.length > MAX_BATCH) {
      throw new Error(`events must contain between 1 and ${MAX_BATCH} items`);
    }

    for (const input of inputs) {
      if (!input || typeof input.text !== "string") throw new Error("Each event requires text");
      if (byteLength(input.text) > MAX_EVENT_BYTES) {
        throw new Error(`Each event must be at most ${MAX_EVENT_BYTES} UTF-8 bytes`);
      }
      if (input.kind !== undefined && (typeof input.kind !== "string" || input.kind.length > 64)) {
        throw new Error("kind must be a string of at most 64 characters");
      }
      if (
        input.author !== undefined &&
        (typeof input.author !== "string" || input.author.length > 512)
      ) {
        throw new Error("author must be a string of at most 512 characters");
      }
      if (
        input.createdAt !== undefined &&
        (typeof input.createdAt !== "string" || !Number.isFinite(Date.parse(input.createdAt)))
      ) {
        throw new Error("createdAt must be a valid date string");
      }
      if (
        input.idempotencyKey !== undefined &&
        (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length > 256)
      ) {
        throw new Error("idempotencyKey must be a string of at most 256 characters");
      }
      if (
        input.metadata !== undefined &&
        (typeof input.metadata !== "object" ||
          input.metadata === null ||
          Array.isArray(input.metadata))
      ) {
        throw new Error("metadata must be an object");
      }
    }

    const inserted: MemoryEvent[] = [];
    this.ctx.storage.transactionSync(() => {
      let count = Number(this.#getMeta("count") ?? "0");

      for (const input of inputs) {
        if (input.idempotencyKey) {
          const existing = this.#sql
            .exec<EventRow>("SELECT * FROM events WHERE idempotency_key = ?", input.idempotencyKey)
            .toArray()[0];
          if (existing) {
            inserted.push(this.#toEvent(existing));
            continue;
          }
        }

        const id = count++;
        const kind = input.kind ?? "message";
        const createdAt = input.createdAt ?? new Date().toISOString();
        const author = input.author ?? null;
        const metadataJson = input.metadata === undefined ? null : JSON.stringify(input.metadata);

        this.#sql.exec(
          `
          INSERT INTO events (id, kind, text, author, created_at, metadata_json, idempotency_key)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `,
          id,
          kind,
          input.text,
          author,
          createdAt,
          metadataJson,
          input.idempotencyKey ?? null,
        );

        const event: EventRow = {
          id,
          kind,
          text: input.text,
          author,
          created_at: createdAt,
          metadata_json: metadataJson,
        };
        inserted.push(this.#toEvent(event));

        const leafText = `${kind}: ${input.text}`;
        const ready = byteLength(leafText) <= NODE_BYTES;
        this.#sql.exec(
          `
          INSERT INTO nodes (level, node_index, start_id, end_id, status, text, updated_at)
          VALUES (0, ?, ?, ?, ?, ?, ?)
        `,
          id,
          id,
          id,
          ready ? "ready" : "pending",
          ready ? leafText : null,
          createdAt,
        );

        if (!ready) this.#enqueueNode(0, id);
        else this.#materializeAncestors(0, id);
      }

      this.#setMeta("count", String(count));
      this.#fitView(true);
    });

    await this.#scheduleNextCompaction(25);
    return {
      events: inserted,
      count: Number(this.#getMeta("count") ?? "0"),
    };
  }

  /** Current serialized view of all durable memory, folded into 4-line blocks. */
  view(): {
    count: number;
    bytes: number;
    lines: Array<{ id: number; n: number; level: number; text: string }>;
    blocks: Array<{ text: string; cache: boolean }>;
    text: string;
  } {
    const count = Number(this.#getMeta("count") ?? "0");
    const parts = this.#getViewParts();
    const lines = parts.flatMap((part) => {
      const node = this.#getNode(part.l, part.i);
      if (!node) return [];
      const [id, n] = span(part);
      return [{ id, n, level: part.l, text: node.text }];
    });

    const blocks: Array<{ text: string; cache: boolean }> = [];
    const whole = Math.floor(lines.length / 4);
    blocks.push({ text: "<chat>\n", cache: whole === 0 });
    for (let i = 0; i < whole; i++) {
      blocks.push({
        text:
          lines
            .slice(i * 4, (i + 1) * 4)
            .map(formatLine)
            .join("\n") + "\n",
        cache: i === whole - 1,
      });
    }
    blocks.push({
      text:
        lines
          .slice(whole * 4)
          .map(formatLine)
          .join("\n") +
        (lines.length > whole * 4 ? "\n" : "") +
        "</chat>\n",
      cache: false,
    });

    return {
      count,
      bytes: lines.reduce((sum, line) => sum + byteLength(line.text), 0),
      lines,
      blocks,
      text: blocks.map((block) => block.text).join(""),
    };
  }

  /**
   * Zoom into a range. For n === 1 returns the raw event; for larger n returns
   * the two children summaries.
   */
  zoom(
    id: number,
    n: number,
  ):
    | { id: number; n: number; event: MemoryEvent }
    | {
        id: number;
        n: number;
        level: number;
        children: Array<{
          id: number;
          n: number;
          level: number;
          status: "ready" | "pending";
          text: string;
        }>;
      } {
    if (
      !Number.isSafeInteger(id) ||
      !Number.isSafeInteger(n) ||
      id < 0 ||
      n < 1 ||
      !isPowerOfTwo(n)
    ) {
      throw new Error("zoom requires a non-negative id and a positive power-of-two n");
    }

    const count = Number(this.#getMeta("count") ?? "0");
    if (id % n !== 0 || id + n > count) {
      const rootSpans = roots(count)
        .map((part) => `[${span(part).join("..")}]`)
        .join(", ");
      throw new Error(`No memory range ${id}+${n}; roots: ${rootSpans}`);
    }

    if (n === 1) {
      const event = this.#getEvent(id);
      if (!event) throw new Error("Message not found");
      return { id, n, event };
    }

    const level = Math.log2(n);
    const index = id / n;
    const children = [
      { level: level - 1, index: index * 2 },
      { level: level - 1, index: index * 2 + 1 },
    ].map(({ level: childLevel, index: childIndex }) => {
      const child = this.#getNode(childLevel, childIndex);
      const childN = 2 ** childLevel;
      const childId = childIndex * childN;
      return {
        id: childId,
        n: childN,
        level: childLevel,
        status: (child ? "ready" : "pending") as "ready" | "pending",
        text: child?.text ?? WAIT,
      };
    });

    return { id, n, level, children };
  }

  /** Paginated raw events. */
  messages(from = 0, limit = 50): { events: MemoryEvent[]; next: number | null } {
    const fromNum = Math.max(0, Number(from));
    const limitNum = Math.min(200, Math.max(1, Number(limit)));
    if (!Number.isSafeInteger(fromNum) || !Number.isSafeInteger(limitNum))
      throw new Error("Invalid pagination");
    const rows = this.#sql
      .exec<EventRow>("SELECT * FROM events WHERE id >= ? ORDER BY id LIMIT ?", fromNum, limitNum)
      .toArray();
    return {
      events: rows.map((row) => this.#toEvent(row)),
      next: rows.length === limitNum ? rows[rows.length - 1].id + 1 : null,
    };
  }

  /** Single event lookup. */
  message(id: number): MemoryEvent {
    if (!Number.isSafeInteger(id) || id < 0) throw new Error("Invalid message id");
    const event = this.#getEvent(id);
    if (!event) throw new Error("Message not found");
    return event;
  }

  /** Substring search across raw event text. */
  search(q: string, limit = 20): { events: MemoryEvent[] } {
    const query = (q ?? "").trim();
    const limitNum = Math.min(100, Math.max(1, Number(limit)));
    if (!Number.isSafeInteger(limitNum)) throw new Error("Invalid limit");
    if (!query) throw new Error("q is required");
    if (query.length > 500) throw new Error("q must be at most 500 characters");
    const rows = this.#sql
      .exec<EventRow>(
        `
        SELECT * FROM events
        WHERE instr(lower(text), lower(?)) > 0
        ORDER BY id DESC
        LIMIT ?
      `,
        query,
        limitNum,
      )
      .toArray();
    return { events: rows.map((row) => this.#toEvent(row)) };
  }

  /** Raw node inspection by level. */
  nodes(
    level: number,
    from = 0,
    limit = 50,
  ): {
    nodes: Array<{
      id: number;
      n: number;
      level: number;
      index: number;
      status: "ready" | "pending";
      text: string | null;
    }>;
  } {
    const levelNum = Number(level);
    const fromNum = Math.max(0, Number(from));
    const limitNum = Math.min(200, Math.max(1, Number(limit)));
    if (
      !Number.isSafeInteger(levelNum) ||
      levelNum < 0 ||
      levelNum > 30 ||
      !Number.isSafeInteger(fromNum)
    ) {
      throw new Error("Invalid level or from");
    }
    const rows = this.#sql
      .exec<NodeRow>(
        `
        SELECT level, node_index, start_id, end_id, status, text
        FROM nodes WHERE level = ? AND node_index >= ?
        ORDER BY node_index LIMIT ?
      `,
        levelNum,
        fromNum,
        limitNum,
      )
      .toArray();
    return {
      nodes: rows.map((row) => ({
        id: row.start_id,
        n: row.end_id - row.start_id + 1,
        level: row.level,
        index: row.node_index,
        status: row.status,
        text: row.text,
      })),
    };
  }

  /** Lightweight status snapshot. */
  health(): { ok: boolean; count: number; builtNodes: number; queuedCompactions: number } {
    const count = Number(this.#getMeta("count") ?? "0");
    const queued =
      this.#sql
        .exec<{ count: number }>("SELECT count(*) AS count FROM compaction_queue")
        .toArray()[0]?.count ?? 0;
    const built =
      this.#sql
        .exec<{ count: number }>("SELECT count(*) AS count FROM nodes WHERE status = 'ready'")
        .toArray()[0]?.count ?? 0;
    return { ok: true, count, builtNodes: built, queuedCompactions: queued };
  }

  /** Cloudflare invokes this durable alarm to build one queued summary at a time. */
  async alarm(): Promise<void> {
    if (!this.env.MEMORY_COMPACTOR) return;

    const job = this.#sql
      .exec<CompactionJob>(`
        SELECT q.id, q.level, q.node_index, q.attempts, n.start_id, n.end_id
        FROM compaction_queue q
        JOIN nodes n ON n.level = q.level AND n.node_index = q.node_index
        ORDER BY q.id
        LIMIT 1
      `)
      .toArray()[0];

    if (!job) return;

    try {
      const source = this.#sourceFor(job.level, job.node_index);
      if (source === null) {
        // A malformed/orphaned queue item should not block the rest of the queue.
        this.#sql.exec("DELETE FROM compaction_queue WHERE id = ?", job.id);
        await this.#scheduleNextCompaction(25);
        return;
      }

      const context = this.#contextBefore(job.start_id, COMPACTOR_CONTEXT_BYTES);
      const summary = await this.#summarize(job, source, context);

      this.ctx.storage.transactionSync(() => {
        this.#sql.exec(
          `
          UPDATE nodes
          SET status = 'ready', text = ?, updated_at = ?
          WHERE level = ? AND node_index = ? AND status = 'pending'
        `,
          summary,
          new Date().toISOString(),
          job.level,
          job.node_index,
        );
        this.#sql.exec("DELETE FROM compaction_queue WHERE id = ?", job.id);
        this.#materializeAncestors(job.level, job.node_index);
        this.#fitView(false);
      });

      await this.#scheduleNextCompaction(25);
    } catch (error) {
      const attempts = job.attempts + 1;
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
      this.#sql.exec(
        "UPDATE compaction_queue SET attempts = ?, last_error = ? WHERE id = ?",
        attempts,
        message,
        job.id,
      );
      // Back off without losing the durable queue item.
      const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6));
      await this.#scheduleNextCompaction(delay);
    }
  }

  // ---------------------------------------------------------------------------
  // Private implementation
  // ---------------------------------------------------------------------------

  #migrate(): void {
    this.#sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        author TEXT,
        created_at TEXT NOT NULL,
        metadata_json TEXT,
        idempotency_key TEXT UNIQUE
      );

      CREATE TABLE IF NOT EXISTS nodes (
        level INTEGER NOT NULL,
        node_index INTEGER NOT NULL,
        start_id INTEGER NOT NULL,
        end_id INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('ready', 'pending')),
        text TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (level, node_index)
      );

      CREATE INDEX IF NOT EXISTS nodes_by_start ON nodes(start_id, end_id);

      CREATE TABLE IF NOT EXISTS compaction_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level INTEGER NOT NULL,
        node_index INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        UNIQUE(level, node_index)
      );
    `);

    if (this.#getMeta("count") === null) this.#setMeta("count", "0");
    if (this.#getMeta("view_parts") === null) this.#setMeta("view_parts", "[]");
    if (this.#getMeta("view_batch") === null) this.#setMeta("view_batch", "false");
    if (this.#getMeta("schema_version") === null) this.#setMeta("schema_version", "1");
  }

  async #summarize(job: CompactionJob, source: string, context: string): Promise<string> {
    const range = `${job.start_id}+${job.end_id - job.start_id + 1}`;
    const task =
      job.level === 0
        ? `Compress original event ${range} into one durable memory line.`
        : `Merge the two adjacent memory lines covering ${range} into one durable memory line.`;
    const basePrompt = [
      "You are a precise long-term memory compactor for an AI agent.",
      "Write exactly one self-contained line, at most 512 UTF-8 bytes.",
      "Preserve durable facts, user preferences, explicit instructions, corrections, decisions, constraints, names, commitments, and unresolved work.",
      "Prefer the user's own wording for important preferences and instructions.",
      "Do not invent details, infer sensitive attributes, or turn uncertainty into fact.",
      "Do not add a heading, bullets, or commentary.",
      task,
      context ? `<prior-memory>\n${context}\n</prior-memory>` : "",
      `<input>\n${source}\n</input>`,
    ]
      .filter(Boolean)
      .join("\n\n");

    let best = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      const prompt =
        attempt === 0
          ? basePrompt
          : `${basePrompt}\n\nYour previous answer was ${byteLength(best)} bytes. Rewrite the whole line to fit within 512 UTF-8 bytes. Remove lower-value details first.\n<previous-answer>${best}</previous-answer>`;
      const response = await this.env.MEMORY_COMPACTOR!.fetch(
        "https://memory-compactor/summarize",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            level: job.level,
            start: job.start_id,
            end: job.end_id,
            maxBytes: NODE_BYTES,
            context,
            source,
            prompt,
          }),
        },
      );
      if (!response.ok)
        throw new Error(
          `Compactor returned ${response.status}: ${(await response.text()).slice(0, 500)}`,
        );

      const body = await response.text();
      let candidate = body;
      try {
        const parsed = JSON.parse(body) as { text?: unknown; summary?: unknown };
        if (typeof parsed.text === "string") candidate = parsed.text;
        else if (typeof parsed.summary === "string") candidate = parsed.summary;
      } catch {
        // The service may return plain text.
      }
      candidate = candidate.trim();
      if (!candidate) continue;
      if (!best || byteLength(candidate) < byteLength(best)) best = candidate;
      if (byteLength(candidate) <= NODE_BYTES) return candidate;
    }

    // Keep the tree progressing if the model repeatedly ignores the ruler.
    return truncateUtf8(best || flatten(source), NODE_BYTES);
  }

  #sourceFor(level: number, index: number): string | null {
    if (level === 0) {
      const event = this.#getEvent(index);
      return event ? `${event.kind}: ${event.text}` : null;
    }
    const left = this.#getNode(level - 1, index * 2);
    const right = this.#getNode(level - 1, index * 2 + 1);
    return left && right ? `${left.text}\n${right.text}` : null;
  }

  /** Create every newly-complete ancestor while both children are available. */
  #materializeAncestors(level: number, index: number): void {
    while (level < 30) {
      const parentLevel = level + 1;
      const parentIndex = Math.floor(index / 2);
      const existing = this.#getNodeRow(parentLevel, parentIndex);
      if (existing) {
        if (existing.status !== "ready") return;
        level = parentLevel;
        index = parentIndex;
        continue;
      }

      const left = this.#getNode(level, parentIndex * 2);
      const right = this.#getNode(level, parentIndex * 2 + 1);
      if (!left || !right) return;

      const source = `${left.text}\n${right.text}`;
      const start = parentIndex * 2 ** parentLevel;
      const end = start + 2 ** parentLevel - 1;
      const ready = byteLength(source) <= NODE_BYTES;
      this.#sql.exec(
        `
        INSERT OR IGNORE INTO nodes (level, node_index, start_id, end_id, status, text, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
        parentLevel,
        parentIndex,
        start,
        end,
        ready ? "ready" : "pending",
        ready ? source : null,
        new Date().toISOString(),
      );

      if (!ready) {
        this.#enqueueNode(parentLevel, parentIndex);
        return;
      }

      level = parentLevel;
      index = parentIndex;
    }
  }

  #enqueueNode(level: number, index: number): void {
    this.#sql.exec(
      "INSERT OR IGNORE INTO compaction_queue (level, node_index) VALUES (?, ?)",
      level,
      index,
    );
  }

  async #scheduleNextCompaction(delayMs: number): Promise<void> {
    if (!this.env.MEMORY_COMPACTOR) return;
    const queued = this.#sql
      .exec<{ id: number }>("SELECT id FROM compaction_queue ORDER BY id LIMIT 1")
      .toArray()[0];
    if (queued) await this.ctx.storage.setAlarm(Date.now() + delayMs);
    else await this.ctx.storage.deleteAlarm();
  }

  #contextBefore(end: number, maxBytes: number): string {
    const parts = this.#getViewParts();
    const lines: string[] = [];
    let size = 0;
    for (const part of parts) {
      const [start, last] = span(part);
      if (last >= end) continue;
      const node = this.#getNode(part.l, part.i);
      if (!node) continue;
      const line = `${start}+${2 ** part.l}|${flatten(node.text)}`;
      const bytes = byteLength(line) + 1;
      lines.push(line);
      size += bytes;
      while (size > maxBytes && lines.length > 0) size -= byteLength(lines.shift()!) + 1;
    }
    return lines.join("\n");
  }

  /** Extend and compact the persisted view using UniiChat's oldest-due-first merge. */
  #fitView(next: boolean): void {
    const count = Number(this.#getMeta("count") ?? "0");
    const parts = this.#getViewParts();
    let end = parts.length ? span(parts[parts.length - 1])[1] + 1 : 0;
    for (let id = end; id < count; id++) parts.push({ l: 0, i: id });

    const sizes = this.#loadViewSizes(parts);
    let size = parts.reduce((sum, part) => sum + (sizes.get(partKey(part)) ?? 0), 0);
    let batch = this.#getMeta("view_batch") === "true";
    if (size > VIEW_HIGH_BYTES || (next && batch)) {
      const merged = this.#mergeView(parts, size, sizes);
      if (next || merged.size <= Math.max(VIEW_HIGH_BYTES / 2, size - VIEW_HIGH_BYTES)) {
        parts.length = 0;
        for (const part of merged.parts) parts.push(part);
        size = merged.size;
      }
      batch = size > VIEW_HIGH_BYTES / 2;
    }

    this.#setMeta("view_parts", JSON.stringify(parts));
    this.#setMeta("view_batch", String(batch));
  }

  #mergeView(
    parts: Part[],
    initialSize: number,
    sizes: Map<string, number | null>,
  ): { parts: Part[]; size: number } {
    const end = parts.length ? span(parts[parts.length - 1])[1] + 1 : 0;
    const low = VIEW_HIGH_BYTES / 2;
    const view: Array<Part | null> = [...parts];
    const next = view.map((_, index) => index + 1);
    const prev = view.map((_, index) => index - 1);
    if (next.length) next[next.length - 1] = -1;
    const heap: Candidate[] = [];
    const outranks = (a: Candidate, b: Candidate) => a.d > b.d || (a.d === b.d && a.k < b.k);

    const swap = (a: number, b: number) => {
      [heap[a], heap[b]] = [heap[b], heap[a]];
    };

    const offer = (k: number): void => {
      if (k < 0 || k >= view.length) return;
      const a = view[k];
      const rightIndex = next[k];
      const b = rightIndex < 0 ? null : view[rightIndex];
      if (!a || !b || a.i % 2 !== 0 || b.l !== a.l || b.i !== a.i + 1) return;
      const parentSize = this.#nodeSize(a.l + 1, a.i / 2, sizes);
      if (parentSize === undefined) return;
      const item: Candidate = { d: (end + 1) / 2 ** a.l - a.i, k, a, b, parentSize };
      heap.push(item);
      for (
        let at = heap.length - 1;
        at > 0 && outranks(heap[at], heap[(at - 1) >> 1]);
        at = (at - 1) >> 1
      ) {
        swap(at, (at - 1) >> 1);
      }
    };

    const take = (): Candidate => {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        for (let at = 0; ;) {
          const left = at * 2 + 1;
          const right = left + 1;
          let best = at;
          if (left < heap.length && outranks(heap[left], heap[best])) best = left;
          if (right < heap.length && outranks(heap[right], heap[best])) best = right;
          if (best === at) break;
          swap(at, best);
          at = best;
        }
      }
      return top;
    };

    let size = initialSize;
    for (let index = 0; index < view.length; index++) offer(index);

    while (heap.length && size > low) {
      const { k, a, b, parentSize } = take();
      const j = next[k];
      if (view[k] !== a || j < 0 || view[j] !== b) continue;
      const parent: Part = { l: a.l + 1, i: a.i / 2 };
      size +=
        parentSize -
        (this.#nodeSize(a.l, a.i, sizes) ?? 0) -
        (this.#nodeSize(b.l, b.i, sizes) ?? 0);
      view[k] = parent;
      view[j] = null;
      next[k] = next[j];
      if (next[j] >= 0) prev[next[j]] = k;
      offer(prev[k]);
      offer(k);
    }

    return { parts: view.filter((part): part is Part => part !== null), size };
  }

  #loadViewSizes(parts: Part[]): Map<string, number | null> {
    const wanted = new Map<number, Set<number>>();
    const add = (level: number, index: number) => {
      let indices = wanted.get(level);
      if (!indices) wanted.set(level, (indices = new Set()));
      indices.add(index);
    };

    for (const part of parts) add(part.l, part.i);
    for (let k = 0; k + 1 < parts.length; k++) {
      const a = parts[k];
      const b = parts[k + 1];
      if (a.l === b.l && a.i % 2 === 0 && b.i === a.i + 1) add(a.l + 1, a.i / 2);
    }

    const sizes = new Map<string, number | null>();
    for (const [level, indices] of wanted) {
      const values = [...indices];
      // Stay well below SQLite's bound-variable limit.
      for (let offset = 0; offset < values.length; offset += 80) {
        const batch = values.slice(offset, offset + 80);
        const placeholders = batch.map(() => "?").join(",");
        const rows = this.#sql
          .exec<{ node_index: number; size: number }>(
            `
            SELECT node_index, length(CAST(text AS BLOB)) AS size
            FROM nodes
            WHERE level = ? AND status = 'ready' AND node_index IN (${placeholders})
          `,
            level,
            ...batch,
          )
          .toArray();
        for (const row of rows) sizes.set(`${level}:${row.node_index}`, row.size);
        for (const index of batch) {
          const key = `${level}:${index}`;
          if (!sizes.has(key)) sizes.set(key, null);
        }
      }
    }
    return sizes;
  }

  #nodeSize(level: number, index: number, cache: Map<string, number | null>): number | undefined {
    const key = `${level}:${index}`;
    if (cache.has(key)) {
      const value = cache.get(key);
      return value === null ? undefined : value;
    }
    const row = this.#sql
      .exec<{ size: number }>(
        `
        SELECT length(CAST(text AS BLOB)) AS size FROM nodes
        WHERE level = ? AND node_index = ? AND status = 'ready'
      `,
        level,
        index,
      )
      .toArray()[0];
    cache.set(key, row ? row.size : null);
    return row?.size;
  }

  #getViewParts(): Part[] {
    try {
      const value = JSON.parse(this.#getMeta("view_parts") ?? "[]") as Part[];
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  }

  #getNode(level: number, index: number): { text: string } | null {
    const row = this.#getNodeRow(level, index);
    return row?.status === "ready" && typeof row.text === "string" ? { text: row.text } : null;
  }

  #getNodeRow(level: number, index: number): NodeRow | null {
    return (
      this.#sql
        .exec<NodeRow>(
          "SELECT level, node_index, start_id, end_id, status, text FROM nodes WHERE level = ? AND node_index = ?",
          level,
          index,
        )
        .toArray()[0] ?? null
    );
  }

  #getEvent(id: number): MemoryEvent | null {
    const row = this.#sql.exec<EventRow>("SELECT * FROM events WHERE id = ?", id).toArray()[0];
    return row ? this.#toEvent(row) : null;
  }

  #toEvent(row: EventRow): MemoryEvent {
    let metadata: Record<string, unknown> | null = null;
    if (row.metadata_json) {
      try {
        metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
      } catch {
        metadata = null;
      }
    }
    return {
      id: row.id,
      kind: row.kind,
      text: row.text,
      author: row.author,
      createdAt: row.created_at,
      metadata,
    };
  }

  #getMeta(key: string): string | null {
    return (
      this.#sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]
        ?.value ?? null
    );
  }

  #setMeta(key: string, value: string): void {
    this.#sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
}

function partKey(part: Part): string {
  return `${part.l}:${part.i}`;
}

function span(part: Part): [number, number] {
  const size = 2 ** part.l;
  const start = part.i * size;
  return [start, start + size - 1];
}

function roots(count: number): Part[] {
  const result: Part[] = [];
  let start = 0;
  for (let level = 30; level >= 0; level--) {
    const size = 2 ** level;
    if (start + size <= count) {
      result.push({ l: level, i: start / size });
      start += size;
    }
  }
  return result;
}

function formatLine(line: { id: number; n: number; text: string }): string {
  return `${line.id}+${line.n}|${flatten(line.text)}`;
}

function flatten(text: string): string {
  return text.includes("\n") ? text.replace(/\s*\n\s*/g, " ") : text;
}

function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let output = "";
  let size = 0;
  for (const char of value) {
    const bytes = byteLength(char);
    if (size + bytes > maxBytes) break;
    output += char;
    size += bytes;
  }
  return output;
}

function isPowerOfTwo(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2 ** 30 &&
    Number.isInteger(Math.log2(value))
  );
}
