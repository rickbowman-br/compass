import { readFileSync } from "node:fs"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createPresignedUpload, s3ObjectKey } from "@/lib/storage/s3"
import { createDirectUpload, privateDirectUploadConfigured } from "@/lib/storage/direct-upload"
import { privateUploadReceiptSecret } from "@/lib/storage/receipt-secrets"

const WS = "11111111-2222-3333-4444-555555555555"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"

function s3Env() {
  vi.stubEnv("COMPASS_STORAGE_BACKEND", "s3")
  vi.stubEnv("COMPASS_S3_BUCKET", "compass-test-files")
  vi.stubEnv("COMPASS_S3_REGION", "us-east-1")
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIAEXAMPLE")
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "test-only-not-a-real-secret")
  vi.stubEnv("AWS_PROFILE", "")
  vi.stubEnv("AWS_SESSION_TOKEN", "")
  vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", "/dev/null")
  vi.stubEnv("AWS_CONFIG_FILE", "/dev/null")
  vi.stubEnv("VERCEL", "")
  vi.stubEnv("AWS_ROLE_ARN", "")
}
beforeEach(s3Env)
afterEach(() => vi.unstubAllEnvs())

describe("staging keys", () => {
  it("map direct-upload staging pathnames under tmp/ so one lifecycle rule can expire them", () => {
    expect(s3ObjectKey("artifacts", `artifact-staging/${WS}/${UUID}.html`)).toBe(`tmp/artifact-staging/${WS}/${UUID}.html`)
    expect(s3ObjectKey("artifacts", `workspace-import-staging/${WS}/${UUID}.zip`)).toBe(`tmp/workspace-import-staging/${WS}/${UUID}.zip`)
    expect(s3ObjectKey("artifacts", `docs/${WS}/images/${UUID}.png`)).toBe(`artifacts/docs/${WS}/images/${UUID}.png`)
    expect(s3ObjectKey("research", `artifact-staging/${WS}/x`)).toBe(`research/artifact-staging/${WS}/x`) // only the artifacts store stages
  })
})

describe("createPresignedUpload: uploads only, short-lived, pinned", () => {
  const input = { store: "artifacts" as const, pathname: `docs/${WS}/images/${UUID}.png`, contentType: "image/png", fileSize: 1234, expiresInSeconds: 600 }

  it("signs the key, content type, exact length and create-only into the URL, and returns every header the client must send", async () => {
    const target = await createPresignedUpload(input)
    const url = new URL(target.url)
    expect(target.method).toBe("PUT")
    expect(url.pathname).toBe(`/artifacts/docs/${WS}/images/${UUID}.png`) // virtual-host style puts the bucket in the host
    expect(url.hostname).toContain("compass-test-files")
    expect(url.searchParams.get("X-Amz-Expires")).toBe("600")
    const signed = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";")
    expect(signed).toEqual(expect.arrayContaining(["content-length", "content-type", "if-none-match", "cache-control", "content-disposition", "host"]))
    expect(target.headers).toEqual({
      "If-None-Match": "*",
      "Content-Type": "image/png",
      "Cache-Control": "private, no-store",
      "Content-Disposition": "attachment",
    })
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/)
  })

  it("is a PUT: no presigned GET exists anywhere in the code", () => {
    const root = path.resolve(__dirname, "../..")
    const source = readFileSync(path.join(root, "lib/storage/s3.ts"), "utf8")
    expect(source.match(/getSignedUrl\(/g)).toHaveLength(1)
    expect(source).toMatch(/getSignedUrl\(client, new PutObjectCommand/)
    expect(source).not.toMatch(/getSignedUrl\(client, new GetObjectCommand/)
  })

  it("the public store signs the no-store policy, and an invalid public pathname is never signed", async () => {
    const target = await createPresignedUpload({ ...input, store: "public", pathname: `feedback/${WS}/${UUID}-a.png` })
    expect(target.headers["Cache-Control"]).toBe("no-store")
    expect(new URL(target.url).pathname).toBe(`/public/feedback/${WS}/${UUID}-a.png`)
    await expect(createPresignedUpload({ ...input, pathname: "../x" })).rejects.toThrow("Invalid storage path")
  })

  it.each([0, -1, 1.5, Number.NaN])("refuses a size of %s", async (fileSize) => {
    await expect(createPresignedUpload({ ...input, fileSize })).rejects.toThrow("Invalid upload size")
  })

  it.each([0, -5, 1.5, 3601, 7 * 24 * 3600])("refuses a lifetime of %s seconds", async (expiresInSeconds) => {
    await expect(createPresignedUpload({ ...input, expiresInSeconds })).rejects.toThrow(/expire within one hour/)
  })

  it("two different uploads never share a signature", async () => {
    const a = await createPresignedUpload(input)
    const b = await createPresignedUpload({ ...input, fileSize: 1235 })
    expect(a.url).not.toBe(b.url)
  })

  it("is unavailable unless the backend is s3", async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    await expect(createPresignedUpload(input)).rejects.toThrow("COMPASS_STORAGE_BACKEND=s3")
  })
})

