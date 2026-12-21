import { expect, test } from "bun:test";
import { integrationCatalog } from "./catalog.ts";
import { agentToolName } from "./integrations.ts";

test("the catalog has the work integrations and all six Google MCP servers", () => {
  const without = integrationCatalog(null);
  expect(without.map((connector) => connector.id)).toEqual([
    "notion",
    "linear",
    "jira",
    "hubspot",
    "pipes",
    "plaud",
    "t3",
    "google",
    "google_drive",
    "google_docs",
    "google_sheets",
    "google_slides",
    "google_calendar",
  ]);
  expect(
    integrationCatalog("/bin/slackcli").map((connector) => connector.id)
  ).toEqual(expect.arrayContaining(["google", "slack"]));
  const byId = Object.fromEntries(
    without.map((connector) => [connector.id, connector])
  );
  // Each Pipes instance has its own MCP server; HubSpot's needs a client that an admin sets.
  expect(byId.pipes).toMatchObject({ address: true, mcp: ["/mcp"] });
  expect(byId.hubspot).toMatchObject({ registered: true });
  // A tool that posts a comment for other people waits for the person's approval of each call.
  // Linear names its comment tool `save_comment`.
  expect(byId.linear!.approvedTools).toContain("save_comment");
  expect(byId.notion!.approvedTools).toContain("notion-create-comment");
  expect(byId.jira!.approvedTools).toContain("addCommentToJiraIssue");
  expect(byId.hubspot!.approvedTools).toContain("manage_social_posts");
  for (const id of [
    "google",
    "google_drive",
    "google_docs",
    "google_sheets",
    "google_slides",
    "google_calendar",
  ]) {
    expect(byId[id]!.mcp).toHaveLength(1);
    expect(byId[id]!.clientKey).toBe("google");
  }
  expect(byId.google_calendar!.approvedTools).toContain("respond_to_event");
  expect(byId.google_calendar!.scope).toMatch(/auth\/calendar\.events$/);
  expect(byId.google!.watch).toBeDefined();
});

test("a connector of another company's MCP server names every tool that agents get", () => {
  for (const connector of integrationCatalog(null)) {
    // A server at the person's own address, such as T3 Code, is the person's own.
    if (connector.mcp?.some((server) => server.startsWith("https://"))) {
      expect(connector.shownTools?.length, connector.id).toBeGreaterThan(0);
    }
    // A tool that waits for the person is one that agents get.
    for (const tool of connector.approvedTools ?? []) {
      if (connector.shownTools) {
        expect(connector.shownTools, connector.id).toContain(tool);
      }
    }
  }
  const byId = Object.fromEntries(
    integrationCatalog(null).map((connector) => [connector.id, connector])
  );
  // Mail and shares go out through Shadow's own tools, which the person allows.
  for (const tool of ["send_message", "reply", "forward", "create_filter"]) {
    expect(byId.google!.shownTools).not.toContain(tool);
  }
  expect(byId.google!.shownTools).toContain("create_draft");
  expect(byId.google_drive!.shownTools).not.toContain("share_file");
  expect(byId.plaud!.shownTools).not.toContain("logout");
  // A tool that writes to other people is there, with the person's approval of each call.
  expect(byId.notion!.approvedTools).toContain("notion-update-comment");
  expect(byId.linear!.approvedTools).toContain("merge_diff");
  expect(byId.hubspot!.approvedTools).toContain("manage_marketing_email");
});

test("an MCP tool's name is one that codemode can write, with the connector's prefix once", () => {
  expect(agentToolName("notion_", "notion-search")).toBe("notion_search");
  expect(agentToolName("slack_", "slack_read")).toBe("slack_read");
  expect(agentToolName("jira_", "getJiraIssue")).toBe("jira_getJiraIssue");
  expect(agentToolName("pipes_", "profiles.search")).toBe(
    "pipes_profiles_search"
  );
});
