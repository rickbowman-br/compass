import { describe, expect, it, vi } from "vitest"
import {
  DEFAULT_DOCKER_SHM_SIZE,
  DockerEgressUnenforceableError,
  DockerSandboxImageMissingError,
  DockerSandboxNotFoundError,
  SANDBOX_IMAGE_MISSING_CODE,
  containerNameFor,
  createDockerPersistentStopHooks,
  createDockerSandboxProvider,
  type CliOptions,
  type CliResult,
  type ContainerCli,
} from "@/lib/sandbox-provider-docker"

type Call = { args: string[]; opts?: CliOptions }

const ok = (stdout = ""): CliResult => ({ code: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) })
const fail = (code: number, stderr = ""): CliResult => ({ code, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) })

function inspectJson(state: string, labels: Record<string, string> = {}, name = "/box", startedAt?: string): string {
  return JSON.stringify({ Name: name, State: { Status: state, ...(startedAt ? { StartedAt: startedAt } : {}) }, Config: { Labels: labels } })
}

/** A scripted CLI: the first matching responder wins; unmatched calls succeed with empty output. */
function fakeCli(responders: Array<(args: string[], opts?: CliOptions) => CliResult | undefined> = []) {
  const calls: Call[] = []
  const cli: ContainerCli = async (args, opts) => {
    calls.push({ args, opts })
    for (const responder of responders) {
      const result = responder(args, opts)
      if (result) return result
    }
    return ok()
  }
  return { cli, calls }
}

const is = (...prefix: string[]) => (args: string[]) => prefix.every((part, index) => args[index] === part)
const E = (values: Record<string, string> = {}) => values as NodeJS.ProcessEnv
const bootOptions = { snapshotId: "compass-agent-golden:1", timeoutMs: 120_000 }

describe("docker sandbox provider: naming", () => {
  it("maps names onto container-safe names deterministically", () => {
    expect(containerNameFor("agent-run_42.a")).toBe("agent-run_42.a")
    expect(containerNameFor("conv:abc/def")).toBe("conv-abc-def")
    expect(containerNameFor("--x")).toBe("x")
    expect(containerNameFor("")).toBe("sandbox")
    expect(containerNameFor("a".repeat(300))).toHaveLength(120)
  })
})

