import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import type {
  BootSandboxOptions,
  CommandHandle,
  CommandResult,
  LogLine,
  NetworkPolicy,
  RunCommandParams,
  SandboxHandle,
  SandboxProvider,
} from "@/lib/sandbox-provider"

/**
 * Container-CLI (Docker or Podman) implementation of the sandbox seam (lib/sandbox-provider.ts), for a self-hosted Compass on a host that
 * has a container runtime and no Vercel Sandbox. Selected with AGENT_SANDBOX_PROVIDER=docker (lib/sandbox-provider-select.ts).
 *
 * Trust model: the container shares the host kernel and is NOT a microVM. This provider is for a single-operator deployment on a private
 * network. The app needs access to the runtime (a mounted socket, DOCKER_HOST, or a rootless runtime); handing it the Docker socket is
 * equivalent to root on the host, so do not enable this on a deployment that serves other users.
 *
 * Egress: Docker cannot enforce a hostname allowlist, and every agent run asks for one. The contract is to refuse rather than run
 * unenforced, so an allowlist policy is rejected unless AGENT_SANDBOX_DOCKER_EGRESS=unrestricted is set (an explicit operator decision,
 * logged once). `deny-all` is enforced (`--network none`, or detaching the networks of a running container).
 *
 * Configuration (all optional):
 *   AGENT_SANDBOX_DOCKER_BIN       CLI to run, default `docker` (`podman` works)
 *   AGENT_SANDBOX_DOCKER_USER      user commands run as, default `vercel-sandbox`; `sudo: true` runs as root
 *   AGENT_SANDBOX_DOCKER_WORKDIR   default `/vercel/sandbox`, the directory the rest of Compass already assumes
 *   AGENT_SANDBOX_DOCKER_NETWORK   network to attach non-isolated sandboxes to (default: the runtime's default)
 *   AGENT_SANDBOX_DOCKER_MEMORY    `--memory` value, e.g. `4g`
 *   AGENT_SANDBOX_DOCKER_CPUS      `--cpus` value, e.g. `2`
 *   AGENT_SANDBOX_DOCKER_SHM_SIZE  `--shm-size` value, default `512m` (set to `default` or `off` to omit)
 *   AGENT_SANDBOX_DOCKER_EGRESS    `unrestricted` to accept allowlist policies without enforcing them
 *
 * Detached commands survive the request that started them: the command runs under a small wrapper that records stdout, stderr and the exit
 * code as files in the container, so `getCommand(cmdId)` from a later request can still stream logs and read the exit code.
 *
 * Secrets: environment values are never put on the CLI's argument list (visible in `ps`); each variable is passed by name and its value
 * travels in the CLI process's own environment.
 */

export type CliResult = { code: number; stdout: Buffer; stderr: Buffer }
export type CliOptions = {
  /** Written to the CLI's stdin. */
  input?: Buffer | string
  /** Extra variables for the CLI process (values referenced by `-e NAME` flags). */
  env?: Record<string, string>
  signal?: AbortSignal
}
/** Runs the container CLI with `args`. Injectable so tests never start a process. */
export type ContainerCli = (args: string[], opts?: CliOptions) => Promise<CliResult>

export class DockerSandboxNotFoundError extends Error {
  constructor(name: string) {
    super(`No sandbox container named ${name}`)
    this.name = "DockerSandboxNotFoundError"
  }
}

export const SANDBOX_IMAGE_MISSING_CODE = "SANDBOX_IMAGE_MISSING"

export class DockerSandboxImageMissingError extends Error {
  readonly code = SANDBOX_IMAGE_MISSING_CODE
  readonly status = 503

  constructor(readonly imageTag: string) {
    super(
      `Sandbox image "${imageTag}" was not found on the container host; run bin/rebuild-golden.sh rebuild on the homelab host.`,
    )
    this.name = "DockerSandboxImageMissingError"
  }
}

