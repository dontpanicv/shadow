import type { Database } from "bun:sqlite";
import type { Companies, Realm } from "../companies/companies.ts";
import type { User } from "../platform/auth.ts";
import { notFound, required } from "../platform/errors.ts";
import { localTime } from "../platform/time.ts";
import type { Threads } from "../threads/threads.ts";
import { reminderTools } from "./tools.ts";

export interface Reminder {
  readonly id: string;
  readonly companyId: string;
  readonly threadId: string;
  readonly recipientId: string;
  /** The person who asked for the reminder or last changed it; its turn runs as them. */
  readonly createdBy: string | null;
  readonly text: string;
  readonly dueAt: number;
  readonly timeZone: string;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly cancelledAt: number | null;
}

export interface ReminderInput {
  readonly text: string;
  /** A local ISO date and time with its UTC offset, such as 2026-11-01T09:00+01:00. */
  readonly at: string;
  readonly timeZone: string;
  /** The person who asks, or null for the agent alone. */
  readonly createdBy: string | null;
}

type ReminderCompanies = Pick<
  Companies,
  | "agentMember"
  | "allThreadsIn"
  | "requireMember"
  | "members"
  | "threadOf"
  | "threadsIn"
>;
type ReminderThreads = Pick<Threads, "instruct" | "realm" | "requester">;
const TICK = 30_000;