describe("docker sandbox provider: boot", () => {
  it("runs the image detached with name, labels, init and a self-removing lifetime", async () => {
    const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running", { "compass.sandbox-name": "run-1", "compass.tag.run": "r1" }, "/run-1")) : undefined)])
    const provider = createDockerSandboxProvider({ cli, env: E() })
    const box = await provider.boot({ ...bootOptions, name: "run-1", tags: { run: "r1" } })
    const run = calls[0].args
    expect(run.slice(0, 3)).toEqual(["run", "-d", "--init"])
    expect(run).toContain("--rm")
    expect(run[run.indexOf("--name") + 1]).toBe("run-1")
    expect(run).toContain("compass.tag.run=r1")
    expect(run).toContain("COMPASS_SANDBOX_GRACE_S=120")
    expect(run).toContain("compass-agent-golden:1")
    expect(run[run.indexOf("--shm-size") + 1]).toBe(DEFAULT_DOCKER_SHM_SIZE)
    expect(run[run.indexOf("-w") + 1]).toBe("/vercel/sandbox")
    expect(box.name).toBe("run-1")
    expect(box.status).toBe("running")
    expect(box.tags).toEqual({ run: "r1" })
    expect(box.expiresAt).toBeInstanceOf(Date)
  })

  it("falls back to the default --shm-size when AGENT_SANDBOX_DOCKER_SHM_SIZE is not a valid docker size", async () => {
    for (const bad of ["lots", "-1", "1.5g", "12 mb", "m"]) {
      const run = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
      await createDockerSandboxProvider({ cli: run.cli, env: E({ AGENT_SANDBOX_DOCKER_SHM_SIZE: bad }) }).boot(bootOptions)
      expect(run.calls[0].args[run.calls[0].args.indexOf("--shm-size") + 1]).toBe(DEFAULT_DOCKER_SHM_SIZE)
    }
  })

  it("supports overriding or disabling --shm-size via AGENT_SANDBOX_DOCKER_SHM_SIZE", async () => {
    const custom = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
    await createDockerSandboxProvider({ cli: custom.cli, env: E({ AGENT_SANDBOX_DOCKER_SHM_SIZE: "256m" }) }).boot(bootOptions)
    expect(custom.calls[0].args[custom.calls[0].args.indexOf("--shm-size") + 1]).toBe("256m")

    for (const offValue of ["default", "off", "0"]) {
      const disabled = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
      await createDockerSandboxProvider({ cli: disabled.cli, env: E({ AGENT_SANDBOX_DOCKER_SHM_SIZE: offValue }) }).boot(bootOptions)
      expect(disabled.calls[0].args).not.toContain("--shm-size")
    }
  })

  it("keeps a persistent sandbox's disk (no --rm) and applies resource and network settings", async () => {
    const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
    const provider = createDockerSandboxProvider({
      cli,
      env: E({ AGENT_SANDBOX_DOCKER_NETWORK: "compass-sandboxes", AGENT_SANDBOX_DOCKER_MEMORY: "4g", AGENT_SANDBOX_DOCKER_CPUS: "2" }),
    })
    await provider.boot({ ...bootOptions, persistent: true })
    const run = calls[0].args
    expect(run).not.toContain("--rm")
    expect(run[run.indexOf("--network") + 1]).toBe("compass-sandboxes")
    expect(run[run.indexOf("--memory") + 1]).toBe("4g")
    expect(run[run.indexOf("--cpus") + 1]).toBe("2")
  })

  it("enforces deny-all with --network none", async () => {
    const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
    await createDockerSandboxProvider({ cli, env: E() }).boot({ ...bootOptions, networkPolicy: "deny-all" })
    const run = calls[0].args
    expect(run[run.indexOf("--network") + 1]).toBe("none")
  })

  it("refuses an allowlist it cannot enforce before starting anything", async () => {
    const { cli, calls } = fakeCli()
    const provider = createDockerSandboxProvider({ cli, env: E() })
    await expect(provider.boot({ ...bootOptions, networkPolicy: { allow: ["api.anthropic.com"] } })).rejects.toBeInstanceOf(DockerEgressUnenforceableError)
    expect(calls).toHaveLength(0)
  })

  it("fails closed by default: with no egress setting the provider refuses to boot a run, and starts nothing", async () => {
    // The policy shape agent runs actually request (lib/agent-github-access.ts): an allowlist plus denied subnets.
    const agentPolicy = { allow: ["api.anthropic.com", "github.com"], denySubnets: ["169.254.0.0/16", "10.0.0.0/8"] }
    const { cli, calls } = fakeCli()
    await expect(createDockerSandboxProvider({ cli, env: E() }).boot({ ...bootOptions, name: "run-1", networkPolicy: agentPolicy })).rejects.toThrow(/AGENT_SANDBOX_DOCKER_EGRESS=unrestricted/)
    expect(calls).toHaveLength(0)
  })

  it("fails closed through the selector too (no CLI is ever spawned)", async () => {
    const { getSandboxProvider } = await import("@/lib/sandbox-provider-select")
    const provider = getSandboxProvider(E({ AGENT_SANDBOX_PROVIDER: "docker" }))
    await expect(provider.boot({ ...bootOptions, networkPolicy: { allow: ["api.anthropic.com"] } })).rejects.toBeInstanceOf(DockerEgressUnenforceableError)
  })

  it("only the exact opt-in value unlocks it: empty, false-looking and near-miss values still refuse", async () => {
    for (const value of ["", "0", "false", "no", "allow", "true", "1", "unrestricted-ish"]) {
      const { cli, calls } = fakeCli()
      const provider = createDockerSandboxProvider({ cli, env: E({ AGENT_SANDBOX_DOCKER_EGRESS: value }) })
      await expect(provider.boot({ ...bootOptions, networkPolicy: { allow: ["api.anthropic.com"] } }), value).rejects.toBeInstanceOf(DockerEgressUnenforceableError)
      expect(calls).toHaveLength(0)
    }
  })

  it("accepts an allowlist only when the operator opts in to unrestricted egress", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running")) : undefined)])
    const provider = createDockerSandboxProvider({ cli, env: E({ AGENT_SANDBOX_DOCKER_EGRESS: "unrestricted" }) })
    await provider.boot({ ...bootOptions, networkPolicy: { allow: ["api.anthropic.com"] } })
    expect(calls[0].args).toContain("run")
    expect(calls[0].args).not.toContain("none")
    warn.mockRestore()
  })

  it("surfaces a failed start with the CLI's last stderr lines", async () => {
    const { cli } = fakeCli([(args) => (is("run")(args) ? fail(125, "Unable to find image 'x' locally\nboom") : undefined)])
    await expect(createDockerSandboxProvider({ cli, env: E() }).boot(bootOptions)).rejects.toThrow(/boot sandbox from image compass-agent-golden:1 failed \(exit 125\).*boom/)
  })

  it.each([
    "Error: compass-agent-golden:1: image not known",
    "Error: No such image: compass-agent-golden:1",
    "Error: image not found",
    'Error: short-name "compass-agent-golden:1" did not resolve to an alias and no unqualified-search registries are defined',
  ])("maps podman exit 125 missing-image stderr (%s) to DockerSandboxImageMissingError", async (stderr) => {
    const { cli } = fakeCli([(args) => (is("run")(args) ? fail(125, stderr) : undefined)])
    const err = await createDockerSandboxProvider({ cli, env: E() }).boot(bootOptions).catch((e) => e)
    expect(err).toBeInstanceOf(DockerSandboxImageMissingError)
    expect(err).toMatchObject({
      code: SANDBOX_IMAGE_MISSING_CODE,
      status: 503,
      imageTag: "compass-agent-golden:1",
    })
    expect(err.message).toContain("compass-agent-golden:1")
    expect(err.message).toContain("run bin/rebuild-golden.sh rebuild on the homelab host")
  })

  it("does not map non-125 exit codes or unrelated exit 125 errors to DockerSandboxImageMissingError", async () => {
    const non125 = fakeCli([(args) => (is("run")(args) ? fail(1, "Error: image not known") : undefined)])
    const err1 = await createDockerSandboxProvider({ cli: non125.cli, env: E() }).boot(bootOptions).catch((e) => e)
    expect(err1).not.toBeInstanceOf(DockerSandboxImageMissingError)
    expect(err1.message).toMatch(/boot sandbox from image compass-agent-golden:1 failed \(exit 1\)/)

    const other125 = fakeCli([(args) => (is("run")(args) ? fail(125, "Error: container name already in use") : undefined)])
    const err2 = await createDockerSandboxProvider({ cli: other125.cli, env: E() }).boot(bootOptions).catch((e) => e)
    expect(err2).not.toBeInstanceOf(DockerSandboxImageMissingError)
    expect(err2.message).toMatch(/boot sandbox from image compass-agent-golden:1 failed \(exit 125\).*already in use/)
  })
})

