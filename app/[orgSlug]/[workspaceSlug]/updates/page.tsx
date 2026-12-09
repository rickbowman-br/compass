import getPrisma from "@/lib/db";
import { requireWorkspaceContext } from "@/lib/workspace-context";
import { getUpdatesPage } from "@/lib/workspace-updates";
import { UpdatesFeed } from "@/components/updates/updates-feed";

export default async function UpdatesPage({
  params,
}: {
  params: Promise<{ orgSlug: string; workspaceSlug: string }>;
}) {
  const { orgSlug, workspaceSlug } = await params;
  const ctx = await requireWorkspaceContext(orgSlug, workspaceSlug);
  const initial = await getUpdatesPage(
    getPrisma(),
    ctx.workspace.id,
    ctx.userId,
    `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceSlug)}`,
    "unread",
  );
  return (
    <UpdatesFeed
      orgSlug={orgSlug}
      workspaceSlug={workspaceSlug}
      initial={initial}
    />
  );
}