/** One-time reminders of a company. The agent writes the reminder, and the due runner wakes its thread. */
export class Reminders {
  private readonly running = new Set<string>();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly database: Database,
    private readonly companies: ReminderCompanies,
    private readonly threads: ReminderThreads
  ) {}

  start(): void {
    this.tick();
    this.timer = setInterval(() => {
      this.tick();
    }, TICK);
  }

  close(): void {
    clearInterval(this.timer);
  }

  tools(companyId: string) {
    return reminderTools(this, this.companies, this.threads, companyId);
  }

  create(
    companyId: string,
    actor: User,
    threadId: string,
    recipientId: string,
    input: ReminderInput & { readonly id: string }
  ): Reminder {
    this.companies.requireMember(companyId, actor);
    // The reminder is in its thread, so its recipient must see the thread: a null realm is also a Slack group's.
    const thread = this.companies
      .threadsIn(companyId, recipientId)
      .find((candidate) => candidate.id === threadId);
    if (!thread) {
      throw notFound();
    }
    this.requireRecipient(companyId, actor, recipientId);
    const now = Date.now();
    const dueAt = dueTime(input.at, input.timeZone, now);
    this.database
      .query(
        "INSERT OR IGNORE INTO reminder (id, company_id, thread_id, recipient_id, created_by, text, due_at, time_zone, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        input.id,
        companyId,
        threadId,
        recipientId,
        input.createdBy,
        required(input.text, "Reminder"),
        dueAt,
        input.timeZone,
        dueAt,
        now,
        now
      );
    return this.get(companyId, actor, thread.realm, input.id);
  }

  /** The reminders in the threads that `realm` sees. */
  list(companyId: string, actor: User, realm: Realm): Reminder[] {
    this.companies.requireMember(companyId, actor);
    const threads = new Set(
      this.companies.threadsIn(companyId, realm).map((thread) => thread.id)
    );
    return (
      this.database
        .query(
          `SELECT ${COLUMNS} FROM reminder WHERE company_id = ? AND deleted_at IS NULL ORDER BY due_at`
        )
        .all(companyId) as Reminder[]
    ).filter((reminder) => threads.has(reminder.threadId));
  }

  get(companyId: string, actor: User, realm: Realm, id: string): Reminder {
    this.companies.requireMember(companyId, actor);
    const reminder = this.database
      .query(
        `SELECT ${COLUMNS} FROM reminder WHERE id = ? AND company_id = ? AND deleted_at IS NULL`
      )
      .get(id, companyId) as Reminder | null;
    if (!reminder) {
      throw notFound();
    }
    if (
      !this.companies
        .threadsIn(companyId, realm)
        .some((thread) => thread.id === reminder.threadId)
    ) {
      throw notFound();
    }
    return reminder;
  }

  update(
    companyId: string,
    actor: User,
    realm: Realm,
    id: string,
    input: ReminderInput
  ): Reminder {
    const reminder = this.get(companyId, actor, realm, id);
    if (this.running.has(id)) {
      throw new Error("This reminder is running now.");
    }
    if (reminder.deliveredAt !== null || reminder.cancelledAt !== null) {
      throw new Error("This reminder is no longer pending.");
    }
    const now = Date.now();
    const dueAt = dueTime(input.at, input.timeZone, now);
    this.database
      .query(
        "UPDATE reminder SET text = ?, created_by = ?, due_at = ?, time_zone = ?, next_attempt_at = ?, attempts = 0, last_error = NULL, updated_at = ? WHERE id = ? AND company_id = ?"
      )
      .run(
        required(input.text, "Reminder"),
        input.createdBy,
        dueAt,
        input.timeZone,
        dueAt,
        now,
        id,
        companyId
      );
    return this.get(companyId, actor, realm, id);
  }

  cancel(companyId: string, actor: User, realm: Realm, id: string): Reminder {
    const reminder = this.get(companyId, actor, realm, id);
    if (this.running.has(id)) {
      throw new Error("This reminder is running now.");
    }
    if (reminder.deliveredAt !== null) {
      throw new Error("This reminder was already delivered.");
    }
    this.database
      .query(
        "UPDATE reminder SET cancelled_at = ?, updated_at = ? WHERE id = ? AND company_id = ? AND cancelled_at IS NULL"
      )
      .run(Date.now(), Date.now(), id, companyId);
    return this.get(companyId, actor, realm, id);
  }

  /** Runs due reminders, also after the machine was off at their due time. */
  tick(now = Date.now()): Promise<void>[] {
    const due = this.database
      .query(
        `SELECT ${COLUMNS} FROM reminder WHERE due_at <= ? AND next_attempt_at <= ? AND delivered_at IS NULL AND cancelled_at IS NULL AND deleted_at IS NULL ORDER BY due_at`
      )
      .all(now, now) as Reminder[];
    return due
      .filter((reminder) => {
        if (this.running.has(reminder.id)) {
          return false;
        }
        try {
          this.companies.requireMember(reminder.companyId, {
            id: reminder.recipientId,
            name: "",
            email: "",
          });
        } catch {
          return false;
        }
        // A recipient who no longer sees the thread, such as one who left its Slack group, gets nothing of it.
        return this.companies
          .threadsIn(reminder.companyId, reminder.recipientId)
          .some((thread) => thread.id === reminder.threadId);
      })
      .map((reminder) => this.run(reminder, now));
  }

  private async run(reminder: Reminder, now: number): Promise<void> {
    this.running.add(reminder.id);
    try {
      const thread = this.companies
        .allThreadsIn(reminder.companyId)
        .find((candidate) => candidate.id === reminder.threadId)!;
      const member = this.companies
        .members(reminder.companyId, {
          id: reminder.recipientId,
          name: "",
          email: "",
        })
        .find((candidate) => candidate.userId === reminder.recipientId);
      if (!member) {
        throw new Error("The reminder recipient is no longer a member.");
      }
      // A QUIET answer is a reminder done: nothing needs the person now, and a retry would ask the agent again.
      await this.threads.instruct(
        thread,
        `One-time reminder ${reminder.id} was due at ${localTime(reminder.dueAt, reminder.timeZone)} (${reminder.timeZone}). It is now ${localTime(now, reminder.timeZone)}. Remind ${member.name} (member ${member.userId}): ${reminder.text}. When it names matters that Shadow follows, read intake_read first and leave out what is already handled. Answer in this thread.`,
        `reminder:${reminder.id}:${reminder.attempts}`,
        [reminder.recipientId],
        // The turn is the asker's, with their own integrations: the text is theirs, not the recipient's.
        reminder.createdBy,
        "reminder"
      );
      this.database
        .query(
          "UPDATE reminder SET delivered_at = ?, updated_at = ?, last_error = NULL WHERE id = ? AND delivered_at IS NULL AND cancelled_at IS NULL"
        )
        .run(Date.now(), Date.now(), reminder.id);
    } catch (error) {
      const attempts = reminder.attempts + 1;
      this.database
        .query(
          "UPDATE reminder SET attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND delivered_at IS NULL AND cancelled_at IS NULL"
        )
        .run(
          attempts,
          now + Math.min(60_000 * 2 ** Math.min(attempts, 6), 60 * 60_000),
          (error as Error).message,
          Date.now(),
          reminder.id
        );
    } finally {
      this.running.delete(reminder.id);
    }
  }

  private requireRecipient(
    companyId: string,
    actor: User,
    recipientId: string
  ): void {
    if (
      !this.companies
        .members(companyId, actor)
        .some((member) => member.userId === recipientId)
    ) {
      throw notFound();
    }
  }
}

const COLUMNS =
  "id, company_id AS companyId, thread_id AS threadId, recipient_id AS recipientId, created_by AS createdBy, text, due_at AS dueAt, time_zone AS timeZone, attempts, next_attempt_at AS nextAttemptAt, last_error AS lastError, delivered_at AS deliveredAt, cancelled_at AS cancelledAt";

/** The UTC time of `at`, a local time with its offset in `timeZone`; throws when it is wrong or not in the future. */
export function dueTime(at: string, timeZone: string, now: number): number {
  const match =
    /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::\d\d)?([+-]\d\d:\d\d)$/.exec(at);
  if (!match) {
    throw new Error(
      "Use a date and time with a UTC offset, such as 2026-11-01T09:00+01:00."
    );
  }
  const dueAt = Date.parse(at);
  if (!Number.isFinite(dueAt) || dueAt <= now) {
    throw new Error("The reminder time must be in the future.");
  }
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dueAt);
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value;
  if (
    [
      part("year"),
      part("month"),
      part("day"),
      part("hour"),
      part("minute"),
    ].join("-") !== match.slice(1, 6).join("-")
  ) {
    throw new Error(
      "The UTC offset does not match the time zone at that date."
    );
  }
  return dueAt;
}