async function runningBox(responders: Array<(args: string[], opts?: CliOptions) => CliResult | undefined> = [], env: NodeJS.ProcessEnv = E()) {
  const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running", { "compass.sandbox-name": "box" })) : undefined), ...responders])
  const box = await createDockerSandboxProvider({ cli, env }).boot({ ...bootOptions, name: "box" })
  calls.length = 0
  return { box, calls }
}

describe("docker sandbox provider: commands", () => {
  it("runs a foreground command as the sandbox user, in its cwd, passing env by name only", async () => {
    const { box, calls } = await runningBox([(args) => (is("exec")(args) ? fail(3) : undefined)])
    const result = await box.runCommand({ cmd: "node", args: ["a.js"], cwd: "/vercel/sandbox/repos", env: { API_KEY: "s3cret" } })
    expect(result).toEqual({ exitCode: 3 })
    const { args, opts } = calls[0]
    expect(args).toEqual(["exec", "-u", "vercel-sandbox", "-w", "/vercel/sandbox/repos", "-e", "API_KEY", "box", "node", "a.js"])
    expect(args.join(" ")).not.toContain("s3cret")
    expect(opts?.env).toEqual({ API_KEY: "s3cret" })
  })

  it("runs as root for sudo and enforces timeoutMs inside the sandbox", async () => {
    const { box, calls } = await runningBox()
    await box.runCommand({ cmd: "dnf", args: ["-y", "install", "x"], sudo: true, timeoutMs: 2500 })
    expect(calls[0].args).toEqual(["exec", "-u", "root", "-w", "/vercel/sandbox", "box", "timeout", "-k", "5", "3", "dnf", "-y", "install", "x"])
  })

  it("starts a detached command under the output-recording wrapper and returns once it is running", async () => {
    const { box, calls } = await runningBox()
    const handle = await box.runCommand({ cmd: "node", args: ["turn.js"], detached: true, env: { TOKEN: "t0ken" } })
    expect(handle.cmdId).toMatch(/^cmd_[0-9a-f]{18}$/)
    expect(handle.exitCode).toBeNull()
    const [mkdir, start] = calls
    expect(mkdir.args.slice(0, 5)).toEqual(["exec", "-u", "root", "-w", "/vercel/sandbox"])
    const dir = `/tmp/.compass-cmd/${handle.cmdId}`
    expect(mkdir.args).toContain(dir)
    expect(start.args).toEqual(expect.arrayContaining(["exec", "-d", "-e", "TOKEN", "box", "bash", "-c"]))
    expect(start.args.slice(-3)).toEqual([dir, "node", "turn.js"])
    expect(start.args.join(" ")).not.toContain("t0ken")
    expect(start.opts?.env).toEqual({ TOKEN: "t0ken" })
  })

  it("wait() polls for the exit file and logs() drains output written before it appeared", async () => {
    let exitReads = 0
    const { box } = await runningBox([
      (args) => {
        const last = args[args.length - 1]
        if (args.includes("cat") && last.endsWith("/exit")) return ++exitReads < 2 ? fail(1) : ok("7\n")
        if (args.includes("tail") && last.endsWith("/out")) return exitReads >= 2 ? ok("hello\n") : fail(1)
        if (args.includes("tail") && last.endsWith("/err")) return ok("")
        return undefined
      },
    ])
    const handle = await box.runCommand({ cmd: "echo", detached: true })
    const lines: Array<{ stream: string; data: string }> = []
    for await (const line of handle.logs()) lines.push(line)
    expect(lines).toEqual([{ stream: "stdout", data: "hello\n" }])
    expect(await handle.wait()).toEqual({ exitCode: 7 })
    expect(handle.exitCode).toBe(7)
  })

  it("looks a command up by id: unknown or malformed ids are null, known ids resolve", async () => {
    const { box, calls } = await runningBox([(args) => (args.includes("test") && args.includes("/tmp/.compass-cmd/cmd_aa") ? ok() : args.includes("test") ? fail(1) : undefined)])
    expect(await box.getCommand("../etc")).toBeNull()
    expect(calls).toHaveLength(0)
    expect(await box.getCommand("cmd_bb")).toBeNull()
    expect((await box.getCommand("cmd_aa"))?.cmdId).toBe("cmd_aa")
  })
})