export class DockerEgressUnenforceableError extends Error {
  constructor() {
    super(
      "The docker sandbox provider cannot enforce a hostname allowlist. Set AGENT_SANDBOX_DOCKER_EGRESS=unrestricted to run without egress filtering " +
        "on a single-operator host you trust, or use a provider that can enforce it.",
    )
    this.name = "DockerEgressUnenforceableError"
  }
}

const DEFAULT_BIN = "docker"
const DEFAULT_USER = "vercel-sandbox"
const DEFAULT_WORKDIR = "/vercel/sandbox"
export const DEFAULT_DOCKER_SHM_SIZE = "512m"
const DEADLINE_FILE = "/tmp/.compass-deadline"
const CMD_ROOT = "/tmp/.compass-cmd"
const LABEL_NAME = "compass.sandbox-name"
const LABEL_TAG_PREFIX = "compass.tag."
const LABEL_MANAGED = "compass.sandbox"
const LOG_POLL_MS = 400
const EXIT_NOT_FOUND = 66

type Settings = { bin: string; user: string; workdir: string; network: string | undefined; memory: string | undefined; cpus: string | undefined; shmSize: string | undefined; egressUnrestricted: boolean }

function parseShmSize(raw: string | undefined): string | undefined {
  if (!raw) return DEFAULT_DOCKER_SHM_SIZE
  const lower = raw.toLowerCase()
  if (lower === "default" || lower === "off" || lower === "0") return undefined
  // Docker accepts a positive integer with an optional b/k/m/g suffix; anything else would fail `docker run`, so use the default.
  return /^[1-9]\d*[bkmg]?$/i.test(raw) ? raw : DEFAULT_DOCKER_SHM_SIZE
}

function settings(env: NodeJS.ProcessEnv): Settings {
  const read = (key: string) => env[key]?.trim() || undefined
  return {
    bin: read("AGENT_SANDBOX_DOCKER_BIN") ?? DEFAULT_BIN,
    user: read("AGENT_SANDBOX_DOCKER_USER") ?? DEFAULT_USER,
    workdir: read("AGENT_SANDBOX_DOCKER_WORKDIR") ?? DEFAULT_WORKDIR,
    network: read("AGENT_SANDBOX_DOCKER_NETWORK"),
    memory: read("AGENT_SANDBOX_DOCKER_MEMORY"),
    cpus: read("AGENT_SANDBOX_DOCKER_CPUS"),
    shmSize: parseShmSize(read("AGENT_SANDBOX_DOCKER_SHM_SIZE")),
    egressUnrestricted: read("AGENT_SANDBOX_DOCKER_EGRESS")?.toLowerCase() === "unrestricted",
  }
}

/** The real CLI: argv only, no shell. */
export function spawnContainerCli(bin: string): ContainerCli {
  return (args, opts) =>
    new Promise<CliResult>((resolve, reject) => {
      const child = spawn(bin, args, { env: { ...process.env, ...opts?.env }, stdio: ["pipe", "pipe", "pipe"], signal: opts?.signal })
      const out: Buffer[] = []
      const err: Buffer[] = []
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk))
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk))
      child.on("error", reject)
      child.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }))
      child.stdin.on("error", () => {})
      child.stdin.end(opts?.input)
    })
}

/** Container names allow [a-zA-Z0-9_.-] and must start alphanumeric; Compass sandbox names are mapped onto that, deterministically. */
export function containerNameFor(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "")
  return (cleaned || "sandbox").slice(0, 120)
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true })
  })

function failure(action: string, result: CliResult): Error {
  const detail = result.stderr.toString("utf8").trim().split("\n").slice(-3).join(" | ")
  return new Error(`${action} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`)
}

function isMissingContainer(result: CliResult): boolean {
  return /no such (container|object)|no container with name or id/i.test(result.stderr.toString("utf8"))
}

