/**
 * Session-authenticated endpoint for the idle-thread Recap card (OPP-93 / SOL-157):
 *   - `GET` returns `{ recap: ThreadRecapDTO | null }` computed against the caller's pre-visit watermark.
 *   - `POST` records either a dwell/view watermark (`action: "view"`) or a per-state dismissal
 *     (`action: "dismiss"`).
 *
 * Every read and write authorizes via `resolveConversationAccess` — missing or inaccessible threads
 * return 404 so existence is never leaked.
 */

import { z } from "zod"
import { auth } from "@/auth"
import getPrisma from "@/lib/db"
import {
  dismissThreadRecap,
  getThreadRecap,
  recordThreadView,
} from "@/lib/agent-thread-recap-server"

export const runtime = "nodejs"

const uuid = z.string().uuid()
const NO_STORE = { "cache-control": "no-store" }

const postSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("view"),
    workspaceId: uuid,
    lastViewedMessageId: uuid.nullable().optional(),
  }),
  z.object({
    action: z.literal("dismiss"),
    workspaceId: uuid,
    watermarkUpdatedAt: z.string().datetime(),
  }),
])

export async function GET(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> },
) {
  const session = await auth()
  if (!session?.user?.id) return new Response("Unauthorized", { status: 401 })

  const workspaceId = new URL(request.url).searchParams.get("workspaceId")
  if (!workspaceId || !uuid.safeParse(workspaceId).success) {
    return Response.json({ error: "Workspace required." }, { status: 400 })
  }

  const { conversationId } = await params
  if (!uuid.safeParse(conversationId).success) {
    return new Response("Not found", { status: 404 })
  }

  const result = await getThreadRecap(getPrisma(), {
    conversationId,
    workspaceId,
    userId: session.user.id,
  })
  if (!result) return new Response("Not found", { status: 404 })

  return Response.json(result, { headers: NO_STORE })
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ conversationId: string }> },
) {
  const session = await auth()
  if (!session?.user?.id) return new Response("Unauthorized", { status: 401 })

  const { conversationId } = await params
  if (!uuid.safeParse(conversationId).success) {
    return new Response("Not found", { status: 404 })
  }

  const parsed = postSchema.safeParse(await request.json().catch(() => null))
  if (!parsed.success) {
    return Response.json({ error: "Invalid recap action payload." }, { status: 400 })
  }

  const prisma = getPrisma()
  const userId = session.user.id

  const result =
    parsed.data.action === "view"
      ? await recordThreadView(prisma, {
          conversationId,
          workspaceId: parsed.data.workspaceId,
          userId,
          lastViewedMessageId: parsed.data.lastViewedMessageId ?? null,
        })
      : await dismissThreadRecap(prisma, {
          conversationId,
          workspaceId: parsed.data.workspaceId,
          userId,
          watermarkUpdatedAt: new Date(parsed.data.watermarkUpdatedAt),
        })

  if (result.ok) {
    return Response.json({ ok: true }, { headers: NO_STORE })
  }
  if (result.reason === "not_found") {
    return new Response("Not found", { status: 404 })
  }
  // Pre-migration graceful degradation: client keeps its localStorage fallback without throwing.
  return Response.json({ ok: false, degraded: true }, { headers: NO_STORE })
}