describe("docker sandbox provider: files and lifetime", () => {
  it("writes each file through stdin, creating its directory", async () => {
    const { box, calls } = await runningBox()
    await box.writeFiles([{ path: "package.json", content: "{}" }, { path: "/tmp/a/b.bin", content: new Uint8Array([1, 2, 3]) }])
    expect(calls).toHaveLength(2)
    expect(calls[0].args).toEqual(expect.arrayContaining(["exec", "-i", "box", "sh", "-c", "_", "package.json"]))
    expect(calls[0].opts?.input).toBe("{}")
    expect(Array.from(calls[1].opts?.input as Buffer)).toEqual([1, 2, 3])
  })

  it("fails a write that the sandbox rejects", async () => {
    const { box } = await runningBox([(args) => (args.includes("-i") ? fail(1, "read-only file system") : undefined)])
    await expect(box.writeFiles([{ path: "x", content: "y" }])).rejects.toThrow(/write x failed.*read-only/)
  })

  it("reads a file, and returns null for a missing one", async () => {
    const { box } = await runningBox([(args) => (args.at(-1) === "/missing" ? fail(66) : args.at(-1) === "/found" ? ok("data") : args.at(-1) === "/denied" ? fail(1, "permission denied") : undefined)])
    expect((await box.readFileToBuffer({ path: "/found" }))?.toString()).toBe("data")
    expect(await box.readFileToBuffer({ path: "/missing" })).toBeNull()
    await expect(box.readFileToBuffer({ path: "/denied" })).rejects.toThrow(/read \/denied failed/)
  })

  it("extends the deadline file as root", async () => {
    const { box, calls } = await runningBox()
    await box.extendTimeout(60_000)
    expect(calls[0].args.slice(0, 4)).toEqual(["exec", "-u", "root", "-w"])
    expect(calls[0].args.at(-1)).toBe("60")
  })
})

