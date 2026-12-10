/**
 * Phase 4 HTTP route integration tests against real PostgreSQL 16:
 * real route handlers (scope, bundle, import/plan, import/commit), only auth() and storage mocked.
 */
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { Prisma, PrismaClient } from "@prisma/client"
import { PrismaPg } from "@prisma/adapter-pg"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { AppPrismaClient } from "@/lib/db"
import type { ArtifactStorage } from "@/lib/artifact-storage"
import { injectUpdatedAtExtension } from "@/lib/prisma-updated-at"
import { conflictKeyFor } from "@/lib/workspace-export/opportunity-import"
import { integrationDatabaseUrl } from "@/__tests__/helpers/integration-database"

process.env.DATABASE_URL ??= integrationDatabaseUrl
delete process.env.VERCEL

const memoryFiles = vi.hoisted(() => new Map<string, Uint8Array>())
const connection = vi.hoisted(() => ({ schema: "", prisma: null as AppPrismaClient | null, userId: null as string | null }))

vi.mock("@/lib/schema", () => ({ getActiveSchema: () => connection.schema }))
vi.mock("@/lib/db", () => ({ default: () => connection.prisma }))
vi.mock("@/auth", () => ({
  auth: async () => (connection.userId ? { user: { id: connection.userId, email: "admin@route.test" } } : null),
}))
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }))
vi.mock("@/lib/workspace-export/blobs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace-export/blobs")>()
  const artifact: ArtifactStorage = {
    async put(pathname, bytes, _contentType, opts) {
      if (opts?.overwrite === false && memoryFiles.has(pathname)) return { pathname, created: false }
      memoryFiles.set(pathname, new Uint8Array(bytes))
      return opts?.overwrite === false ? { pathname, created: true } : { pathname }
    },
    async get(pathname) {
      const found = memoryFiles.get(pathname)
      return found ? new Uint8Array(found) : null
    },
    async del(pathname) {
      memoryFiles.delete(pathname)
    },
  }
  return {
    ...actual,
    defaultBlobAdapters: () => ({
      artifact,
      research: artifact,
      fetchPublic: async () => null,
      putPublic: async (p: string) => `https://public.test/${p}`,
      delPublic: async () => undefined,
    }),
  }
})

const { GET: scopeRoute } = await import(
  "@/app/api/workspace-export/[orgSlug]/[workspaceSlug]/opportunities/[opportunityId]/scope/route"
)
const { GET: bundleRoute } = await import(
  "@/app/api/workspace-export/[orgSlug]/[workspaceSlug]/opportunities/[opportunityId]/bundle/route"
)
const { POST: planRoute } = await import(
  "@/app/api/workspace-export/[orgSlug]/[workspaceSlug]/opportunities/import/plan/route"
)
const { POST: commitRoute } = await import(
  "@/app/api/workspace-export/[orgSlug]/[workspaceSlug]/opportunities/import/commit/route"
)

const databaseUrl = integrationDatabaseUrl

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

