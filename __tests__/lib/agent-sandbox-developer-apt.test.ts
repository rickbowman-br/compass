import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  boot: vi.fn(),
  runStep: vi.fn(),
  steps: [] as Array<{ label: string; cmd: string; args: string[]; sudo?: boolean }>,
  snapshot: vi.fn(),
  stop: vi.fn(),
}))

// Only the sandbox primitives are replaced; the recipe, scripts and fingerprint under test are the real ones.
vi.mock("@/lib/agent-sandbox", () => ({
  computeDepsFingerprint: () => "base-fingerprint",
  bootSandboxFromSnapshot: m.boot,
  runStep: m.runStep,
}))

import {
  DEVELOPER_APT_PACKAGES,
  DEVELOPER_APT_POSTGRES_MAJOR,
  PGDG_KEY_FINGERPRINT,
  developerAptInstallScript,
} from "@/lib/agent-sandbox-developer-apt"
import { buildDeveloperSnapshot, computeDeveloperFingerprint, developerSmokeScript } from "@/lib/agent-sandbox-developer"

beforeEach(() => {
  m.steps.length = 0
  m.snapshot.mockResolvedValue({ imageId: "compass-agent-golden:1", sizeBytes: 10 })
  m.stop.mockResolvedValue(undefined)
  m.boot.mockResolvedValue({ name: "box", snapshot: m.snapshot, stop: m.stop })
  m.runStep.mockImplementation(async (_sandbox: unknown, label: string, params: { cmd: string; args: string[]; sudo?: boolean }) => {
    m.steps.push({ label, ...params })
    return label === "smoke" || label === "verify" ? "PostgreSQL 16.16 (Debian)" : ""
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe("Debian (apt) developer layer", () => {
  const script = developerAptInstallScript()

  it("installs PostgreSQL 16 from the PGDG repository, because Debian 12 itself ships 15", () => {
    expect(DEVELOPER_APT_POSTGRES_MAJOR).toBe(16)
    expect(DEVELOPER_APT_PACKAGES).toEqual(expect.arrayContaining(["postgresql-16", "postgresql-client-16", "g++", "make", "xz-utils"]))
    expect(script).toContain("apt.postgresql.org/pub/repos/apt")
    expect(script).toContain("${VERSION_CODENAME}-pgdg")
    expect(script).toContain(`apt-get install -y -qq --no-install-recommends ${DEVELOPER_APT_PACKAGES.join(" ")}`)
  })

  it("puts the server tools on PATH (PGDG keeps initdb/pg_ctl in a versioned directory) and the smoke check requires it", () => {
    expect(script).toContain("/usr/local/bin")
    expect(developerSmokeScript()).toContain("command -v initdb pg_ctl postgres psql")
  })

  it("verifies the repository signing key by fingerprint and pins the repository to it", () => {
    expect(PGDG_KEY_FINGERPRINT).toMatch(/^[0-9A-F]{40}$/)
    expect(script).toContain(`grep -qx ${PGDG_KEY_FINGERPRINT}`)
    expect(script).toContain("PGDG signing key fingerprint mismatch")
    expect(script).toContain("signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc")
  })

  it("fails fast, never creates a default cluster, and leaves no apt lists in the committed image", () => {
    expect(script.split("\n")[0]).toBe("set -euo pipefail")
    expect(script).toContain("create_main_cluster = false")
    expect(script).toContain("rm -rf /var/lib/apt/lists/*")
    expect(script).not.toContain("dnf")
  })
})

describe("developer layer fingerprint", () => {
  it("differs under the docker provider and is the Vercel value everywhere else", () => {
    const unset = computeDeveloperFingerprint()
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "vercel")
    expect(computeDeveloperFingerprint()).toBe(unset)
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "docker")
    const docker = computeDeveloperFingerprint()
    expect(docker).toMatch(/^[0-9a-f]{64}$/)
    expect(docker).not.toBe(unset)
  })
})

describe("buildDeveloperSnapshot", () => {
  it("installs with apt, never dnf, under the docker provider, then the common steps and the smoke check", async () => {
    vi.stubEnv("AGENT_SANDBOX_PROVIDER", "docker")
    const result = await buildDeveloperSnapshot({ baseSnapshotId: "compass-agent-golden:0" })
    expect(m.steps.map((step) => step.label)).toEqual(["apt", "pnpm", "node", "pg-bake", "smoke", "verify"])
    expect(m.steps[0]).toMatchObject({ cmd: "bash" })
    expect(m.steps[0].sudo).toBeUndefined() // the script calls sudo itself; the layer runs as the sandbox user
    expect(m.steps.some((step) => step.cmd === "dnf")).toBe(false)
    expect(result).toMatchObject({ snapshotId: "compass-agent-golden:1", baseSnapshotId: "compass-agent-golden:0", postgresVersion: "16.16" })
  })

  it("still uses dnf on the default (Vercel) provider", async () => {
    await buildDeveloperSnapshot({ baseSnapshotId: "snap_base" })
    expect(m.steps[0]).toMatchObject({ label: "dnf", cmd: "dnf", sudo: true })
    expect(m.steps.map((step) => step.label)).not.toContain("apt")
  })
})
