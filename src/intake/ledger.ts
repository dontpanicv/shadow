import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { HttpError, notFound } from "../platform/errors.ts";

/** A check is on the person (on_me), or the person waits for someone else (waiting). */
export const LEDGER_SECTIONS = ["on_me", "waiting"] as const;
export type LedgerSection = (typeof LEDGER_SECTIONS)[number];
const SOURCE_TYPES = [
  "slack",
  "email",
  "meeting",
  "calendar",
  "dictation",
  "notion",
  "linear",
] as const;

/** An open check without movement for this many days closes itself; the morning brief names it once. */
export const EXPIRE_DAYS = 14;
/** The emoji whose reaction makes a Slack message a row of the person's ledger. */
export const LEDGER_EMOJI = "ledger";
/** A ledger row that no intake source backs never goes to the judge's time review. */
const NEVER = 8_640_000_000_000_000;
const DAY = 24 * 60 * 60_000;
/** The check state of a row's state. */
const CHECK_STATES = {
  open: "open",
  done: "resolved",
  written_off: "stopped",
} as const;
/** What a state of a Linear issue does to its rows; the other states are only movement. */
const ISSUE_STATES: Record<string, "resolved" | "stopped"> = {
  completed: "resolved",
  canceled: "stopped",
};
const CLOSED_NOTES = {
  resolved: " Closed as done.",
  stopped: " Closed as written off.",
} as const;

/** The ledger fields of a check, next to its text, state, and sources. Times are ms; null when not known. */
export interface LedgerFields {
  /** The row's permanent number for its person, shown as #N. */
  ref: number;
  section: LedgerSection;
  /** Who owes it, when the person waits. */
  owedBy: string | null;
  sourceUrl: string | null;
  sourceType: (typeof SOURCE_TYPES)[number] | null;
  firstAskedAt: number | null;
  dueAt: number | null;
  lastMovementAt: number | null;
  closedAt: number | null;
}

/** A change of one row: no id makes a new row, unless an open row has the same source. */
export interface LedgerChange {
  id?: string;
  text?: string;
  section?: LedgerSection;
  owedBy?: string | null;
  sourceUrl?: string | null;
  sourceType?: LedgerFields["sourceType"];
  firstAskedAt?: string | null;
  dueAt?: string | null;
  /** done closes the row, written_off closes it without success, open opens it again. */
  state?: "open" | "done" | "written_off";
  /** The dated line that History gets; every change has one, and History only grows. */
  note: string;
}

/** A :ledger: reaction of the person in the bot's copy of Slack, with its message. */
export interface LedgerReaction {
  permalink: string;
  text: string;
  author: string;
  at: number;
  removed: boolean;
}

/** A change of a Linear issue, as the company's Linear feed reads it. */
export interface IssueChange {
  identifier: string;
  url: string;
  /** Linear's state type: completed, canceled, started, unstarted, backlog, or triage. */
  stateType: string;
  stateName: string;
  /** One line for each state move and comment since the last read. */
  changes: string[];
  at: number;
}

interface FieldRow {
  id: string;
  ref: number;
  section: string;
  owed_by: string | null;
  source_url: string | null;
  source_type: string | null;
  first_asked_at: number | null;
  due_at: number | null;
  last_movement_at: number | null;
  closed_at: number | null;
}

const FIELD_COLUMNS =
  "id,ref,section,owed_by,source_url,source_type,first_asked_at,due_at,last_movement_at,closed_at";

/**
 * The person's ledger: each check of intake is one row, on the person or waiting for someone else, with a permanent
 * #ref. History is the check's revisions, which only grow: every change here adds one dated line. Code keeps it:
 * the Linear feed follows issue states, a :ledger: reaction makes a row, and a row without movement closes itself.
 */
export class Ledger {
  constructor(private readonly database: Database) {}

  /** The ledger fields of the person's checks, by check id. */
  fields(companyId: string, ownerId: string): Map<string, LedgerFields> {
    const rows = this.database
      .query(
        `SELECT ${FIELD_COLUMNS} FROM intake_check WHERE company_id=? AND owner_id=? AND deleted_at IS NULL`
      )
      .all(companyId, ownerId) as FieldRow[];
    return new Map(rows.map((row) => [row.id, fieldsOf(row)]));
  }

