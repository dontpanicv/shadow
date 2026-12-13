import { expect, test } from "bun:test";
import { authDatabase } from "../../test/database.ts";
import { migrate } from "../platform/database.ts";
import { Ledger } from "./ledger.ts";

// A Wednesday.
const WEDNESDAY = Date.parse("2026-11-18T09:00:00+01:00");
const DAY = 24 * 60 * 60_000;

function setup() {
  const database = authDatabase();
  migrate(database);
  return { database, ledger: new Ledger(database) };
}

function row(ledger: Ledger, id: string, owner = "alice") {
  return ledger.fields("co", owner).get(id)!;
}

function state(database: ReturnType<typeof setup>["database"], id: string) {
  return (
    database.query("SELECT state FROM intake_check WHERE id=?").get(id) as {
      state: string;
    }
  ).state;
}

test("each row gets the next permanent ref of its person, and a row with the same source changes instead", () => {
  const { database, ledger } = setup();
  const first = ledger.save(
    "co",
    "alice",
    {
      text: "Send Acme the offer",
      section: "on_me",
      sourceUrl: "https://acme.slack.com/archives/C1/p1",
      note: "Promised in #c_acme",
    },
    WEDNESDAY
  );
  const second = ledger.save(
    "co",
    "alice",
    {
      text: "Bob sends the logs",
      section: "waiting",
      owedBy: "Bob",
      note: "Bob promised",
    },
    WEDNESDAY
  );
  const other = ledger.save(
    "co",
    "bob",
    { text: "Review the plan", note: "Asked" },
    WEDNESDAY
  );
  expect([row(ledger, first).ref, row(ledger, second).ref]).toEqual([1, 2]);
  expect(row(ledger, other, "bob").ref).toBe(1);
  expect(row(ledger, first)).toMatchObject({
    section: "on_me",
    sourceType: null,
    firstAskedAt: WEDNESDAY,
  });
  // The same source changes the open row; its History only grows.
  const again = ledger.save(
    "co",
    "alice",
    {
      sourceUrl: "https://acme.slack.com/archives/C1/p1",
      state: "done",
      note: "Sent, see the thread",
    },
    WEDNESDAY + DAY
  );
  expect(again).toBe(first);
  expect(state(database, first)).toBe("resolved");
  expect(row(ledger, first).closedAt).toEqual(expect.any(Number));
  expect(
    ledger
      .notes("co", "alice", [first])
      .get(first)!
      .map((note) => note.text)
  ).toEqual(["Sent, see the thread", "Promised in #c_acme"]);
  // Opening it again clears its close.
  ledger.save("co", "alice", {
    id: first,
    state: "open",
    note: "Acme asks again",
  });
  expect(row(ledger, first).closedAt).toBeNull();
  expect(() =>
    ledger.save("co", "alice", { text: "No line", note: " " })
  ).toThrow("History line");
  expect(() =>
    ledger.save("co", "alice", {
      text: "Odd",
      section: "x" as never,
      note: "n",
    })
  ).toThrow("section is one of");
});

test("an open row without movement for 14 days closes itself, once its stated time passed that long ago", () => {
  const { database, ledger } = setup();
  const save = (text: string, dueAt?: string) =>
    ledger.save("co", "alice", { text, dueAt, note: "Asked" }, WEDNESDAY);
  const still = save("Bob sends the logs");
  const moved = save("Ship PIP-12 to Acme");
  const due = save(
    "File the tax report",
    new Date(WEDNESDAY + 10 * DAY).toISOString()
  );
  ledger.issueChanged("co", {
    identifier: "PIP-12",
    url: "https://linear.app/acme/issue/PIP-12",
    stateType: "started",
    stateName: "In Progress",
    changes: [],
    at: WEDNESDAY + 5 * DAY,
  });
  expect(ledger.expire("co", "alice", WEDNESDAY + 13 * DAY)).toEqual([]);
  expect(
    ledger.expire("co", "alice", WEDNESDAY + 14 * DAY).map((each) => each.id)
  ).toEqual([still]);
  expect(state(database, still)).toBe("stopped");
  expect(
    ledger
      .notes("co", "alice", [still])
      .get(still)!
      .map((note) => note.text)
  ).toEqual(["Closed: no movement for 14 days.", "Asked"]);
  // Movement and a stated time each hold a row open for 14 more days.
  expect(
    ledger.expire("co", "alice", WEDNESDAY + 19 * DAY).map((each) => each.id)
  ).toEqual([moved]);
  expect(
    ledger.expire("co", "alice", WEDNESDAY + 24 * DAY).map((each) => each.id)
  ).toEqual([due]);
  // A row that the person opens again starts its 14 days again.
  ledger.save(
    "co",
    "alice",
    { id: still, state: "open", note: "Still needed" },
    WEDNESDAY + 30 * DAY
  );
  expect(ledger.expire("co", "alice", WEDNESDAY + 43 * DAY)).toEqual([]);
  expect(
    ledger.expire("co", "alice", WEDNESDAY + 44 * DAY).map((each) => each.id)
  ).toEqual([still]);
});

