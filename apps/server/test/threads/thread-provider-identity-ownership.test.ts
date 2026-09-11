import { threadScope, turnScope } from "@bb/domain";
import { describe, expect, it } from "vitest";
import { sendThreadMessage } from "../../src/services/threads/thread-send.js";
import {
  listQueuedThreadCommands,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const OWN_SESSION = "session-alpha";
const FOREIGN_SESSION = "session-beta";

function seedThreadPair(harness: TestAppHarness) {
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: "/tmp/identity-ownership",
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: "/tmp/identity-ownership",
    status: "ready",
  });
  const owner = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: "idle",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: FOREIGN_SESSION,
    threadId: owner.id,
  });
  const contaminated = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: "idle",
  });
  return { contaminated, environment, owner };
}

function seedForeignStampedTurn(
  harness: TestAppHarness,
  args: { environmentId: string; sequence: number; threadId: string },
): void {
  seedStoredEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: FOREIGN_SESSION,
    sequence: args.sequence,
    type: "turn/started",
    scope: turnScope("turn-contaminated"),
    data: { providerThreadId: FOREIGN_SESSION },
  });
  seedStoredEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId: FOREIGN_SESSION,
    sequence: args.sequence + 1,
    type: "turn/completed",
    scope: turnScope("turn-contaminated"),
    data: { providerThreadId: FOREIGN_SESSION, status: "completed" },
  });
}

async function sendUserMessage(
  harness: TestAppHarness,
  args: {
    environment: Parameters<typeof sendThreadMessage>[1]["environment"];
    thread: Parameters<typeof sendThreadMessage>[1]["thread"];
  },
): Promise<void> {
  await sendThreadMessage(harness.deps, {
    environment: args.environment,
    payload: {
      input: textInput("continue"),
      mode: "start",
      model: "gpt-5",
      permissionMode: "full",
      reasoningLevel: "medium",
      serviceTier: "default",
    },
    thread: args.thread,
    trigger: "user",
  });
}

describe("provider session ownership on dispatch", () => {
  it("resumes a thread into its own session when later events carry another thread's session", async () => {
    await withTestHarness(async (harness) => {
      const { contaminated, environment } = seedThreadPair(harness);
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: OWN_SESSION,
        threadId: contaminated.id,
      });
      seedForeignStampedTurn(harness, {
        environmentId: environment.id,
        sequence: 3,
        threadId: contaminated.id,
      });

      await sendUserMessage(harness, { environment, thread: contaminated });

      const queued = await waitForQueuedCommand(
        harness,
        (candidate) =>
          candidate.command.type === "turn.submit" &&
          candidate.command.threadId === contaminated.id,
      );
      expect(queued.command).toMatchObject({
        type: "turn.submit",
        resumeContext: { providerThreadId: OWN_SESSION },
      });
      expect(
        listQueuedThreadCommands(harness, "thread.start", contaminated.id),
      ).toHaveLength(0);
    });
  });

  it("ignores a later identity that another thread announced first", async () => {
    await withTestHarness(async (harness) => {
      const { contaminated, environment } = seedThreadPair(harness);
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: OWN_SESSION,
        threadId: contaminated.id,
      });
      seedForeignStampedTurn(harness, {
        environmentId: environment.id,
        sequence: 3,
        threadId: contaminated.id,
      });
      seedStoredEvent(harness.deps, {
        threadId: contaminated.id,
        environmentId: environment.id,
        providerThreadId: FOREIGN_SESSION,
        createdAt: Date.now() + 60_000,
        sequence: 5,
        type: "thread/identity",
        scope: threadScope(),
        data: {},
      });

      await sendUserMessage(harness, { environment, thread: contaminated });

      const queued = await waitForQueuedCommand(
        harness,
        (candidate) =>
          candidate.command.type === "turn.submit" &&
          candidate.command.threadId === contaminated.id,
      );
      expect(queued.command).toMatchObject({
        resumeContext: { providerThreadId: OWN_SESSION },
      });
    });
  });

  it("starts a fresh session instead of resuming a session another thread owns", async () => {
    await withTestHarness(async (harness) => {
      const { contaminated, environment, owner } = seedThreadPair(harness);
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: FOREIGN_SESSION,
        threadId: contaminated.id,
      });

      await sendUserMessage(harness, { environment, thread: contaminated });

      const queued = await waitForQueuedCommand(
        harness,
        (candidate) =>
          candidate.command.type === "thread.start" &&
          candidate.command.threadId === contaminated.id,
      );
      expect(queued.command).toMatchObject({ type: "thread.start" });
      expect(
        queued.command.type === "thread.start"
          ? (queued.command.fork ?? null)
          : "unset",
      ).toBeNull();
      expect(
        listQueuedThreadCommands(harness, "turn.submit", contaminated.id),
      ).toHaveLength(0);

      await sendUserMessage(harness, { environment, thread: owner });
      const ownerTurn = await waitForQueuedCommand(
        harness,
        (candidate) =>
          candidate.command.type === "turn.submit" &&
          candidate.command.threadId === owner.id,
      );
      expect(ownerTurn.command).toMatchObject({
        resumeContext: { providerThreadId: FOREIGN_SESSION },
      });
    });
  });
});
