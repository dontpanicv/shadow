import { useQuery } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { request } from "../app/api.ts";
import type { Integration } from "../app/types.ts";
import { Button, Dialog } from "../ui/components.tsx";

const companyRoute = getRouteApi("/signed-in/c/$companyId");

/** When the browser asks again: a time in Unix milliseconds, or `never`. sign-out clears localStorage. */
const ASK_AFTER = "shadow-connect-ask-after";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Asks a person who has connected no account to connect them in Settings. "Remind me later" asks again the next
 * day; "Don't ask again" never asks again in this browser.
 */
export function ConnectAccountsPrompt() {
  const { companyId } = companyRoute.useParams();
  const navigate = useNavigate();
  const [askAfter, setAskAfter] = useState(() => readAskAfter());
  const { data: integrations } = useQuery({
    queryKey: ["companies", companyId, "integrations"],
    queryFn: ({ signal }) =>
      request<Integration[]>(`/companies/${companyId}/integrations`, {
        signal,
      }),
  });
  const open =
    askAfter !== "never" &&
    Date.now() >= askAfter &&
    integrations !== undefined &&
    integrations.length > 0 &&
    integrations.every((integration) => integration.credentials.length === 0);
  const later = (value: number | "never") => {
    writeAskAfter(value);
    setAskAfter(value);
  };
  return (
    <Dialog
      actions={
        <Button
          label="Don't ask again"
          onClick={() => later("never")}
          variant="ghost"
        />
      }
      cancel="Remind me later"
      onClose={() => later(Date.now() + DAY_MS)}
      onSubmit={() => {
        later(Date.now() + DAY_MS);
        navigate({ to: "/settings" });
      }}
      open={open}
      submit="Open Settings"
      title="Connect your accounts"
    >
      <p>
        Shadow helps you with{" "}
        {(integrations ?? []).map((integration) => integration.name).join(", ")}{" "}
        after you connect them.
      </p>
    </Dialog>
  );
}

function readAskAfter(): number | "never" {
  try {
    const value = localStorage.getItem(ASK_AFTER);
    return value === "never" ? value : Number(value ?? 0);
  } catch {
    return 0;
  }
}

function writeAskAfter(value: number | "never"): void {
  try {
    localStorage.setItem(ASK_AFTER, String(value));
  } catch {
    // Without storage the prompt asks again on the next load.
  }
}
