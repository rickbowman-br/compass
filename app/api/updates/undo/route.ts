import { NextResponse } from "next/server";
import getPrisma from "@/lib/db";
import {
  isFollowingCaller,
  readJsonObject,
  resolveFollowingCaller,
} from "@/lib/following-http";
import { moduleDisabledMessage } from "@/lib/modules/registry";
import { undoUpdatesCaughtUp } from "@/lib/workspace-updates";

const stringOrNull = (value: unknown) =>
  typeof value === "string" ? value : null;

/**
 * POST /api/updates/undo  { orgSlug, workspaceSlug, receipt }
 * Reverts the signed-in user's most recent Updates catch-up using its receipt.
 */
export async function POST(req: Request) {
  const body = await readJsonObject(req);
  if (!body) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const caller = await resolveFollowingCaller(
    stringOrNull(body.orgSlug),
    stringOrNull(body.workspaceSlug),
  );
  if (!isFollowingCaller(caller)) return caller;

  const receipt = typeof body.receipt === "string" ? body.receipt : "";
  if (!receipt) {
    return NextResponse.json({ error: "receipt is required" }, { status: 400 });
  }

  try {
    const result = await undoUpdatesCaughtUp(
      getPrisma(),
      caller.workspaceId,
      caller.userId,
      receipt,
    );
    return NextResponse.json({ ok: true as const, ...result });
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.startsWith("Catch-up changed in another tab")) {
        return NextResponse.json(
          { ok: false as const, error: error.message },
          { status: 409 },
        );
      }
      if (error.message === "Invalid receipt") {
        return NextResponse.json(
          { ok: false as const, error: error.message },
          { status: 400 },
        );
      }
      if (error.message === moduleDisabledMessage("workspace_updates")) {
        return NextResponse.json(
          { ok: false as const, error: error.message },
          { status: 404 },
        );
      }
    }
    throw error;
  }
}