  /** The newest History lines of each check, newest first. */
  notes(
    companyId: string,
    ownerId: string,
    ids: readonly string[],
    limit = 5
  ): Map<string, { at: number; text: string }[]> {
    const notes = new Map<string, { at: number; text: string }[]>();
    const query = this.database.query(
      "SELECT at,quote FROM intake_check_revision WHERE check_id=? AND company_id=? AND owner_id=? AND quote IS NOT NULL ORDER BY id DESC LIMIT ?"
    );
    for (const id of ids) {
      notes.set(
        id,
        (
          query.all(id, companyId, ownerId, limit) as {
            at: number;
            quote: string;
          }[]
        ).map((row) => ({ at: row.at, text: row.quote }))
      );
    }
    return notes;
  }

  /** Makes or changes one row and adds its History line; returns the row's id. */
  save(
    companyId: string,
    ownerId: string,
    change: LedgerChange,
    now = Date.now()
  ): string {
    const note = change.note?.trim();
    if (!note || note.length > 2000) {
      throw new HttpError(
        400,
        "Give a History line of at most 2000 characters"
      );
    }
    validateChange(change);
    return this.database.transaction(() => {
      const id =
        change.id ??
        (change.sourceUrl
          ? this.openBySource(companyId, ownerId, change.sourceUrl)
          : null);
      if (id) {
        this.update(companyId, ownerId, id, change, note, now);
        return id;
      }
      const text = change.text?.trim();
      if (!text) {
        throw new HttpError(400, "A new row needs its text");
      }
      const created = randomUUID();
      const due = time(change.dueAt);
      this.database
        .query(
          "INSERT INTO intake_check(id,company_id,owner_id,thread_id,text,source_ids,explicit_time,check_at,next_review_at,revised_at,first_asked_at,due_at) VALUES(?,?,?,NULL,?,'[]',?,?,?,?,?,?)"
        )
        .run(
          created,
          companyId,
          ownerId,
          text,
          due === null ? 0 : 1,
          due ?? now + 30 * DAY,
          NEVER,
          now,
          time(change.firstAskedAt) ?? now,
          due
        );
      this.setFields(created, change);
      this.labelLatest(companyId, ownerId, created, note, "ledger");
      return created;
    })();
  }

  /** Adds one dated History line, without other changes. */
  note(
    companyId: string,
    ownerId: string,
    id: string,
    text: string,
    at = Date.now()
  ): void {
    this.database
      .query(
        "INSERT INTO intake_check_revision(check_id,company_id,owner_id,at,action,quote,current) SELECT id,company_id,owner_id,?,'note',?,json_object('text',text,'state',state,'sourceIds',json(source_ids),'threadId',thread_id,'checkAt',check_at,'reviewAt',next_review_at,'explicitTime',explicit_time,'notifiedAt',notified_at) FROM intake_check WHERE id=? AND company_id=? AND owner_id=?"
      )
      .run(at, text, id, companyId, ownerId);
  }

  /**
   * Closes the person's open rows that did not move for `EXPIRE_DAYS` and whose stated time, if any, passed that
   * long ago, so the list stays short. Returns them for the morning brief, which names each once; the person can
   * open one again in Following.
   */
  expire(
    companyId: string,
    ownerId: string,
    now: number
  ): {
    id: string;
    text: string;
    threadId: string | null;
    sourceUrl: string | null;
  }[] {
    const before = now - EXPIRE_DAYS * DAY;
    const rows = this.database
      .query(
        "SELECT id,text,thread_id AS threadId,source_url AS sourceUrl FROM intake_check WHERE company_id=? AND owner_id=? AND state='open' AND deleted_at IS NULL AND max(coalesce(last_movement_at,0),coalesce(first_asked_at,0),revised_at)<=?3 AND (due_at IS NULL OR due_at<=?3) ORDER BY revised_at"
      )
      .all(companyId, ownerId, before) as ReturnType<Ledger["expire"]>;
    for (const row of rows) {
      this.database
        .query(
          "UPDATE intake_check SET state='stopped',revised_at=? WHERE id=?"
        )
        .run(now, row.id);
      this.labelLatest(
        companyId,
        ownerId,
        row.id,
        `Closed: no movement for ${EXPIRE_DAYS} days.`,
        "expired"
      );
    }
    return rows;
  }

