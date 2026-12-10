import { NextRequest, NextResponse } from "next/server"
import { getArtifactStorage, shouldUseLocalStorage } from "@/lib/artifact-storage"
import { verifyLocalUploadGrant } from "@/lib/storage/local-upload"

// Excluded from the proxy matcher (see proxy.ts): the signed grant in `t` is the credential, an agent has no session cookie,
// and the proxy would buffer and truncate large bodies.
const noStore = { "cache-control": "private, no-store" }

export async function PUT(req: NextRequest) {
  if (!shouldUseLocalStorage()) return NextResponse.json({ error: "Not found" }, { status: 404, headers: noStore })
  let grant: ReturnType<typeof verifyLocalUploadGrant>
  try {
    grant = verifyLocalUploadGrant(req.nextUrl.searchParams.get("t") ?? "")
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Invalid upload grant" }, { status: 403, headers: noStore })
  }
  const contentType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  if (contentType !== grant.contentType.toLowerCase()) {
    return NextResponse.json({ error: "Content type does not match the upload grant" }, { status: 415, headers: noStore })
  }
  const declared = Number(req.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > 0 && declared !== grant.fileSize) {
    return NextResponse.json({ error: "Upload size does not match the upload grant" }, { status: 413, headers: noStore })
  }
  const bytes = new Uint8Array(await req.arrayBuffer())
  if (bytes.byteLength !== grant.fileSize) {
    return NextResponse.json({ error: "Upload size does not match the upload grant" }, { status: 413, headers: noStore })
  }
  const result = await getArtifactStorage().put(grant.pathname, bytes, grant.contentType, { overwrite: false })
  if (result.created === false) return NextResponse.json({ error: "This upload was already used" }, { status: 409, headers: noStore })
  return new NextResponse(null, { status: 200, headers: noStore }) // 200, not 201: the prepare-upload tools tell agents "success is HTTP 200"
}
