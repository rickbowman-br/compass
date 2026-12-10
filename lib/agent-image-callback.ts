/**
 * Worker-authenticated upload of an image the agent wants to show in the chat
 * (screenshots from the sandbox browser).
 *
 * Same trust model as `lib/agent-session-callback.ts`: bearer worker token
 * authenticated before the body is read, a streaming size cap that does not trust
 * content-length, and tenant scope taken from the run row — a worker can only ever
 * write into its own workspace. The bytes land in the same private store as doc
 * images, so the existing membership-gated read route serves them and the chat only
 * has to render a same-origin URL.
 *
 * The image type is decided by magic bytes, not by the caller's content-type: the
 * read route serves these under the declared extension, so a mislabelled payload
 * would otherwise be stored as something it is not.
 */

import getPrisma, { type AppPrismaClient } from "@/lib/db"
import { AgentRunError, authorizeAgentRunWorker } from "@/lib/agent-runs"
import { runAgentMayWrite } from "@/lib/agent-run-identity"
import { DOC_IMAGE_MAX_BYTES, createDocImage } from "@/lib/doc-images"
import { getArtifactStorage, type ArtifactStorage } from "@/lib/artifact-storage"

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i

const respond = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } })

/** Identify an image from its leading bytes. Returns null for anything we do not serve. */
export function sniffImageType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const at = (offset: number, ...expected: number[]) => expected.every((value, index) => bytes[offset + index] === value)
  if (bytes.byteLength >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png"
  if (bytes.byteLength >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg"
  if (bytes.byteLength >= 6 && at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return "image/gif"
  }
  if (bytes.byteLength >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp"
  return null
}

async function readImageBody(request: Request) {
  if (Number(request.headers.get("content-length")) > DOC_IMAGE_MAX_BYTES) {
    throw new AgentRunError("Image is too large", 413, "IMAGE_TOO_LARGE")
  }
  if (!request.body) throw new AgentRunError("Body is required", 400, "INVALID_CALLBACK_BODY")
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > DOC_IMAGE_MAX_BYTES) {
        await reader.cancel()
        throw new AgentRunError("Image is too large", 413, "IMAGE_TOO_LARGE")
      }
      chunks.push(chunk.value)
    }
    return new Uint8Array(Buffer.concat(chunks))
  } finally {
    reader.releaseLock()
  }
}

/** Strip anything path-like or control-ish; the name only ever labels alt text. */
function cleanFilename(raw: string | null): string {
  const base = (raw ?? "").split(/[\\/]/).pop() ?? ""
  const cleaned = base.replace(/[\u0000-\u001f\u007f[\]()<>]/g, "").trim().slice(0, 120)
  return cleaned || "screenshot"
}

/** The most an agent may show in one image. The HTTP route and the run channel (lib/agent-run-upload-channel.ts) share it. */
export const AGENT_IMAGE_MAX_BYTES = DOC_IMAGE_MAX_BYTES

export type AgentImageResult = { status: number; body: Record<string, unknown> }

/**
 * The refusals that depend only on who the run is, not on the bytes: it must be a chat run, and a named agent needs WRITE access
 * because the image lands in the workspace's doc-image store (MCP `prepare_doc_image_upload` is WRITE-gated for the same reason).
 * Null when the run may add an image. A lookup error propagates (fail closed). The HTTP route calls this before it reads the body,
 * so a refused run costs no buffering; `storeAgentRunImage` calls it again, so no caller can skip it.
 */
export async function refuseRunImage(prisma: AppPrismaClient, run: { id: string; kind: string; workspaceId: string }): Promise<AgentImageResult | null> {
  if (run.kind !== "CHAT") return { status: 409, body: { error: "This run does not show images", code: "IMAGES_NOT_SUPPORTED" } }
  if (!(await runAgentMayWrite(prisma, run))) {
    return { status: 403, body: { error: "This agent only has read access to the workspace, so it cannot add images", code: "AGENT_READ_ONLY" } }
  }
  return null
}

/**
 * Everything that happens to image bytes once the caller is known to be this run's worker: the refusals above, the size limit,
 * the type decided by magic bytes, and the object landing in the run's OWN workspace (from the run row, never from the caller).
 * Shared by the HTTP route below and the run channel, so the two cannot drift apart.
 */
export async function storeAgentRunImage(
  run: { id: string; kind: string; workspaceId: string },
  bytes: Uint8Array,
  rawFilename: string | null,
  storage?: () => Pick<ArtifactStorage, "put">,
  prisma: AppPrismaClient = getPrisma(),
): Promise<AgentImageResult> {
  const refused = await refuseRunImage(prisma, run)
  if (refused) return refused
  if (bytes.byteLength > AGENT_IMAGE_MAX_BYTES) return { status: 413, body: { error: "Image is too large", code: "IMAGE_TOO_LARGE" } }
  const fileType = sniffImageType(bytes)
  if (!fileType) return { status: 415, body: { error: "Only PNG, JPEG, GIF and WebP images are supported", code: "UNSUPPORTED_IMAGE" } }

  const filename = cleanFilename(rawFilename)
  const image = await createDocImage({ workspaceId: run.workspaceId, filename, fileType, bytes }, (storage ?? getArtifactStorage)())
  return {
    status: 200,
    body: {
      url: image.url,
      imageName: image.imageName,
      markdown: `![${filename}](${image.url})`,
      fileType: image.fileType,
      fileSize: image.fileSize,
    },
  }
}

export async function handleAgentImageUpload(
  request: Request,
  runId: string,
  database?: AppPrismaClient,
  storage?: () => Pick<ArtifactStorage, "put">,
) {
  try {
    if (!uuid.test(runId) || new URL(request.url).search) return respond({ error: "Invalid callback URL" }, 400)
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")
    if (!bearer) return respond({ error: "Worker bearer token required" }, 401)
    const prisma = database ?? getPrisma()

    const run = await authorizeAgentRunWorker({ prisma, runId, rawToken: bearer[1] })
    // Refused before the body is read, so a run that may not add images costs no buffering. A lookup error propagates to the 500
    // handler (fail closed).
    const refused = await refuseRunImage(prisma, run)
    if (refused) return respond(refused.body, refused.status)

    const bytes = await readImageBody(request)
    const result = await storeAgentRunImage(run, bytes, request.headers.get("x-agent-image-name"), storage, prisma)
    return respond(result.body, result.status)
  } catch (error) {
    if (error instanceof AgentRunError) return respond({ error: error.message, code: error.code }, error.status)
    console.error("Agent image upload failed", { runId })
    return respond({ error: "Agent image upload failed" }, 500)
  }
}