test("a Linear issue closes the rows that name it as done or written off, and other changes are movement", () => {
  const { database, ledger } = setup();
  const named = ledger.save(
    "co",
    "alice",
    { text: "Ship PIP-12 to Acme", note: "Promised" },
    WEDNESDAY
  );
  const linked = ledger.save(
    "co",
    "alice",
    {
      text: "Fix the export",
      sourceUrl: "https://linear.app/acme/issue/AGE-3",
      note: "Asked",
    },
    WEDNESDAY
  );
  const inHistory = ledger.save(
    "co",
    "bob",
    { text: "Review the export", note: "See AGE-3" },
    WEDNESDAY
  );
  const unrelated = ledger.save(
    "co",
    "alice",
    { text: "Ship PIP-123", note: "Promised" },
    WEDNESDAY
  );
  ledger.issueChanged("co", {
    identifier: "PIP-12",
    url: "https://linear.app/acme/issue/PIP-12",
    stateType: "started",
    stateName: "In Progress",
    changes: ["Bob commented: on it"],
    at: WEDNESDAY + DAY,
  });
  expect(row(ledger, named).lastMovementAt).toBe(WEDNESDAY + DAY);
  expect(state(database, named)).toBe("open");
  expect(row(ledger, unrelated).lastMovementAt).toBeNull();
  ledger.issueChanged("co", {
    identifier: "AGE-3",
    url: "https://linear.app/acme/issue/AGE-3",
    stateType: "canceled",
    stateName: "Canceled",
    changes: [],
    at: WEDNESDAY + DAY,
  });
  expect(state(database, linked)).toBe("stopped");
  expect(state(database, inHistory)).toBe("stopped");
  ledger.issueChanged("co", {
    identifier: "PIP-12",
    url: "https://linear.app/acme/issue/PIP-12",
    stateType: "completed",
    stateName: "Done",
    changes: [],
    at: WEDNESDAY + 2 * DAY,
  });
  expect(state(database, named)).toBe("resolved");
  expect(ledger.notes("co", "alice", [named]).get(named)![0]!.text).toContain(
    "PIP-12 is Done in Linear"
  );
});

test("a :ledger: reaction makes one A row, and a reaction taken away asks closed? once", () => {
  const { ledger } = setup();
  const reaction = {
    permalink: "https://acme.slack.com/archives/C1/p2",
    text: "Can you check the invoice?",
    author: "Bob",
    at: WEDNESDAY,
    removed: false,
  };
  expect(ledger.importReactions("co", "alice", [reaction], WEDNESDAY)).toBe(1);
  expect(ledger.importReactions("co", "alice", [reaction], WEDNESDAY)).toBe(0);
  const [id, fields] = [...ledger.fields("co", "alice")][0]!;
  expect(fields).toMatchObject({
    section: "on_me",
    sourceType: "slack",
    sourceUrl: reaction.permalink,
    firstAskedAt: WEDNESDAY,
  });
  const removed = { ...reaction, removed: true };
  expect(
    ledger.importReactions("co", "alice", [removed], WEDNESDAY + DAY)
  ).toBe(1);
  expect(
    ledger.importReactions("co", "alice", [removed], WEDNESDAY + DAY)
  ).toBe(0);
  expect(ledger.notes("co", "alice", [id]).get(id)![0]!.text).toContain(
    "closed?"
  );
});
