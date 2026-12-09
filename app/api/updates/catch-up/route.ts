import { NextResponse } from "next/server";
import getPrisma from "@/lib/db";
import {
  isFollowingCaller,
  readJsonObject,
  resolveFollowingCaller,
} from "@/lib/following-http";
import { moduleDisabledMessage } from "@/lib/modules/registry";
import { markUpdatesCaughtUp } from "@/lib/workspace-updates";

const BAD_REQUEST_ERRORS = new Set([
  "Invalid snapshot",
  "Invalid or expired snapshot; refresh Updates",
  "Load all unread updates before marking caught up",
]);

const stringOrNull = (value: unknown) =>
  typeof value === "string" ? value : null;

/**
 * POST /api/updates/catch-up  { orgSlug, workspaceSlug, token }
 * Marks the signed-in user's Updates snapshot caught up. Uses a stable HTTP
 * route instead of a Server Action so long-lived tabs work across redeploys.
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

  const token = typeof body.token === "string" ? body.token : "";
  if (!token) {
    return NextResponse.json({ error: "token is required" }, { status: 400 });
  }

  try {
    const result = await markUpdatesCaughtUp(
      getPrisma(),
      caller.workspaceId,
      caller.userId,
      token,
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
      if (BAD_REQUEST_ERRORS.has(error.message)) {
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