describe("createDirectUpload", () => {
  const base = { allowedContentTypes: ["image/png"], maxBytes: 99, validUntil: Date.now() + 60_000, ttlSeconds: 600 }

  it("private S3: a presigned target, an empty clientToken so the response shape does not depend on the backend, no url", async () => {
    const result = await createDirectUpload({ ...base, store: "private", pathname: `docs/${WS}/images/${UUID}.png` })
    expect(result).toMatchObject({ clientToken: "", backend: "s3", upload: { method: "PUT" } })
    expect(result).not.toHaveProperty("url")
  })

  it("public S3: also returns the app route the finished upload is served at", async () => {
    const result = await createDirectUpload({ ...base, store: "public", pathname: `feedback/${WS}/${UUID}-a.png` })
    expect(result).toMatchObject({ clientToken: "", backend: "s3", url: `/api/files/public/feedback/${WS}/${UUID}-a.png` })
  })

  it("public S3 refuses a pathname the route would not serve", async () => {
    await expect(createDirectUpload({ ...base, store: "public", pathname: `feedback/${WS}/${Date.now()}-a.png` })).rejects.toThrow("Not a public file key")
  })

  it("pins the first content type", async () => {
    const result = await createDirectUpload({ ...base, allowedContentTypes: ["application/zip", "application/octet-stream"], store: "private", pathname: `workspace-import-staging/${WS}/${UUID}.zip` })
    expect(result).toMatchObject({ upload: { headers: { "Content-Type": "application/zip" } } })
  })

  it("Vercel Blob (default) still returns exactly { clientToken }", async () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("VERCEL", "1") // a Blob deployment; without it DATABASE_URL (set in CI) selects local disk
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
    const result = await createDirectUpload({ ...base, store: "private", pathname: `docs/${WS}/images/${UUID}.png` })
    expect(Object.keys(result)).toEqual(["clientToken"])
    expect(typeof (result as { clientToken: string }).clientToken).toBe("string")
  })
})

describe("who can sign receipts and whether direct upload is available", () => {
  it("S3 requires an explicit receipt secret: it never falls back to a Blob token", () => {
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
    expect(privateUploadReceiptSecret()).toBeNull()
    expect(privateDirectUploadConfigured()).toBe(false)
    vi.stubEnv("ARTIFACT_UPLOAD_RECEIPT_SECRET", "a-long-explicit-secret")
    expect(privateUploadReceiptSecret()).toBe("a-long-explicit-secret")
    expect(privateDirectUploadConfigured()).toBe(true)
    vi.stubEnv("COMPASS_S3_BUCKET", "")
    expect(privateDirectUploadConfigured()).toBe(false)
  })

  it("on Blob (default) the receipt secret falls back to the store token exactly as before", () => {
    vi.stubEnv("COMPASS_STORAGE_BACKEND", "")
    vi.stubEnv("VERCEL", "1")
    vi.stubEnv("ARTIFACT_UPLOAD_RECEIPT_SECRET", "")
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_fixture_test")
    expect(privateUploadReceiptSecret()).toBe("vercel_blob_rw_fixture_test")
    expect(privateDirectUploadConfigured()).toBe(true)
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "")
    expect(privateDirectUploadConfigured()).toBe(false)
  })
})
