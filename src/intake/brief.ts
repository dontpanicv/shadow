import { EXPIRE_DAYS } from "./ledger.ts";

const DAY = 24 * 60 * 60_000;
/** The most lines that each part of the brief shows; the rest is a count. */
const NEEDS = 5;
const NEWS = 5;
const WAITING = 3;
const CLOSED = 3;

/** What the morning review found for one person. Each line is Markdown without its bullet. */
export interface Brief {
  now: number;
  zone: string;
  /** What needs the person: the asks of this morning's matters, then the open asks whose nudge is due. */
  needs: readonly string[];
  /** Today's events of the calendars that the person lets Shadow read. */
  today: readonly {
    start: number;
    allDay: boolean;
    title: string;
    url: string | null;
  }[];
  /** This morning's matters that ask nothing of the person. */
  news: readonly string[];
  /** What others owe the person, the oldest first. */
  waiting: readonly { owedBy: string | null; text: string; since: number }[];
  /** The checks that closed this morning, as they did not move for `EXPIRE_DAYS`. */
  closed: readonly string[];
  /** How many open checks the brief does not show. */
  older: number;
}

/**
 * The person's morning brief, written by code from what the morning review found; null when nothing is new, needs
 * them, or closed, so Shadow stays quiet.
 *
 * @example
 * renderBrief({ now, zone: "Europe/Prague", needs: ["[Contract](thread:t1): answer Jana about the dates"], today: [], news: [], waiting: [], closed: [], older: 0 })
 * // "**Morning brief · Wednesday 16 December**\n\n**Needs you**\n- [Contract](thread:t1): answer Jana about the dates"
 */
export function renderBrief(brief: Brief): string | null {
  if (!(brief.needs.length || brief.news.length || brief.closed.length)) {
    return null;
  }
  const day = new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: brief.zone,
  }).format(brief.now);
  const hour = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: brief.zone,
  });
  const shown =
    Math.min(brief.needs.length, NEEDS) +
    Math.min(brief.waiting.length, WAITING);
  const more = brief.older + brief.needs.length + brief.waiting.length - shown;
  return [
    `**Morning brief · ${day}**`,
    part("Needs you", brief.needs.slice(0, NEEDS)),
    part(
      "Today",
      brief.today.map((event) => {
        const title = event.url
          ? `[${event.title}](${event.url})`
          : event.title;
        return event.allDay ? title : `${hour.format(event.start)} ${title}`;
      })
    ),
    part("New", brief.news.slice(0, NEWS), brief.news.length - NEWS),
    part(
      "Waiting for others",
      brief.waiting
        .slice(0, WAITING)
        .map(
          (each) =>
            `${each.owedBy ? `${each.owedBy}: ` : ""}${each.text}${days(brief.now - each.since)}`
        )
    ),
    part(
      `Closed, no movement for ${EXPIRE_DAYS} days`,
      brief.closed.slice(0, CLOSED),
      brief.closed.length - CLOSED
    ),
    more > 0
      ? `${more} more open ${more === 1 ? "item is" : "items are"} in Following.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function part(title: string, lines: readonly string[], more = 0): string {
  if (lines.length === 0) {
    return "";
  }
  return [
    `**${title}**`,
    ...lines.map((line) => `- ${line}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

/** How long others owe it, when that is a day or more. */
function days(ms: number): string {
  const count = Math.floor(ms / DAY);
  if (count < 1) {
    return "";
  }
  return count === 1 ? " · 1 day" : ` · ${count} days`;
}