function isMissingImage(result: CliResult): boolean {
  if (result.code !== 125) return false
  return /image not known|no such image|image not found|short-name .* did not resolve/i.test(result.stderr.toString("utf8"))
}

/** The PID 1 loop: the container lives until its deadline. It is a file so `extendTimeout` can move it and a resumed container re-arms itself. */
function pidOneScript(): string {
  return [
    `g="$COMPASS_SANDBOX_GRACE_S"; n=$(date +%s); d=$(cat ${DEADLINE_FILE} 2>/dev/null || echo 0)`,
    `if [ "$d" -lt $((n+g)) ]; then echo $((n+g)) > ${DEADLINE_FILE}; fi`,
    `while [ "$(date +%s)" -lt "$(cat ${DEADLINE_FILE})" ]; do sleep 2; done`,
  ].join("; ")
}

/** Wraps a detached command so its output and exit code outlive the request. Positional args only: nothing is interpolated into the script. */
const DETACHED_WRAPPER =
  'd="$1"; shift; "$@" >"$d/out" 2>"$d/err"; c=$?; echo "$c" >"$d/exit.tmp"; mv "$d/exit.tmp" "$d/exit"'

function statusFromState(state: string | undefined): string {
  switch (state) {
    case "running":
      return "running"
    case "exited":
    case "stopped":
    case "paused":
    case "dead":
      return "stopped"
    case "created":
    case "restarting":
      return "pending"
    case "removing":
      return "stopping"
    default:
      return state ?? "unknown"
  }
}

type Inspected = { name: string; status: string; labels: Record<string, string>; expiresAt: Date | undefined; startedAt?: string }

class DockerCommandHandle implements CommandHandle {
  private code: number | null = null

  constructor(
    private readonly box: DockerSandboxHandle,
    readonly cmdId: string,
  ) {}

  get exitCode(): number | null {
    return this.code
  }

  private dir(): string {
    return `${CMD_ROOT}/${this.cmdId}`
  }

  private async readExit(): Promise<number | null> {
    const result = await this.box.exec(["cat", `${this.dir()}/exit`])
    if (result.code !== 0) return null
    const parsed = Number.parseInt(result.stdout.toString("utf8").trim(), 10)
    if (Number.isNaN(parsed)) return null
    this.code = parsed
    return parsed
  }

  async *logs(opts?: { signal?: AbortSignal }): AsyncIterable<LogLine> {
    const offsets = { stdout: 0, stderr: 0 }
    const files = { stdout: "out", stderr: "err" } as const
    for (;;) {
      // Read the exit marker BEFORE draining: anything written before it appeared is then guaranteed to be seen.
      const finished = (await this.readExit()) !== null
      for (const stream of ["stdout", "stderr"] as const) {
        const chunk = await this.box.exec(["tail", "-c", `+${offsets[stream] + 1}`, `${this.dir()}/${files[stream]}`])
        if (chunk.code === 0 && chunk.stdout.length > 0) {
          offsets[stream] += chunk.stdout.length
          yield { stream, data: chunk.stdout.toString("utf8") }
        }
      }
      if (finished || opts?.signal?.aborted) return
      await sleep(LOG_POLL_MS, opts?.signal)
    }
  }

  async wait(opts?: { signal?: AbortSignal }): Promise<CommandResult> {
    for (;;) {
      const code = await this.readExit()
      if (code !== null) return { exitCode: code }
      if (opts?.signal?.aborted) throw new Error("Aborted while waiting for the command")
      await sleep(LOG_POLL_MS, opts?.signal)
    }
  }
}

/** No `exposePort`: the sandbox runs no server answering /tunnel (this provider has no run channel yet). See SandboxHandle.exposePort. */
class DockerSandboxHandle implements SandboxHandle {
  constructor(
    private readonly cli: ContainerCli,
    private readonly cfg: Settings,
    private readonly container: string,
    private info: Inspected,
  ) {}