describe("docker sandbox provider: network policy after boot", () => {
  it("cannot change a running sandbox to deny-all (it is applied at boot), and says so", async () => {
    const { box, calls } = await runningBox()
    await expect(box.updateNetworkPolicy("deny-all")).rejects.toThrow(/applies deny-all when the sandbox boots/)
    expect(calls).toHaveLength(0)
  })

  it("allow-all is a no-op and an allowlist is refused without opt-in", async () => {
    const { box, calls } = await runningBox()
    await box.updateNetworkPolicy("allow-all")
    expect(calls).toHaveLength(0)
    await expect(box.updateNetworkPolicy({ allow: ["a.example"] })).rejects.toBeInstanceOf(DockerEgressUnenforceableError)
  })
})

describe("docker sandbox provider: lookup, stop and images", () => {
  it("reports a missing sandbox as not found", async () => {
    const { cli } = fakeCli([(args) => (is("inspect")(args) || is("stop")(args) ? fail(1, "Error: No such container: gone") : undefined)])
    const provider = createDockerSandboxProvider({ cli, env: E() })
    const error = await provider.getByName("gone").catch((e) => e)
    expect(error).toBeInstanceOf(DockerSandboxNotFoundError)
    expect(provider.isNotFound(error)).toBe(true)
    expect(provider.isNotFound(new Error("other"))).toBe(false)
    await expect(provider.stopByName("gone")).rejects.toBeInstanceOf(DockerSandboxNotFoundError)
  })

  it("never starts a stopped sandbox when resume is false, and maps statuses", async () => {
    const { cli, calls } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("exited")) : undefined)])
    const box = await createDockerSandboxProvider({ cli, env: E() }).getByName("box", { resume: false })
    expect(box.status).toBe("stopped")
    expect(calls.some((call) => call.args[0] === "start")).toBe(false)
  })

  it("resumes a stopped sandbox by default", async () => {
    let started = false
    const { cli, calls } = fakeCli([
      (args) => (is("start")(args) ? ((started = true), ok()) : undefined),
      (args) => (is("inspect")(args) ? ok(inspectJson(started ? "running" : "exited")) : undefined),
      (args) => (is("exec")(args) && args.includes("cat") ? ok("4102444800\n") : undefined),
    ])
    const box = await createDockerSandboxProvider({ cli, env: E() }).getByName("box")
    expect(calls.some((call) => call.args[0] === "start" && call.args[1] === "box")).toBe(true)
    expect(box.status).toBe("running")
    expect(box.expiresAt?.getTime()).toBe(4102444800_000)
  })

  it("stops, removes (idempotently) and deletes images", async () => {
    const { box, calls } = await runningBox([
      (args) => (is("stop")(args) ? fail(1, "no such container") : undefined),
      (args) => (is("rm")(args) ? fail(1, "no such container") : undefined),
    ])
    await box.stop()
    await box.delete()
    expect(calls.map((call) => call.args[0])).toEqual(["stop", "rm"])
    for (const stderr of ["Error: No such image: x", "Error: x: image not known"]) {
      const images = fakeCli([(args) => (is("rmi")(args) ? fail(1, stderr) : undefined)])
      await createDockerSandboxProvider({ cli: images.cli, env: E() }).deleteImage("x")
    }
    const broken = fakeCli([(args) => (is("rmi")(args) ? fail(1, "image is in use") : undefined)])
    await expect(createDockerSandboxProvider({ cli: broken.cli, env: E() }).deleteImage("x")).rejects.toThrow(/delete image failed/)
  })

  it("snapshots by committing the container, then removes it", async () => {
    const { box, calls } = await runningBox([(args) => (is("image")(args) ? ok("123456\n") : undefined)])
    const snap = await box.snapshot()
    expect(snap.imageId).toMatch(/^compass-agent-golden:\d+$/)
    expect(snap.sizeBytes).toBe(123456)
    expect(calls.map((call) => call.args[0])).toEqual(["commit", "image", "rm"])
    expect(calls[0].args).toEqual(["commit", "--pause=false", "box", snap.imageId])
  })

  it("never claims a platform snapshot disappeared", () => {
    expect(createDockerSandboxProvider({ cli: fakeCli().cli, env: E() }).isSnapshotGone(new Error("x"))).toBe(false)
  })
})

