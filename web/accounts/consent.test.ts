import { expect, test } from "bun:test";
import { redirectHost } from "./consent.tsx";

test("the consent page names where the code of a sign-in goes", () => {
  const query = (redirect: string) =>
    new URLSearchParams({
      client_id: "c1",
      redirect_uri: redirect,
      sig: "x",
    }).toString();
  expect(redirectHost(query("https://claude.ai/api/mcp/auth_callback"))).toBe(
    "claude.ai"
  );
  expect(redirectHost(query("http://127.0.0.1:53124/callback"))).toBe(
    "127.0.0.1:53124"
  );
  // A name before `@` is not the host.
  expect(redirectHost(query("https://claude.ai@evil.example/callback"))).toBe(
    "evil.example"
  );
  expect(redirectHost(query("cursor://anysphere.cursor-mcp/oauth"))).toBe(
    "anysphere.cursor-mcp"
  );
  expect(redirectHost(query("com.example.app:/callback"))).toBe(
    "com.example.app:"
  );
  expect(redirectHost("client_id=c1")).toBe("");
});