  get name(): string {
    return this.info.labels[LABEL_NAME] ?? this.info.name
  }
  get status(): string {
    return this.info.status
  }
  get tags(): Record<string, string> | undefined {
    const tags: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.info.labels)) if (key.startsWith(LABEL_TAG_PREFIX)) tags[key.slice(LABEL_TAG_PREFIX.length)] = value
    return Object.keys(tags).length ? tags : undefined
  }
  get expiresAt(): Date | undefined {
    return this.info.expiresAt
  }

  /** `docker exec` with the default user and working directory. Used internally and by the command handle. */
  async exec(argv: string[], opts?: CliOptions & { user?: string; workdir?: string; env?: Record<string, string> }): Promise<CliResult> {
    const envNames = Object.keys(opts?.env ?? {})
    return this.cli(
      [
        "exec",
        ...(opts?.input !== undefined ? ["-i"] : []),
        "-u",
        opts?.user ?? this.cfg.user,
        "-w",
        opts?.workdir ?? this.cfg.workdir,
        ...envNames.flatMap((key) => ["-e", key]),
        this.container,
        ...argv,
      ],
      { input: opts?.input, env: opts?.env, signal: opts?.signal },
    )
  }

  private commandArgv(params: RunCommandParams): string[] {
    const argv = [params.cmd, ...(params.args ?? [])]
    if (!params.timeoutMs) return argv
    // `timeout` (coreutils) enforces the limit inside the sandbox, so it holds whether or not anyone awaits the command.
    return ["timeout", "-k", "5", String(Math.max(1, Math.ceil(params.timeoutMs / 1000))), ...argv]
  }

  runCommand(params: RunCommandParams & { detached: true }): Promise<CommandHandle>
  runCommand(params: RunCommandParams): Promise<CommandResult>
  async runCommand(params: RunCommandParams): Promise<CommandHandle | CommandResult> {
    const base = { user: params.sudo ? "root" : this.cfg.user, workdir: params.cwd ?? this.cfg.workdir, env: params.env, signal: params.signal }
    if (!params.detached) {
      const result = await this.exec(this.commandArgv(params), base)
      return { exitCode: result.code }
    }
    const cmdId = `cmd_${randomBytes(9).toString("hex")}`
    const dir = `${CMD_ROOT}/${cmdId}`
    // Created as root with a sticky world-writable parent, so a command run as either user can write its own files.
    const made = await this.exec(["sh", "-c", 'mkdir -p "$1" && chmod 1777 "$1" && mkdir -m 777 "$2"', "_", CMD_ROOT, dir], { user: "root" })
    if (made.code !== 0) throw failure("create command directory", made)
    const envNames = Object.keys(params.env ?? {})
    const started = await this.cli(
      [
        "exec",
        "-d",
        "-u",
        base.user,
        "-w",
        base.workdir,
        ...envNames.flatMap((key) => ["-e", key]),
        this.container,
        "bash",
        "-c",
        DETACHED_WRAPPER,
        "_",
        dir,
        ...this.commandArgv(params),
      ],
      { env: params.env, signal: params.signal },
    )
    if (started.code !== 0) throw failure("start command", started)
    return new DockerCommandHandle(this, cmdId)
  }

  async getCommand(cmdId: string): Promise<CommandHandle | null> {
    if (!/^cmd_[0-9a-f]+$/.test(cmdId)) return null
    const exists = await this.exec(["test", "-d", `${CMD_ROOT}/${cmdId}`])
    return exists.code === 0 ? new DockerCommandHandle(this, cmdId) : null
  }

  async writeFiles(files: Array<{ path: string; content: string | Uint8Array }>, opts?: { signal?: AbortSignal }): Promise<void> {
    for (const file of files) {
      const result = await this.exec(["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "_", file.path], {
        input: typeof file.content === "string" ? file.content : Buffer.from(file.content),
        signal: opts?.signal,
      })
      if (result.code !== 0) throw failure(`write ${file.path}`, result)
    }
  }

  async readFileToBuffer(file: { path: string }): Promise<Buffer | null> {
    const result = await this.exec(["sh", "-c", `if [ -f "$1" ]; then cat -- "$1"; else exit ${EXIT_NOT_FOUND}; fi`, "_", file.path])
    if (result.code === EXIT_NOT_FOUND) return null
    if (result.code !== 0) throw failure(`read ${file.path}`, result)
    return result.stdout
  }

  async extendTimeout(durationMs: number): Promise<void> {
    const result = await this.exec(["sh", "-c", `echo $(( $(cat ${DEADLINE_FILE}) + $1 )) > ${DEADLINE_FILE}`, "_", String(Math.ceil(durationMs / 1000))], { user: "root" })
    if (result.code !== 0) throw failure("extend timeout", result)
    if (this.info.expiresAt) this.info = { ...this.info, expiresAt: new Date(this.info.expiresAt.getTime() + durationMs) }
  }

  async updateNetworkPolicy(policy: NetworkPolicy): Promise<void> {
    if (policy === "allow-all") return
    // Egress is fixed when the sandbox boots (`--network none` for deny-all). Detaching networks from a running container is not a
    // dependable cut-off across runtimes (rootless Podman forwards through the host's namespace), so claiming it would be a false guarantee.
    if (policy === "deny-all") throw new Error("The docker sandbox provider applies deny-all when the sandbox boots; it cannot change a running sandbox's network.")
    assertEgressAllowed(this.cfg)
  }

  async snapshot(): Promise<{ imageId: string; sizeBytes: number }> {
    const imageId = `compass-agent-golden:${Date.now()}`
    const commit = await this.cli(["commit", "--pause=false", this.container, imageId])
    if (commit.code !== 0) throw failure("commit sandbox image", commit)
    const size = await this.cli(["image", "inspect", "--format", "{{.Size}}", imageId])
    const sizeBytes = size.code === 0 ? Number.parseInt(size.stdout.toString("utf8").trim(), 10) || 0 : 0
    // Ends the session, as the contract says: stop and remove, the image carries the state.
    await this.cli(["rm", "-f", "-v", this.container])
    return { imageId, sizeBytes }
  }

  async stop(_opts?: { signal?: AbortSignal }): Promise<void> {
    const result = await this.cli(["stop", "-t", "5", this.container])
    if (result.code !== 0 && !isMissingContainer(result)) throw failure("stop sandbox", result)
  }

  async delete(): Promise<void> {
    const result = await this.cli(["rm", "-f", "-v", this.container])
    if (result.code !== 0 && !isMissingContainer(result)) throw failure("remove sandbox", result)
  }
}