  /**
   * Follows a Linear issue in every open row of the company that names it, by its link or its key: completed closes
   * the row as done, canceled writes it off, and any other change is movement.
   */
  issueChanged(companyId: string, issue: IssueChange): void {
    const pattern = new RegExp(
      `(^|[^A-Za-z0-9-])${issue.identifier}([^0-9]|$)`
    );
    const rows = (
      this.database
        .query(
          "SELECT id,owner_id,text,source_url,last_movement_at FROM intake_check WHERE company_id=? AND state='open' AND deleted_at IS NULL AND (source_url=? OR instr(text,?) > 0 OR EXISTS (SELECT 1 FROM intake_check_revision r WHERE r.check_id=intake_check.id AND instr(r.quote,?) > 0))"
        )
        .all(companyId, issue.url, issue.identifier, issue.identifier) as {
        id: string;
        owner_id: string;
        text: string;
        source_url: string | null;
        last_movement_at: number | null;
      }[]
    ).filter(
      (row) =>
        row.source_url === issue.url ||
        pattern.test(row.text) ||
        this.notes(companyId, row.owner_id, [row.id], 50)
          .get(row.id)!
          .some((note) => pattern.test(note.text))
    );
    for (const row of rows) {
      if ((row.last_movement_at ?? 0) >= issue.at) {
        continue;
      }
      const state = ISSUE_STATES[issue.stateType] ?? null;
      this.database
        .query(
          "UPDATE intake_check SET last_movement_at=?,state=coalesce(?,state),revised_at=? WHERE id=?"
        )
        .run(issue.at, state, issue.at, row.id);
      const closed = state ? CLOSED_NOTES[state] : "";
      this.note(
        companyId,
        row.owner_id,
        row.id,
        `${issue.identifier} is ${issue.stateName} in Linear (${issue.url}).${closed}${issue.changes.length ? ` ${issue.changes.join("; ")}` : ""}`.slice(
          0,
          2000
        ),
        issue.at
      );
    }
  }

  /**
   * Makes a row on the person for each :ledger: reaction of the person that no row has as its source yet, and adds
   * "closed?" to an open row whose reaction the person took away. Returns how many rows changed.
   */
  importReactions(
    companyId: string,
    ownerId: string,
    reactions: readonly LedgerReaction[],
    now: number
  ): number {
    let changed = 0;
    for (const reaction of reactions) {
      const row = this.database
        .query(
          "SELECT id,state FROM intake_check WHERE company_id=? AND owner_id=? AND source_url=? AND deleted_at IS NULL ORDER BY revised_at DESC LIMIT 1"
        )
        .get(companyId, ownerId, reaction.permalink) as {
        id: string;
        state: string;
      } | null;
      if (reaction.removed) {
        if (row?.state === "open" && !this.hasNote(row.id, "📒 taken away")) {
          this.note(
            companyId,
            ownerId,
            row.id,
            "📒 taken away from the message. closed?",
            now
          );
          changed += 1;
        }
        continue;
      }
      if (row) {
        continue;
      }
      const flat = reaction.text.replace(/\s+/g, " ").trim();
      this.save(
        companyId,
        ownerId,
        {
          text:
            flat.length > 140
              ? `${flat.slice(0, 140)}…`
              : flat || "Slack message",
          section: "on_me",
          sourceUrl: reaction.permalink,
          sourceType: "slack",
          firstAskedAt: new Date(reaction.at).toISOString(),
          note: `📒 on ${reaction.author}'s message: ${flat.slice(0, 400)}`,
        },
        now
      );
      changed += 1;
    }
    return changed;
  }

  /** The open row with this source, so a row is never made twice. */
  private openBySource(
    companyId: string,
    ownerId: string,
    sourceUrl: string
  ): string | null {
    return (
      (
        this.database
          .query(
            "SELECT id FROM intake_check WHERE company_id=? AND owner_id=? AND source_url=? AND state='open' AND deleted_at IS NULL ORDER BY revised_at DESC LIMIT 1"
          )
          .get(companyId, ownerId, sourceUrl) as { id: string } | null
      )?.id ?? null
    );
  }

