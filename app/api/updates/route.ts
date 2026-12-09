import { NextResponse } from "next/server";
import getPrisma from "@/lib/db";
import { isFollowingCaller, resolveFollowingCaller } from "@/lib/following-http";
import { getUpdatesPage } from "@/lib/workspace-updates";

const BAD_REQUEST_ERRORS = new Set([
  "Invalid continuation",
  "Invalid snapshot",
  "Invalid or expired snapshot; refresh Updates",
]);

/**
 * GET /api/updates?orgSlug&workspaceSlug&mode=unread|week[&cursor=...]
 * Version-stable replacement for the Updates feed Server Action so open tabs
 * survive self-hosted/homelab redeploys without stale Server Action IDs.
 */
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const orgSlug = searchParams.get("orgSlug");
  const workspaceSlug = searchParams.get("workspaceSlug");
  const caller = await resolveFollowingCaller(orgSlug, workspaceSlug);
  if (!isFollowingCaller(caller)) return caller;

  const mode = searchParams.get("mode");
  if (mode !== "unread" && mode !== "week") {
    return NextResponse.json(
      { error: "Invalid update period" },
      { status: 400 },
    );
  }

  const cursor = searchParams.get("cursor") || undefined;
  try {
    const page = await getUpdatesPage(
      getPrisma(),
      caller.workspaceId,
      caller.userId,
      `/${encodeURIComponent(orgSlug!)}/${encodeURIComponent(workspaceSlug!)}`,
      mode,
      cursor,
    );
    return NextResponse.json(page, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof Error && BAD_REQUEST_ERRORS.has(error.message)) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}
