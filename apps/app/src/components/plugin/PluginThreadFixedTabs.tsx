import { hasThreadId } from "@/lib/thread-id";
import { useFixedPanelTabsStateSnapshot } from "@/lib/fixed-panel-tabs";
import { useThreadTabs } from "@/hooks/queries/thread-tabs-query";
import type { SecondaryPanelFixedTab } from "@/components/secondary-panel/ThreadSecondaryPanel";
import { PluginItemIcon } from "./PluginIcon";
import { useMemo } from "react";
import {
  createPluginFixedPanelTab,
  type FixedPanelViewTab,
} from "@/lib/fixed-panel-tabs-state";
import {
  FixedTabTargetScope,
  getAppFixedTabOwnerId,
  getThreadFixedTabOwnerId,
} from "@/lib/app-fixed-tab-navigation";
import type { AppFixedTabReference } from "@/lib/app-navigation-host";
import {
  isAppTab,
  isThreadTab,
  type PluginAppFixedTabSlot,
  type PluginThreadFixedTabSlot,
} from "@/lib/plugin-slots";
import { PluginTabScope, usePluginTabs } from "./PluginTabs";
import type { ExperimentalThreadEnvironment } from "@get-bb/plugin-sdk";

export type ThreadFixedTabSlot =
  | PluginThreadFixedTabSlot
  | PluginAppFixedTabSlot;

export interface ThreadFixedTabEntry {
  slot: ThreadFixedTabSlot;
  tab: FixedPanelViewTab;
  reference: AppFixedTabReference;
}

function threadFixedTabOwnerId(slot: ThreadFixedTabSlot): string {
  return isAppTab(slot)
    ? getAppFixedTabOwnerId(slot.pluginId)
    : getThreadFixedTabOwnerId(slot.pluginId);
}

function renderThreadFixedTab(
  slot: ThreadFixedTabSlot,
  threadId: string,
  environment: ExperimentalThreadEnvironment | null,
) {
  if (isAppTab(slot)) {
    const AppComponent = slot.component;
    return <AppComponent />;
  }
  const Component = slot.component;
  return <Component threadId={threadId} environment={environment} />;
}

export function getThreadFixedTabTargetKey(
  threadId: string,
  reference: AppFixedTabReference,
): string {
  return `${threadId}\0${reference.ownerId}\0${reference.tabId}`;
}

export function createThreadFixedTabDescriptor(
  entry: ThreadFixedTabEntry,
  threadId: string,
  environment: ExperimentalThreadEnvironment | null,
  open: (reference: AppFixedTabReference) => void,
) {
  const tooltip = entry.slot.tooltip ?? entry.slot.title;
  return {
    ariaLabel: `Show ${tooltip.toLowerCase()} panel`,
    label: entry.slot.title,
    leadingVisual: (
      <PluginItemIcon pluginId={entry.slot.pluginId} icon={entry.slot.icon} />
    ),
    onSelect: () => open(entry.reference),
    tab: entry.tab,
    title: tooltip,
    contentFillsRegion: entry.slot.layout === "flush",
    renderContent: () => (
      <PluginTabScope slot={entry.slot} instanceId={threadId}>
        <FixedTabTargetScope
          ownerId={entry.reference.ownerId}
          tabId={entry.reference.tabId}
          targetKey={getThreadFixedTabTargetKey(threadId, entry.reference)}
        >
          {renderThreadFixedTab(entry.slot, threadId, environment)}
        </FixedTabTargetScope>
      </PluginTabScope>
    ),
  } satisfies SecondaryPanelFixedTab;
}

export function useThreadFixedTabs({
  threadId,
  environmentId,
}: {
  threadId: string | null;
  environmentId: string | null;
}) {
  const context = useMemo(
    () =>
      hasThreadId(threadId)
        ? {
            kind: "thread" as const,
            threadId,
            environment: environmentId === null ? null : { id: environmentId },
          }
        : null,
    [threadId, environmentId],
  );
  const localTabs = useFixedPanelTabsStateSnapshot(threadId).secondary.tabs;
  const serverTabsQuery = useThreadTabs(threadId ?? "", {
    enabled: hasThreadId(threadId),
  });
  const serverTabsPending = serverTabsQuery.isPending;
  const serverTabs = serverTabsQuery.data?.tabs;
  const tabOwnerPluginIds = useMemo(
    () =>
      serverTabsPending
        ? null
        : [
            ...new Set(
              [...localTabs, ...(serverTabs ?? [])].flatMap((tab) =>
                tab.kind === "plugin-fixed" ? [tab.pluginId] : [],
              ),
            ),
          ],
    [localTabs, serverTabs, serverTabsPending],
  );
  const { slots, observers, isReady } = usePluginTabs(
    context,
    tabOwnerPluginIds,
  );
  const entries = useMemo<readonly ThreadFixedTabEntry[]>(
    () =>
      slots
        .filter(
          (slot): slot is ThreadFixedTabSlot =>
            (isThreadTab(slot) || isAppTab(slot)) &&
            slot.availability === "fixed",
        )
        .map((slot) => ({
          slot,
          tab: createPluginFixedPanelTab({
            pluginId: slot.pluginId,
            tabId: slot.id,
          }),
          reference: {
            ownerId: threadFixedTabOwnerId(slot),
            tabId: slot.id,
          },
        })),
    [slots],
  );
  const actions = useMemo(
    () =>
      slots
        .filter(isThreadTab)
        .filter(
          (slot): slot is Extract<typeof slot, { availability: "action" }> =>
            slot.availability === "action",
        ),
    [slots],
  );
  return { entries, actions, observers, isReady };
}
