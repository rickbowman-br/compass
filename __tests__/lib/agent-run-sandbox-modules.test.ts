import { describe, expect, it } from "vitest"
import { readEntryModules, readEntryScript } from "@/lib/agent-run-sandbox"

// Everything written next to entry.ts must be closed under relative imports: a missing module makes every run of that
// harness die at startup with ERR_MODULE_NOT_FOUND (ACP DEVELOPER runs did when github-access.ts gained a tool-progress.ts import).
describe("sandbox entry modules", () => {
  for (const harness of ["antigravity", "opencode-acp", "opencode", "claude"] as const) {
    it(`${harness}: every relative import of the entry and its modules is written to the sandbox`, () => {
      const written = new Set(readEntryModules(harness).map((m) => m.path))
      const sources = [readEntryScript(harness), ...readEntryModules(harness).map((m) => m.content)]
      const imported = new Set<string>()
      for (const src of sources) for (const match of src.matchAll(/(?:from|import)\s*\(?\s*["']\.\/([\w.-]+\.ts)["']/g)) imported.add(match[1]!)
      const missing = [...imported].filter((file) => !written.has(file))
      expect(missing).toEqual([])
    })
  }
})
