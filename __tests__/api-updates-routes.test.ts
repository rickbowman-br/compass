import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFeatureTables, setModules } from "./helpers/modules";
import { resetWorkspaceUpdatesAvailabilityCache } from "@/lib/workspace-updates-capture";
import { signUpdatesToken } from "@/lib/workspace-updates-token";

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/workspace", () => ({ getWorkspace: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: () => holder.db }));
vi.mock("@/lib/workspace-updates-sources", () => ({
  resolveUpdateSources: vi.fn(async (_tx, _ws, events: Array<{ id: string; revision: number; entityId: string; groupId: string; entityType: string; groupType: string; kind: string; createdAt: Date }>, base: string) =>
    events.map((e) => ({
      id: e.id,
      revision: e.revision,
      entityType: e.entityType,
      entityId: e.entityId,
      groupType: e.groupType,
      groupId: e.groupId,
      kind: e.kind,
      title: `Task ${e.revision}`,
      groupTitle: `Group ${e.revision}`,
      href: `${base}/tasks/${e.entityId}`,
      groupHref: `${base}/tasks/${e.groupId}`,
      actor: "Alice",
      createdAt: e.createdAt.toISOString(),
    })),
  ),
}));

import { auth } from "@/auth";
import { getWorkspace } from "@/lib/workspace";
import { GET as getUpdates } from "@/app/api/updates/route";
import { POST as postCatchUp } from "@/app/api/updates/catch-up/route";
import { POST as postUndo } from "@/app/api/updates/undo/route";

const WS = "00000000-0000-4000-8000-000000000001";
const OTHER_WS = "00000000-0000-4000-8000-000000000002";
const ME = "00000000-0000-4000-8000-0000000000a1";
const OTHER_USER = "00000000-0000-4000-8000-0000000000a2";
const Q = "orgSlug=acme&workspaceSlug=ws";

interface ReadStateRow {
  id: string;
  workspaceId: string;
  userId: string;
  caughtUpRevision: number;
  previousRevision: number | null;
  version: string;
  baselineAt: Date;
}

interface EventRow {
  id: string;
  workspaceId: string;
  revision: number;
  entityType: string;
  entityId: string;
  groupType: string;
  groupId: string;
  kind: string;
  createdAt: Date;
}

function createFakeUpdatesDb() {
  const readStates = new Map<string, ReadStateRow>();
  const counters = new Map<string, { workspaceId: string; revision: number }>();
  const events: EventRow[] = [];

  const key = (workspaceId: string, userId: string) => `${workspaceId}:${userId}`;

  const tx = {
    workspaceUpdatesReadState: {
      findUnique: async ({
        where: { workspaceId_userId },
      }: {
        where: { workspaceId_userId: { workspaceId: string; userId: string } };
      }) => {
        const row = readStates.get(key(workspaceId_userId.workspaceId, workspaceId_userId.userId));
        return row ? { ...row } : null;
      },
      create: async ({
        data,
      }: {
        data: {
          workspaceId: string;
          userId: string;
          version: string;
          baselineAt: Date;
        };
      }) => {
        const row: ReadStateRow = {
          id: `rs-${readStates.size + 1}`,
          workspaceId: data.workspaceId,
          userId: data.userId,
          caughtUpRevision: 0,
          previousRevision: null,
          version: data.version,
          baselineAt: data.baselineAt,
        };
        readStates.set(key(data.workspaceId, data.userId), row);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; version: string };
        data: {
          previousRevision: number | null;
          caughtUpRevision: number;
          version: string;
        };
      }) => {
        let count = 0;
        for (const row of readStates.values()) {
          if (row.id === where.id && row.version === where.version) {
            row.previousRevision = data.previousRevision;
            row.caughtUpRevision = data.caughtUpRevision;
            row.version = data.version;
            count++;
          }
        }
        return { count };
      },
    },
    workspaceUpdatesState: {
      findUnique: async ({ where: { workspaceId } }: { where: { workspaceId: string } }) =>
        counters.get(workspaceId) ?? null,
    },
    workspaceUpdateEvent: {
      findMany: async ({
        where,
        take,
      }: {
        where: {
          workspaceId: string;
          revision: { lte?: number; lt?: number; gt?: number };
          createdAt: { gte: Date };
        };
        take: number;
      }) =>
        events
          .filter((e) => {
            if (e.workspaceId !== where.workspaceId) return false;
            if (where.revision.lte !== undefined && e.revision > where.revision.lte) return false;
            if (where.revision.lt !== undefined && e.revision >= where.revision.lt) return false;
            if (where.revision.gt !== undefined && e.revision <= where.revision.gt) return false;
            if (e.createdAt < where.createdAt.gte) return false;
            return true;
          })
          .sort((a, b) => b.revision - a.revision)
          .slice(0, take),
    },
  };

  return {
    readStates,
    counters,
    events,
    seedEvent(revision: number, workspaceId = WS) {
      const entityId = `00000000-0000-4000-8000-${String(revision).padStart(12, "0")}`;
      events.push({
        id: `ev-${revision}`,
        workspaceId,
        revision,
        entityType: "TASK",
        entityId,
        groupType: "TASK",
        groupId: entityId,
        kind: "CREATED",
        createdAt: new Date(),
      });
      const current = counters.get(workspaceId)?.revision ?? 0;
      counters.set(workspaceId, { workspaceId, revision: Math.max(current, revision) });
    },
    db: {
      ...tx,
      $transaction: async <T>(cb: (client: typeof tx) => Promise<T>) => cb(tx),
    },
  };
}