let warnedUnrestricted = false
function assertEgressAllowed(cfg: Settings): void {
  if (!cfg.egressUnrestricted) throw new DockerEgressUnenforceableError()
  if (!warnedUnrestricted) {
    warnedUnrestricted = true
    console.warn("[sandbox-provider-docker] AGENT_SANDBOX_DOCKER_EGRESS=unrestricted: agent egress allowlists are NOT enforced by this provider")
  }
}

async function inspect(cli: ContainerCli, container: string, name: string): Promise<Inspected> {
  const result = await cli(["inspect", "--type", "container", "--format", "{{json .}}", container])
  if (result.code !== 0) {
    if (isMissingContainer(result)) throw new DockerSandboxNotFoundError(name)
    throw failure("inspect sandbox", result)
  }
  const parsed = JSON.parse(result.stdout.toString("utf8")) as {
    Name?: string
    State?: { Status?: string; StartedAt?: string }
    Config?: { Labels?: Record<string, string> | null }
  }
  const labels = parsed.Config?.Labels ?? {}
  return { name: (parsed.Name ?? container).replace(/^\//, ""), status: statusFromState(parsed.State?.Status), labels, expiresAt: undefined, startedAt: parsed.State?.StartedAt }
}

async function readDeadline(cli: ContainerCli, container: string): Promise<Date | undefined> {
  const result = await cli(["exec", "-u", "root", container, "cat", DEADLINE_FILE])
  if (result.code !== 0) return undefined
  const seconds = Number.parseInt(result.stdout.toString("utf8").trim(), 10)
  return Number.isNaN(seconds) ? undefined : new Date(seconds * 1000)
}

export function createDockerSandboxProvider(opts?: { cli?: ContainerCli; env?: NodeJS.ProcessEnv }): SandboxProvider {
  const env = opts?.env ?? process.env
  const cfg = settings(env)
  const cli = opts?.cli ?? spawnContainerCli(cfg.bin)

  async function handleFor(name: string, resume: boolean): Promise<SandboxHandle> {
    const container = containerNameFor(name)
    let info = await inspect(cli, container, name)
    if (info.status !== "running" && resume) {
      const started = await cli(["start", container])
      if (started.code !== 0) throw failure("resume sandbox", started)
      info = await inspect(cli, container, name)
    }
    if (info.status === "running") info = { ...info, expiresAt: await readDeadline(cli, container) }
    return new DockerSandboxHandle(cli, cfg, container, info)
  }

  return {
    id: "docker",

    async boot(options: BootSandboxOptions): Promise<SandboxHandle> {
      const policy = options.networkPolicy
      if (policy && typeof policy === "object") assertEgressAllowed(cfg)
      const name = options.name ?? `compass-sbx-${randomBytes(6).toString("hex")}`
      const container = containerNameFor(name)
      const graceSeconds = Math.max(1, Math.ceil(options.timeoutMs / 1000))
      const labels: Record<string, string> = { [LABEL_MANAGED]: "1", [LABEL_NAME]: name }
      for (const [key, value] of Object.entries(options.tags ?? {})) labels[`${LABEL_TAG_PREFIX}${key}`] = value
      const args = [
        "run",
        "-d",
        "--init",
        "--name",
        container,
        ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
        // A non-persistent sandbox removes itself when its deadline passes; a persistent one is only stopped, so its disk survives for resume.
        ...(options.persistent ? [] : ["--rm"]),
        "--pids-limit",
        "4096",
        ...(cfg.shmSize ? ["--shm-size", cfg.shmSize] : []),
        ...(cfg.memory ? ["--memory", cfg.memory] : []),
        ...(cfg.cpus ? ["--cpus", cfg.cpus] : []),
        ...(policy === "deny-all" ? ["--network", "none"] : cfg.network ? ["--network", cfg.network] : []),
        "-w",
        cfg.workdir,
        "-e",
        `COMPASS_SANDBOX_GRACE_S=${graceSeconds}`,
        options.snapshotId,
        "sh",
        "-c",
        pidOneScript(),
      ]
      const started = await cli(args, { signal: options.signal })
      if (started.code !== 0) {
        if (isMissingImage(started)) throw new DockerSandboxImageMissingError(options.snapshotId)
        throw failure(`boot sandbox from image ${options.snapshotId}`, started)
      }
      // `run -d` returns before PID 1 has written the deadline; the handle reads it lazily where it needs it.
      const info = await inspect(cli, container, name)
      return new DockerSandboxHandle(cli, cfg, container, { ...info, expiresAt: new Date(Date.now() + options.timeoutMs) })
    },

    getByName: (name, opts) => handleFor(name, opts?.resume !== false),

    async stopByName(name) {
      const result = await cli(["stop", "-t", "5", containerNameFor(name)])
      if (result.code === 0) return
      if (isMissingContainer(result)) throw new DockerSandboxNotFoundError(name)
      throw failure("stop sandbox", result)
    },

    async deleteImage(imageId) {
      const result = await cli(["rmi", imageId])
      if (result.code !== 0 && !/no such image|image not known/i.test(result.stderr.toString("utf8"))) throw failure("delete image", result)
    },

    isNotFound: (error) => error instanceof DockerSandboxNotFoundError,
    // A stopped container keeps its layers, so a saved disk cannot go missing underneath it the way a platform snapshot can.
    isSnapshotGone: () => false,
  }
}

/**
 * The sweeper's two persistent-stop hooks (lib/agent-sandbox-fence.ts) for this provider. A conversation sandbox is a container that is stopped,
 * never removed, so its disk survives to the next turn; the "session" is one run of the container, identified by when it last started. A resume
 * starts it again and changes that value, so a recorded stop can never be mistaken for a later run of the same container.
 */
export function createDockerPersistentStopHooks(opts?: { cli?: ContainerCli; env?: NodeJS.ProcessEnv }) {
  const env = opts?.env ?? process.env
  const cli = opts?.cli ?? spawnContainerCli(settings(env).bin)

  async function look(name: string): Promise<Inspected | null> {
    try {
      return await inspect(cli, containerNameFor(name), name)
    } catch (error) {
      if (error instanceof DockerSandboxNotFoundError) return null
      throw error
    }
  }

  return {
    /** Reads only. null: nothing to stop (never existed, or already stopped). */
    async prepareStop(name: string): Promise<{ sessionId: string; stop: () => Promise<void> } | null> {
      const info = await look(name)
      if (!info || info.status === "stopped") return null
      if (info.status !== "running" || !info.startedAt) throw new Error("Sandbox has not settled")
      const sessionId = info.startedAt
      return {
        sessionId,
        stop: async () => {
          const result = await cli(["stop", "-t", "5", containerNameFor(name)])
          if (result.code !== 0 && !isMissingContainer(result)) throw failure("stop sandbox", result)
          const after = await look(name)
          if (after && (after.status !== "stopped" || after.startedAt !== sessionId)) throw new Error("Sandbox pause has not been confirmed")
        },
      }
    },

    /** True when the container is gone, or still exists stopped from the same run (never started since). */
    async isQuiescent(name: string, sessionId: string): Promise<boolean> {
      const info = await look(name)
      if (!info) return true
      return info.status === "stopped" && info.startedAt === sessionId
    },
  }
}

/** Default retention for a stopped conversation container: the same 7 days a Vercel persistent sandbox's snapshot is kept (lib/agent-sandbox-reuse.ts). */
export const DOCKER_CONTAINER_RETENTION_MS = 7 * 24 * 60 * 60_000
/** Name prefix of every reusable conversation sandbox (lib/agent-runs.ts CONVERSATION_SANDBOX_PREFIX, repeated here so this file stays free of app imports). */
const CONVERSATION_CONTAINER_PREFIX = "compass-agent-conv-"

export type ReapedContainer = { container: string; sandboxName: string; stoppedAt: string }
export type ReapStoppedContainersResult = {
  /** Containers this provider created that were considered. */
  examined: number
  removed: ReapedContainer[]
  failed: { container: string; error: string }[]
}

/** Retention in ms from AGENT_SANDBOX_DOCKER_RETENTION_DAYS (optional; a positive number of days). Anything else falls back to the default. */
export function dockerContainerRetentionMs(env: NodeJS.ProcessEnv = process.env): number {
  const days = Number(env.AGENT_SANDBOX_DOCKER_RETENTION_DAYS?.trim())
  return Number.isFinite(days) && days > 0 ? Math.round(days * 24 * 60 * 60_000) : DOCKER_CONTAINER_RETENTION_MS
}

/**
 * Removes conversation sandbox containers that have been stopped longer than the retention age, so they stop piling up on a self-hosted host.
 *
 * Safety, in layers (a container must pass every one):
 *   1. the runtime is asked only for containers carrying this provider's `compass.sandbox=1` label;
 *   2. each is inspected, and must carry a `compass.sandbox-name` label starting with `compass-agent-conv-` and its actual container name must be exactly
 *      what this provider derives from that label (so a lookalike, or a container someone relabelled, is left alone);
 *   3. it must be stopped (`exited`/`stopped`, never `running`, `paused`, `created` or `restarting`) with a parseable FinishedAt older than the retention;
 *   4. removal is `rm -v` WITHOUT `-f`, so the runtime itself refuses if the container started again in the meantime.
 * Per-run containers (`compass-agent-run-*`) are not touched: they are non-persistent and remove themselves. Idempotent: a container that is already gone is skipped.
 */
export async function reapStoppedConversationContainers(opts?: {
  cli?: ContainerCli
  env?: NodeJS.ProcessEnv
  now?: Date
  retentionMs?: number
  limit?: number
  log?: (message: string, detail: unknown) => void
}): Promise<ReapStoppedContainersResult> {
  const env = opts?.env ?? process.env
  const cli = opts?.cli ?? spawnContainerCli(settings(env).bin)
  const now = opts?.now ?? new Date()
  const retentionMs = opts?.retentionMs ?? dockerContainerRetentionMs(env)
  const limit = opts?.limit ?? 50
  const log = opts?.log ?? ((message, detail) => console.info(message, detail))
  const result: ReapStoppedContainersResult = { examined: 0, removed: [], failed: [] }

  const listed = await cli(["ps", "-a", "-q", "--no-trunc", "--filter", `label=${LABEL_MANAGED}=1`])
  if (listed.code !== 0) throw failure("list sandbox containers", listed)
  const ids = listed.stdout.toString("utf8").split("\n").map((line) => line.trim()).filter(Boolean)

  for (const id of ids) {
    if (result.removed.length >= limit) break
    let parsed: { Name?: string; State?: { Status?: string; FinishedAt?: string }; Config?: { Labels?: Record<string, string> | null } }
    try {
      const inspected = await cli(["inspect", "--type", "container", "--format", "{{json .}}", id])
      if (inspected.code !== 0) {
        if (isMissingContainer(inspected)) continue // removed since the listing
        throw failure("inspect sandbox container", inspected)
      }
      parsed = JSON.parse(inspected.stdout.toString("utf8"))
    } catch (error) {
      result.failed.push({ container: id.slice(0, 12), error: error instanceof Error ? error.message : String(error) })
      continue
    }
    const labels = parsed.Config?.Labels ?? {}
    const sandboxName = labels[LABEL_NAME]
    const actualName = (parsed.Name ?? "").replace(/^\//, "")
    if (labels[LABEL_MANAGED] !== "1" || !sandboxName?.startsWith(CONVERSATION_CONTAINER_PREFIX)) continue
    if (!actualName || actualName !== containerNameFor(sandboxName)) continue
    result.examined++
    if (statusFromState(parsed.State?.Status) !== "stopped" || parsed.State?.Status === "paused") continue
    const finishedMs = Date.parse(parsed.State?.FinishedAt ?? "")
    // Docker reports a never-finished container as 0001-01-01; an unparseable or pre-epoch time is "unknown", and unknown is kept.
    if (!Number.isFinite(finishedMs) || finishedMs <= 0 || now.getTime() - finishedMs < retentionMs) continue
    const removal = await cli(["rm", "-v", actualName])
    if (removal.code === 0) {
      result.removed.push({ container: actualName, sandboxName, stoppedAt: new Date(finishedMs).toISOString() })
    } else if (!isMissingContainer(removal)) {
      result.failed.push({ container: actualName, error: failure("remove stopped sandbox container", removal).message })
    }
  }
  if (result.removed.length > 0 || result.failed.length > 0) log("[sandbox-provider-docker] reaped stopped conversation containers", { retentionDays: retentionMs / 86_400_000, ...result })
  return result
}