describe.skipIf(!databaseUrl)("scoped Opportunity export/import HTTP routes (Phase 4)", () => {
  const schema = `oer_${randomUUID().replaceAll("-", "")}`
  let pool: Pool
  let prisma: AppPrismaClient
  let adminId: string
  let memberId: string
  let outsiderId: string
  let srcWsId: string
  let destWsId: string
  let srcOppId: string
  let srcKrId: string
  let srcFieldId: string
  let destKrId: string
  let destFieldId: string

  const oppParams = (orgSlug: string, workspaceSlug: string, opportunityId: string) => ({
    params: Promise.resolve({ orgSlug, workspaceSlug, opportunityId }),
  })
  const wsParams = (orgSlug: string, workspaceSlug: string) => ({
    params: Promise.resolve({ orgSlug, workspaceSlug }),
  })

  beforeAll(async () => {
    const url = new URL(databaseUrl!)
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/compass_e2e" || url.searchParams.has("schema")) {
      throw new Error("Requires isolated local compass_e2e")
    }
    pool = new Pool({ connectionString: databaseUrl, max: 6 })
    await pool.query(`CREATE SCHEMA "${schema}"`)
    url.searchParams.set("schema", schema)
    execFileSync("pnpm", ["exec", "prisma", "db", "push", "--url", url.toString()], { stdio: "pipe", timeout: 120_000 })
    prisma = new PrismaClient<Prisma.PrismaClientOptions>({ adapter: new PrismaPg(pool, { schema }) }).$extends(
      injectUpdatedAtExtension,
    ) as unknown as AppPrismaClient
    connection.schema = schema
    connection.prisma = prisma

    const org = await prisma.organization.create({ data: { slug: "p4-org", name: "Phase 4 Org" } })
    const admin = await prisma.user.create({ data: { email: "admin@route.test", name: "Admin" } })
    const member = await prisma.user.create({ data: { email: "member@route.test", name: "Member" } })
    const outsider = await prisma.user.create({ data: { email: "out@route.test", name: "Outsider" } })
    adminId = admin.id
    memberId = member.id
    outsiderId = outsider.id
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: adminId, role: "ADMIN" } })
    await prisma.organizationMember.create({ data: { organizationId: org.id, userId: memberId, role: "MEMBER" } })

    const srcWs = await prisma.workspace.create({ data: { organizationId: org.id, slug: "src-ws", name: "Source WS" } })
    const destWs = await prisma.workspace.create({ data: { organizationId: org.id, slug: "dest-ws", name: "Dest WS" } })
    srcWsId = srcWs.id
    destWsId = destWs.id

    for (const wsId of [srcWs.id, destWs.id]) {
      await prisma.workspaceMember.create({ data: { workspaceId: wsId, userId: adminId, role: "ADMIN" } })
      await prisma.workspaceMember.create({ data: { workspaceId: wsId, userId: memberId, role: "MEMBER" } })
    }

    const srcObj = await prisma.objective.create({ data: { workspaceId: srcWs.id, title: "Adoption" } })
    const srcKr = await prisma.keyResult.create({ data: { objectiveId: srcObj.id, title: "50 Teams", target: 50 } })
    srcKrId = srcKr.id

    const srcField = await prisma.customFieldDefinition.create({
      data: { workspaceId: srcWs.id, objectType: "OPPORTUNITY", name: "Segment", fieldType: "TEXT" },
    })
    srcFieldId = srcField.id

    const srcOpp = await prisma.opportunity.create({
      data: { workspaceId: srcWs.id, title: "HTTP Scoped Opp", seqPrefix: "OPP", seqNumber: 7, createdById: adminId },
    })
    srcOppId = srcOpp.id

    const srcSol = await prisma.solution.create({
      data: { workspaceId: srcOpp.workspaceId, opportunityId: srcOpp.id, title: "HTTP Solution", createdById: adminId },
    })
    await prisma.customFieldValue.create({ data: { fieldId: srcField.id, objectId: srcOpp.id, value: "Self-host" } })

    const imgName = `${randomUUID()}.png`
    memoryFiles.set(`docs/${srcWs.id}/images/${imgName}`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
    const doc = await prisma.doc.create({
      data: { workspaceId: srcWs.id, title: "HTTP Spec", content: `![shot](/api/docs/images/${srcWs.id}/${imgName})` },
    })
    const art = await prisma.artifact.create({
      data: { workspaceId: srcWs.id, title: "HTTP Mock", sourceType: "HTML_UPLOAD" },
    })
    const revId = randomUUID()
    const htmlBytes = new TextEncoder().encode("<!doctype html><p>route test</p>")
    const htmlPath = `artifacts/${srcWs.id}/${art.id}/${revId}-mock.html`
    memoryFiles.set(htmlPath, htmlBytes)
    await prisma.artifactRevision.create({
      data: {
        id: revId,
        artifactId: art.id,
        revisionNumber: 1,
        blobPathname: htmlPath,
        filename: "mock.html",
        mimeType: "text/html; charset=utf-8",
        byteSize: htmlBytes.byteLength,
        sha256: sha256(htmlBytes),
      },
    })
    await prisma.artifact.update({ where: { id: art.id }, data: { currentRevisionId: revId } })

    await prisma.entityLink.create({
      data: { workspaceId: srcWs.id, linkType: "OPPORTUNITY_TARGETS_KEY_RESULT", fromType: "OPPORTUNITY", fromId: srcOpp.id, toType: "KEY_RESULT", toId: srcKr.id },
    })
    await prisma.entityLink.create({
      data: { workspaceId: srcWs.id, linkType: "DOC_SPECIFIES_SCOPE", fromType: "DOC", fromId: doc.id, toType: "SOLUTION", toId: srcSol.id },
    })
    await prisma.entityLink.create({
      data: { workspaceId: srcWs.id, linkType: "ARTIFACT_ATTACHED_TO_SOLUTION", fromType: "ARTIFACT", fromId: art.id, toType: "SOLUTION", toId: srcSol.id },
    })

    // Destination workspace targets
    const destObj = await prisma.objective.create({ data: { workspaceId: destWs.id, title: "Adoption" } })
    const destKr = await prisma.keyResult.create({ data: { objectiveId: destObj.id, title: "50 Teams", target: 50 } })
    destKrId = destKr.id
    const destField = await prisma.customFieldDefinition.create({
      data: { workspaceId: destWs.id, objectType: "OPPORTUNITY", name: "Segment", fieldType: "TEXT" },
    })
    destFieldId = destField.id
  }, 180_000)

  afterAll(async () => {
    memoryFiles.clear()
    const disconnect = (prisma as unknown as Record<string, (() => Promise<void>) | undefined>)["$" + "disconnect"]?.bind(prisma)
    if (disconnect) await disconnect()
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined)
      await pool.end()
    }
  })

  it("enforces workspace-admin auth (401/404/403) and cross-workspace 404 isolation on export routes", async () => {
    connection.userId = null
    expect((await scopeRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))).status).toBe(401)
    expect((await bundleRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))).status).toBe(401)

    connection.userId = outsiderId
    expect((await scopeRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))).status).toBe(404)

    connection.userId = memberId
    expect((await scopeRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))).status).toBe(403)
    expect((await bundleRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))).status).toBe(403)

    // Admin of dest-ws must get 404 when requesting src-ws's opportunityId.
    connection.userId = adminId
    expect((await scopeRoute(new Request("http://x"), oppParams("p4-org", "dest-ws", srcOppId))).status).toBe(404)
    expect((await bundleRoute(new Request("http://x"), oppParams("p4-org", "dest-ws", srcOppId))).status).toBe(404)
  })

  it("runs full HTTP round-trip: scope preview -> bundle download -> dry-run plan -> fail-closed 422 -> resolved commit 200", async () => {
    connection.userId = adminId

    // 1. Scope preview
    const scopeRes = await scopeRoute(new Request("http://x"), oppParams("p4-org", "src-ws", srcOppId))
    expect(scopeRes.status).toBe(200)
    const scopeJson = await scopeRes.json()
    expect(scopeJson.counts.Opportunity).toBe(1)
    expect(scopeJson.counts.Solution).toBe(1)
    expect(scopeJson.outOfScope.map((o: { model: string }) => o.model).sort()).toEqual(["CustomFieldDefinition", "KeyResult"])

    // 2. Bundle download
    const bundleRes = await bundleRoute(new Request("http://x/bundle"), oppParams("p4-org", "src-ws", srcOppId))
    expect(bundleRes.status).toBe(200)
    expect(bundleRes.headers.get("content-type")).toBe("application/zip")
    const bundleBytes = new Uint8Array(await bundleRes.arrayBuffer())
    expect(bundleBytes.byteLength).toBeGreaterThan(100)

    const makeUploadReq = (resolutions?: unknown) => {
      const form = new FormData()
      form.set("file", new File([bundleBytes], "opp.compass.zip", { type: "application/zip" }))
      if (resolutions !== undefined) form.set("resolutions", JSON.stringify(resolutions))
      return new Request("http://x/import", { method: "POST", body: form })
    }

    // Plain member cannot plan or commit import
    connection.userId = memberId
    expect((await planRoute(makeUploadReq(), wsParams("p4-org", "dest-ws"))).status).toBe(403)
    expect((await commitRoute(makeUploadReq([]), wsParams("p4-org", "dest-ws"))).status).toBe(403)

    // 3. Dry-run plan in dest-ws
    connection.userId = adminId
    const planRes = await planRoute(makeUploadReq(), wsParams("p4-org", "dest-ws"))
    expect(planRes.status).toBe(200)
    const planJson = await planRes.json()
    expect(planJson.conflicts).toHaveLength(2)
    expect(planJson.canCommitWithoutResolutions).toBe(false)

    // 4. Fail-closed commit without resolutions -> 422 UNRESOLVED_CONFLICTS
    const failRes = await commitRoute(makeUploadReq([]), wsParams("p4-org", "dest-ws"))
    expect(failRes.status).toBe(422)
    const failJson = await failRes.json()
    expect(failJson.code).toBe("UNRESOLVED_CONFLICTS")

    // 5. Commit with explicit resolutions -> 200
    const resolutions = [
      { conflictKey: conflictKeyFor("KeyResult", srcKrId), action: "map", targetId: destKrId },
      { conflictKey: conflictKeyFor("CustomFieldDefinition", srcFieldId), action: "map", targetId: destFieldId },
    ]
    const commitRes = await commitRoute(makeUploadReq(resolutions), wsParams("p4-org", "dest-ws"))
    expect(commitRes.status).toBe(200)
    const report = await commitRes.json()
    expect(report.destinationWorkspaceId).toBe(destWsId)
    expect(report.rootDisplayId).toBe("OPP-1")
    expect(report.createdCounts.Opportunity).toBe(1)
    expect(report.createdCounts.Solution).toBe(1)
    expect(report.createdCounts.CustomFieldValue).toBe(1)
    expect(report.blobsTransferred.uniqueBlobCount).toBe(2)

    const destDoc = await prisma.doc.findFirstOrThrow({ where: { workspaceId: destWsId } })
    expect(destDoc.content).toContain(`/api/docs/images/${destWsId}/`)
    expect(destDoc.content).not.toContain(srcWsId)
  })
})