let fake: ReturnType<typeof createFakeUpdatesDb>;
const signedIn = (id: string | null) =>
  vi.mocked(auth).mockResolvedValue((id ? { user: { id } } : null) as never);
const member = (is: boolean) =>
  vi.mocked(getWorkspace).mockResolvedValue((is ? { id: WS } : null) as never);
const get = (path: string) => getUpdates(new Request(`http://localhost${path}`));
const post = (path: string, handler: typeof postCatchUp, body: unknown) =>
  handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "test-updates-secret-at-least-32-bytes-long");
  setModules({ workspace_updates: true });
  setFeatureTables({ updates: true });
  resetWorkspaceUpdatesAvailabilityCache();
  fake = createFakeUpdatesDb();
  holder.db = fake.db;
  signedIn(ME);
  member(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("GET /api/updates", () => {
  it("returns unread updates, a signed markToken, and no-store cache headers", async () => {
    fake.seedEvent(1);
    fake.seedEvent(2);

    const res = await get(`/api/updates?${Q}&mode=unread`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body.available).toBe(true);
    expect(body.items).toHaveLength(2);
    expect(body.items[0].href).toBe("/acme/ws/tasks/00000000-0000-4000-8000-000000000002");
    expect(body.readRevision).toBe(0);
    expect(body.snapshotRevision).toBe(2);
    expect(typeof body.markToken).toBe("string");
  });

  it("returns available:false when workspace_updates module is off", async () => {
    setModules({ workspace_updates: false });
    const res = await get(`/api/updates?${Q}&mode=unread`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      available: false,
      items: [],
      cursor: null,
      markToken: null,
      readRevision: 0,
      snapshotRevision: 0,
    });
  });

  it("enforces auth (401), membership (404), and query validation (400)", async () => {
    signedIn(null);
    expect((await get(`/api/updates?${Q}&mode=unread`)).status).toBe(401);

    signedIn(ME);
    member(false);
    expect((await get(`/api/updates?${Q}&mode=unread`)).status).toBe(404);

    member(true);
    expect((await get("/api/updates?mode=unread")).status).toBe(400);
    expect((await get(`/api/updates?${Q}&mode=all`)).status).toBe(400);
    expect((await get(`/api/updates?${Q}&mode=unread&cursor=tampered.token`)).status).toBe(400);

    const expiredCursor = signUpdatesToken({
      workspaceId: WS,
      userId: ME,
      upper: 2,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 0,
      complete: false,
      expires: Date.now() - 1000,
    });
    expect(
      (await get(`/api/updates?${Q}&mode=unread&cursor=${encodeURIComponent(expiredCursor)}`)).status,
    ).toBe(400);
  });
});