  private update(
    companyId: string,
    ownerId: string,
    id: string,
    change: LedgerChange,
    note: string,
    now: number
  ): void {
    const row = this.database
      .query(
        "SELECT section,state FROM intake_check WHERE id=? AND company_id=? AND owner_id=? AND deleted_at IS NULL"
      )
      .get(id, companyId, ownerId) as { section: string; state: string } | null;
    if (!row) {
      throw notFound();
    }
    const state = change.state && CHECK_STATES[change.state];
    const due = change.dueAt === undefined ? undefined : time(change.dueAt);
    const before = this.latestRevision(id);
    this.database
      .query(
        "UPDATE intake_check SET text=coalesce(?1,text),state=coalesce(?2,state),explicit_time=CASE WHEN ?3 IS NULL THEN explicit_time ELSE 1 END,check_at=coalesce(?3,check_at),revised_at=?4 WHERE id=?5"
      )
      .run(change.text?.trim() || null, state ?? null, due ?? null, now, id);
    if (due !== undefined) {
      this.database
        .query("UPDATE intake_check SET due_at=? WHERE id=?")
        .run(due, id);
    }
    if (change.firstAskedAt !== undefined) {
      this.database
        .query("UPDATE intake_check SET first_asked_at=? WHERE id=?")
        .run(time(change.firstAskedAt), id);
    }
    this.setFields(id, change);
    if (this.latestRevision(id) === before) {
      this.note(companyId, ownerId, id, note, now);
    } else {
      this.labelLatest(companyId, ownerId, id, note, "ledger");
    }
  }

  private setFields(id: string, change: LedgerChange): void {
    const columns: [string, unknown][] = [
      ["section", change.section],
      ["owed_by", change.owedBy],
      ["source_url", change.sourceUrl],
      ["source_type", change.sourceType],
    ];
    for (const [column, value] of columns) {
      if (value !== undefined) {
        this.database
          .query(`UPDATE intake_check SET ${column}=? WHERE id=?`)
          .run(value as string | number | null, id);
      }
    }
  }

  private latestRevision(id: string): number | null {
    return (
      this.database
        .query(
          "SELECT max(id) AS id FROM intake_check_revision WHERE check_id=?"
        )
        .get(id) as { id: number | null }
    ).id;
  }

  /** Gives the revision that a change just made its History line. */
  private labelLatest(
    companyId: string,
    ownerId: string,
    id: string,
    note: string,
    action: string
  ): void {
    this.database
      .query(
        "UPDATE intake_check_revision SET action=?,quote=? WHERE id=(SELECT max(id) FROM intake_check_revision WHERE check_id=? AND company_id=? AND owner_id=?)"
      )
      .run(action, note, id, companyId, ownerId);
  }

  private hasNote(id: string, words: string): boolean {
    return (
      this.database
        .query(
          "SELECT 1 FROM intake_check_revision WHERE check_id=? AND instr(quote,?) > 0 LIMIT 1"
        )
        .get(id, words) !== null
    );
  }
}

/** The type of a source by its link. */
export function sourceTypeOf(url: string | null): LedgerFields["sourceType"] {
  if (!url) {
    return null;
  }
  if (/slack\.com\//.test(url)) {
    return "slack";
  }
  if (/mail\.google\.com\//.test(url)) {
    return "email";
  }
  if (/linear\.app\//.test(url)) {
    return "linear";
  }
  if (/notion\.(so|site)\/|app\.notion\.com\//.test(url)) {
    return "notion";
  }
  return /calendar\.google\.com\//.test(url) ? "calendar" : null;
}

function fieldsOf(row: FieldRow): LedgerFields {
  return {
    ref: row.ref,
    section: row.section as LedgerSection,
    owedBy: row.owed_by,
    sourceUrl: row.source_url,
    sourceType: row.source_type as LedgerFields["sourceType"],
    firstAskedAt: row.first_asked_at,
    dueAt: row.due_at,
    lastMovementAt: row.last_movement_at,
    closedAt: row.closed_at,
  };
}

function validateChange(change: LedgerChange): void {
  const oneOf = (value: unknown, allowed: readonly unknown[], name: string) => {
    if (value !== undefined && value !== null && !allowed.includes(value)) {
      throw new HttpError(400, `${name} is one of ${allowed.join(", ")}`);
    }
  };
  oneOf(change.section, LEDGER_SECTIONS, "section");
  oneOf(change.sourceType, SOURCE_TYPES, "sourceType");
  oneOf(change.state, ["open", "done", "written_off"], "state");
  for (const name of ["firstAskedAt", "dueAt"] as const) {
    const value = change[name];
    if (value !== undefined && value !== null && time(value) === null) {
      throw new HttpError(400, `${name} is an ISO date or time`);
    }
  }
}

/** An ISO date or time in ms; null for null or an unreadable value. */
function time(value: string | null | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