describe("docker persistent-stop hooks (the sweeper's pause confirmation)", () => {
  const T1 = "2026-12-03T15:00:00.000000000Z"
  const T2 = "2026-12-03T15:30:00.000000000Z"

  it("prepare: nothing to stop for a missing or already stopped sandbox, and it reads only", async () => {
    const missing = fakeCli([(args) => (is("inspect")(args) ? fail(125, "Error: no such container") : undefined)])
    expect(await createDockerPersistentStopHooks({ cli: missing.cli, env: E() }).prepareStop("conv-1")).toBeNull()
    const stopped = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("exited", {}, "/conv-1", T1)) : undefined)])
    expect(await createDockerPersistentStopHooks({ cli: stopped.cli, env: E() }).prepareStop("conv-1")).toBeNull()
    expect(stopped.calls.every((call) => call.args[0] === "inspect")).toBe(true)
  })

  it("prepare then stop: stops the container (never removes it) and confirms it stayed stopped", async () => {
    let running = true
    const { cli, calls } = fakeCli([
      (args) => (is("stop")(args) ? ((running = false), ok()) : undefined),
      (args) => (is("inspect")(args) ? ok(inspectJson(running ? "running" : "exited", {}, "/conv-1", T1)) : undefined),
    ])
    const prepared = await createDockerPersistentStopHooks({ cli, env: E() }).prepareStop("conv-1")
    expect(prepared?.sessionId).toBe(T1)
    expect(calls.some((call) => call.args[0] === "stop")).toBe(false)
    await prepared!.stop()
    expect(calls.filter((call) => call.args[0] === "stop")).toHaveLength(1)
    expect(calls.some((call) => ["rm", "kill"].includes(call.args[0]))).toBe(false)
  })

  it("stop fails loudly when the container is still running afterwards", async () => {
    const { cli } = fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson("running", {}, "/conv-1", T1)) : undefined)])
    const prepared = await createDockerPersistentStopHooks({ cli, env: E() }).prepareStop("conv-1")
    await expect(prepared!.stop()).rejects.toThrow(/not been confirmed/)
  })

  it("quiescent for the same stopped run or a missing container, but not a running or resumed one", async () => {
    const answer = (state: string, startedAt: string) => fakeCli([(args) => (is("inspect")(args) ? ok(inspectJson(state, {}, "/conv-1", startedAt)) : undefined)]).cli
    const hooks = (state: string, startedAt: string) => createDockerPersistentStopHooks({ cli: answer(state, startedAt), env: E() })
    expect(await hooks("exited", T1).isQuiescent("conv-1", T1)).toBe(true)
    expect(await hooks("exited", T2).isQuiescent("conv-1", T1)).toBe(false)
    expect(await hooks("running", T1).isQuiescent("conv-1", T1)).toBe(false)
    const gone = fakeCli([(args) => (is("inspect")(args) ? fail(125, "no such container") : undefined)])
    expect(await createDockerPersistentStopHooks({ cli: gone.cli, env: E() }).isQuiescent("conv-1", T1)).toBe(true)
  })
})
