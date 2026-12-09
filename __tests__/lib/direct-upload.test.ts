import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const client = vi.hoisted(() => ({ generateClientTokenFromReadWriteToken: vi.fn(), put: vi.fn() }))
vi.mock("@vercel/blob/client", () => client)

import { createDirectUpload, createDirectUploadToken, privateDirectUploadConfigured } from "@/lib/storage/direct-upload"
import { verifyLocalUploadGrant } from "@/lib/storage/local-upload"
import { uploadToTarget } from "@/lib/storage/direct-upload-client"

const base = { pathname: "a/b.html", allowedContentTypes: ["text/html"], maxBytes: 10, validUntil: 123, ttlSeconds: 60 }

describe("direct upload (server)", () => {
  beforeEach(() => {
    client.generateClientTokenFromReadWriteToken.mockReset().mockResolvedValue("tok")
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("VERCEL", "1") // Blob deployment; DATABASE_URL alone (CI) would select local disk
  })
  afterEach(() => vi.unstubAllEnvs())

  it("private store: scopes the credential and uses the artifact token", async () => {
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", " secret ")
    expect(privateDirectUploadConfigured()).toBe(true)
    await expect(createDirectUploadToken({ ...base, store: "private", allowOverwrite: false })).resolves.toBe("tok")
    expect(client.generateClientTokenFromReadWriteToken).toHaveBeenCalledWith({
      token: "secret", pathname: "a/b.html", allowedContentTypes: ["text/html"], maximumSizeInBytes: 10,
      validUntil: 123, addRandomSuffix: false, allowOverwrite: false,
    })
  })

  it("private store: fails with the caller's message when not configured", async () => {
    expect(privateDirectUploadConfigured()).toBe(false)
    await expect(createDirectUploadToken({ ...base, store: "private" })).rejects.toThrow("Private artifact storage is not configured")
    await expect(createDirectUploadToken({ ...base, store: "private", notConfiguredMessage: "Direct upload is not configured" })).rejects.toThrow("Direct upload is not configured")
    expect(client.generateClientTokenFromReadWriteToken).not.toHaveBeenCalled()
  })

  it("createDirectUpload returns the credential as spreadable response fields", async () => {
    vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "secret")
    await expect(createDirectUpload({ ...base, store: "private" })).resolves.toEqual({ clientToken: "tok" })
  })

  it("public store: uses the ambient token (no explicit token) and omits an unset allowOverwrite", async () => {
    await createDirectUploadToken({ ...base, store: "public" })
    const arg = client.generateClientTokenFromReadWriteToken.mock.calls[0][0]
    expect(arg).not.toHaveProperty("token")
    expect(arg).not.toHaveProperty("allowOverwrite")
  })
})

describe("direct upload (local disk, self-hosted)", () => {
  beforeEach(() => {
    client.generateClientTokenFromReadWriteToken.mockReset()
    vi.stubEnv("DATABASE_URL", "postgres://x"); vi.stubEnv("VERCEL", ""); vi.stubEnv("ARTIFACT_BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("AUTH_SECRET", "s3cret"); vi.stubEnv("COMPASS_ENV", "production"); vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://compass.example.ts.net")
  })
  afterEach(() => vi.unstubAllEnvs())

  it("issues a signed absolute PUT target on the app route instead of requiring a Blob token", async () => {
    expect(privateDirectUploadConfigured()).toBe(true)
    const fields = await createDirectUpload({ ...base, validUntil: Date.now() + 60_000, store: "private" })
    if (!("upload" in fields)) throw new Error("expected an upload target")
    expect(fields.clientToken).toBe("")
    expect(fields.upload.method).toBe("PUT")
    expect(fields.upload.headers).toEqual({ "Content-Type": "text/html" })
    const url = new URL(fields.upload.url)
    expect(url.origin + url.pathname).toBe("https://compass.example.ts.net/api/storage/local-upload")
    expect(verifyLocalUploadGrant(url.searchParams.get("t")!)).toEqual({ pathname: "a/b.html", contentType: "text/html", fileSize: 10 })
    expect(client.generateClientTokenFromReadWriteToken).not.toHaveBeenCalled()
  })

  it("rejects tampered, expired and wrongly-keyed grants", async () => {
    const fields = await createDirectUpload({ ...base, validUntil: Date.now() + 60_000, store: "private" })
    const token = new URL((fields as { upload: { url: string } }).upload.url).searchParams.get("t")!
    const [encoded, sig] = token.split(".")
    const forged = Buffer.from(JSON.stringify({ p: "docs/other.png", c: "text/html", n: 10, e: Date.now() + 1e6 })).toString("base64url")
    expect(() => verifyLocalUploadGrant(`${forged}.${sig}`)).toThrow("Invalid upload grant")
    expect(() => verifyLocalUploadGrant(token, Date.now() + 120_000)).toThrow("expired")
    vi.stubEnv("AUTH_SECRET", "other")
    expect(() => verifyLocalUploadGrant(`${encoded}.${sig}`)).toThrow("Invalid upload grant")
  })
})

describe("direct upload (browser)", () => {
  it("puts the file with the issued credential and reports progress", async () => {
    client.put.mockReset().mockResolvedValue({ url: "https://s/x" })
    const onProgress = vi.fn()
    const file = new Blob(["x"])
    const out = await uploadToTarget({ pathname: "p", clientToken: "t", access: "private" }, file, { contentType: "application/zip", onProgress })
    expect(out).toEqual({ url: "https://s/x" })
    const [pathname, body, options] = client.put.mock.calls[0]
    expect([pathname, body]).toEqual(["p", file])
    expect(options).toMatchObject({ access: "private", token: "t", contentType: "application/zip" })
    options.onUploadProgress({ percentage: 40 })
    expect(onProgress).toHaveBeenCalledWith(40)
  })
})
