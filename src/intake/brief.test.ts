import { expect, test } from "bun:test";
import { type Brief, renderBrief } from "./brief.ts";

const DAY = 24 * 60 * 60_000;
// A Wednesday, 08:00 in Prague.
const NOW = Date.parse("2026-12-16T08:00:00+01:00");

const brief = (change: Partial<Brief>): Brief => ({
  now: NOW,
  zone: "Europe/Prague",
  needs: [],
  today: [],
  news: [],
  waiting: [],
  closed: [],
  older: 0,
  ...change,
});

test("a morning with nothing new, nothing to do, and nothing closed has no brief", () => {
  expect(
    renderBrief(
      brief({
        today: [{ start: NOW, allDay: false, title: "Sync", url: null }],
        waiting: [{ owedBy: "Bob", text: "Bob sends the logs", since: NOW }],
        older: 4,
      })
    )
  ).toBeNull();
});

test("the brief shows each part in the person's time zone, and counts what it leaves out", () => {
  const numbered = (count: number, text: string) =>
    Array.from({ length: count }, (_, index) => `${text} ${index + 1}`);
  expect(
    renderBrief(
      brief({
        needs: numbered(6, "Ask"),
        today: [
          { start: NOW, allDay: true, title: "Holiday in Brno", url: null },
          {
            start: NOW + 90 * 60_000,
            allDay: false,
            title: "Acme sync",
            url: "https://calendar.example.com/e1",
          },
        ],
        news: numbered(6, "News"),
        waiting: [
          { owedBy: "Bob", text: "Bob sends the logs", since: NOW - 3 * DAY },
          { owedBy: null, text: "The offer", since: NOW - DAY },
          { owedBy: "Eve", text: "The contract", since: NOW },
          { owedBy: "Dan", text: "The invoice", since: NOW },
        ],
        closed: numbered(4, "Old"),
        older: 2,
      })
    )
  ).toBe(
    [
      "**Morning brief · Wednesday 16 December**",
      "**Needs you**\n- Ask 1\n- Ask 2\n- Ask 3\n- Ask 4\n- Ask 5",
      "**Today**\n- Holiday in Brno\n- 09:30 [Acme sync](https://calendar.example.com/e1)",
      "**New**\n- News 1\n- News 2\n- News 3\n- News 4\n- News 5\n- and 1 more",
      "**Waiting for others**\n- Bob: Bob sends the logs · 3 days\n- The offer · 1 day\n- Eve: The contract",
      "**Closed, no movement for 14 days**\n- Old 1\n- Old 2\n- Old 3\n- and 1 more",
      "4 more open items are in Following.",
    ].join("\n\n")
  );
});