describe("POST /api/updates/catch-up & POST /api/updates/undo", () => {
  it("marks caught up and undoes cleanly for the signed-in member", async () => {
    fake.seedEvent(1);
    fake.seedEvent(2);
    const initial = await (await get(`/api/updates?${Q}&mode=unread`)).json();

    const caughtUp = await post("/api/updates/catch-up", postCatchUp, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      token: initial.markToken,
    });
    expect(caughtUp.status).toBe(200);
    const catchUpBody = await caughtUp.json();
    expect(catchUpBody.ok).toBe(true);
    expect(catchUpBody.readRevision).toBe(2);
    expect(typeof catchUpBody.receipt).toBe("string");

    const afterCatchUp = await (await get(`/api/updates?${Q}&mode=unread`)).json();
    expect(afterCatchUp.items).toHaveLength(0);
    expect(afterCatchUp.readRevision).toBe(2);

    const undone = await post("/api/updates/undo", postUndo, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      receipt: catchUpBody.receipt,
    });
    expect(undone.status).toBe(200);
    expect(await undone.json()).toEqual({ ok: true, readRevision: 0 });

    const afterUndo = await (await get(`/api/updates?${Q}&mode=unread`)).json();
    expect(afterUndo.items).toHaveLength(2);
  });

  it("returns 409 when another tab changes catch-up state before catch-up or undo", async () => {
    fake.seedEvent(1);
    const initial = await (await get(`/api/updates?${Q}&mode=unread`)).json();

    const first = await (
      await post("/api/updates/catch-up", postCatchUp, {
        orgSlug: "acme",
        workspaceSlug: "ws",
        token: initial.markToken,
      })
    ).json();

    // Simulate a second tab updating catch-up after the first tab received its receipt.
    const second = await post("/api/updates/catch-up", postCatchUp, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      token: initial.markToken,
    });
    expect(second.status).toBe(200);

    const staleUndo = await post("/api/updates/undo", postUndo, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      receipt: first.receipt,
    });
    expect(staleUndo.status).toBe(409);
    const staleUndoBody = await staleUndo.json();
    expect(staleUndoBody.ok).toBe(false);
    expect(staleUndoBody.error).toMatch(/^Catch-up changed in another tab/);

    // Simulate a tab with a newer readRevision trying to mark caught up after another tab undid it.
    const newerToken = signUpdatesToken({
      workspaceId: WS,
      userId: ME,
      upper: 1,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 1,
      complete: true,
    });
    const row = fake.readStates.get(`${WS}:${ME}`)!;
    row.caughtUpRevision = 0;

    const staleCatchUp = await post("/api/updates/catch-up", postCatchUp, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      token: newerToken,
    });
    expect(staleCatchUp.status).toBe(409);
    const staleCatchUpBody = await staleCatchUp.json();
    expect(staleCatchUpBody.ok).toBe(false);
    expect(staleCatchUpBody.error).toMatch(/^Catch-up changed in another tab/);
  });

  it("returns 409 when user A posts user B's catch-up receipt, leaving B's read state unchanged", async () => {
    fake.seedEvent(1);
    fake.seedEvent(2);

    // B catches up and receives a receipt.
    signedIn(OTHER_USER);
    const bInitial = await (await get(`/api/updates?${Q}&mode=unread`)).json();
    const bCatchUp = await (
      await post("/api/updates/catch-up", postCatchUp, {
        orgSlug: "acme",
        workspaceSlug: "ws",
        token: bInitial.markToken,
      })
    ).json();
    expect(bCatchUp.ok).toBe(true);
    const bBefore = { ...fake.readStates.get(`${WS}:${OTHER_USER}`)! };
    expect(bBefore.caughtUpRevision).toBe(2);

    // A (also a member) has their own read state and posts B's receipt.
    signedIn(ME);
    await get(`/api/updates?${Q}&mode=unread`);
    const aBefore = { ...fake.readStates.get(`${WS}:${ME}`)! };

    const res = await post("/api/updates/undo", postUndo, {
      orgSlug: "acme",
      workspaceSlug: "ws",
      receipt: bCatchUp.receipt,
    });
    expect(res.status).toBe(409);
    expect((await res.json()).ok).toBe(false);

    expect(fake.readStates.get(`${WS}:${OTHER_USER}`)).toEqual(bBefore);
    expect(fake.readStates.get(`${WS}:${ME}`)).toEqual(aBefore);
  });

  it("rejects anonymous (401), non-member (404), disabled module (404), and invalid/tampered/expired inputs (400)", async () => {
    fake.seedEvent(1);
    const initial = await (await get(`/api/updates?${Q}&mode=unread`)).json();

    // Invalid JSON and missing fields
    expect(
      (await postCatchUp(new Request("http://localhost/api/updates/catch-up", { method: "POST", body: "not json" }))).status,
    ).toBe(400);
    expect(
      (await postUndo(new Request("http://localhost/api/updates/undo", { method: "POST", body: "not json" }))).status,
    ).toBe(400);
    expect((await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws" })).status).toBe(400);
    expect((await post("/api/updates/undo", postUndo, { orgSlug: "acme", workspaceSlug: "ws" })).status).toBe(400);

    // Tampered, expired, cross-user, cross-workspace, and incomplete tokens
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: "bad.sig" })).status,
    ).toBe(400);
    const expiredToken = signUpdatesToken({
      workspaceId: WS,
      userId: ME,
      upper: 1,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 0,
      complete: true,
      expires: Date.now() - 1000,
    });
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: expiredToken })).status,
    ).toBe(400);
    const otherUserToken = signUpdatesToken({
      workspaceId: WS,
      userId: OTHER_USER,
      upper: 1,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 0,
      complete: true,
    });
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: otherUserToken })).status,
    ).toBe(400);
    const otherWorkspaceToken = signUpdatesToken({
      workspaceId: OTHER_WS,
      userId: ME,
      upper: 1,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 0,
      complete: true,
    });
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: otherWorkspaceToken })).status,
    ).toBe(400);
    const incompleteToken = signUpdatesToken({
      workspaceId: WS,
      userId: ME,
      upper: 1,
      before: 1,
      mode: "unread",
      baseline: new Date().toISOString(),
      readRevision: 0,
      complete: false,
    });
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: incompleteToken })).status,
    ).toBe(400);

    // Malformed receipt
    expect(
      (await post("/api/updates/undo", postUndo, { orgSlug: "acme", workspaceSlug: "ws", receipt: "not-a-uuid" })).status,
    ).toBe(400);

    // Module disabled -> 404
    setModules({ workspace_updates: false });
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: initial.markToken })).status,
    ).toBe(404);
    expect(
      (
        await post("/api/updates/undo", postUndo, {
          orgSlug: "acme",
          workspaceSlug: "ws",
          receipt: "00000000-0000-4000-8000-000000000099",
        })
      ).status,
    ).toBe(404);
    setModules({ workspace_updates: true });

    // Unauthenticated -> 401
    signedIn(null);
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: initial.markToken })).status,
    ).toBe(401);
    expect(
      (
        await post("/api/updates/undo", postUndo, {
          orgSlug: "acme",
          workspaceSlug: "ws",
          receipt: "00000000-0000-4000-8000-000000000099",
        })
      ).status,
    ).toBe(401);

    // Non-member -> 404
    signedIn(ME);
    member(false);
    expect(
      (await post("/api/updates/catch-up", postCatchUp, { orgSlug: "acme", workspaceSlug: "ws", token: initial.markToken })).status,
    ).toBe(404);
    expect(
      (
        await post("/api/updates/undo", postUndo, {
          orgSlug: "acme",
          workspaceSlug: "ws",
          receipt: "00000000-0000-4000-8000-000000000099",
        })
      ).status,
    ).toBe(404);
  });
});
