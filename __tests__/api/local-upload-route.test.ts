import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { rm } from "node:fs/promises"
import { NextRequest } from "next/server"

vi.mock("@/lib/db", () => ({ default: () => ({}) }))
vi.mock("@/lib/workspace-export/asset-journal", () => ({ lookupImportAssetMapping: async () => null }))

import { PUT } from "@/app/api/storage/local-upload/route"
import { createLocalUploadTarget } from "@/lib/storage/local-upload"
import { getArtifactStorage } from "@/lib/artifact-storage"

const PATH = "docs/00000000-0000-4000-8000-000000000000/images/local-upload-test.png"
const bytes = new Uint8Array([1, 2, 3, 4])

function request(token: string, init: { type?: string; body?: Uint8Array } = {}) {
  return new NextRequest(`https://compass.example/api/storage/local-upload?t=${encodeURIComponent(token)}`, {
    method: "PUT", headers: { "content-type": init.type ?? "image/png" }, body: Buffer.from(init.body ?? bytes),
  })
}
function grantToken(overrides: Partial<{ fileSize: number; expiresAt: number }> = {}) {
  const target = createLocalUploadTarget({ pathname: PATH, contentType: "image/png", fileSize: 4, expiresAt: Date.now() + 60_000, ...overrides })
  return new URL(target.url).searchParams.get("t")!
}

describe("PUT /api/storage/local-upload", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgres://x"); vi.stubEnv("VERCEL", ""); vi.stubEnv("AUTH_SECRET", "s3cret")
    vi.stubEnv("COMPASS_ENV", "production"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://compass.example")
  })
  afterEach(async () => { vi.unstubAllEnvs(); await rm("/tmp/compass-artifacts/docs/00000000-0000-4000-8000-000000000000", { recursive: true, force: true }) })

  it("writes the object once, then refuses a replay", async () => {
    expect((await PUT(request(grantToken()))).status).toBe(201)
    expect(await getArtifactStorage().get(PATH)).toEqual(bytes)
    expect((await PUT(request(grantToken()))).status).toBe(409)
  })

  it("rejects a bad token, wrong content type, and wrong size without writing", async () => {
    expect((await PUT(request("nope"))).status).toBe(403)
    expect((await PUT(request(grantToken(), { type: "text/html" }))).status).toBe(415)
    expect((await PUT(request(grantToken({ fileSize: 9 })))).status).toBe(413)
    expect(await getArtifactStorage().get(PATH)).toBeNull()
  })

  it("is not served on a deployment that is not on local storage", async () => {
    const token = grantToken()
    vi.stubEnv("VERCEL", "1")
    expect((await PUT(request(token))).status).toBe(404)
  })
})
