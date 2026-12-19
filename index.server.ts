import { execCommand, type PluginHookContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { homedir } from "node:os";
import { join } from "node:path";
import { createFailoverEngine, type FailoverEngine } from "./server/engine.js";
import type { AgentClient, TimelineEntry } from "./server/types.js";

function agentClient(paseo: PluginHookContext["paseo"]): AgentClient {
  return {
    async refresh(agentId: string) {
      const result = await paseo.agents.ref(agentId).refresh();
      const agent = result?.agent;
      if (!agent) return null;
      return {
        status: agent.status,
        model: agent.model,
        currentModeId: agent.currentModeId,
        title: agent.title,
        activeTurn: agent.activeTurn ? { turnId: agent.activeTurn.turnId } : null,
      };
    },
    async reload(agentId: string) {
      await paseo.agents.ref(agentId).reload();
    },
    async send(agentId: string, text: string, options: { activeTurnBehavior: "queue" }) {
      await paseo.agents.ref(agentId).send(text, options);
    },
    async refetchTimeline(agentId: string, options): Promise<TimelineEntry[]> {
      const page = await paseo.agents.ref(agentId).timeline.refetch(options);
      return page.entries.map((entry) => {
        const item = entry.item;
        const text = item.type === "assistant_message" || item.type === "user_message" || item.type === "reasoning"
          ? item.text
          : undefined;
        return { turnId: entry.turnId, itemType: item.type, text };
      });
    },
  };
}

export default function contribute(server: PluginServerContext): () => void {
  const root = join(homedir(), ".paseo");
  const engine: FailoverEngine = createFailoverEngine({
    rulesPath: join(root, "neon-failover-rules.json"),
    statePath: join(root, "neon-failover-state.json"),
    command: {
      async exec(command, args, options) {
        const result = await execCommand(command, args, { timeout: options.timeoutMs });
        return { stdout: result.stdout, stderr: result.stderr };
      },
    },
    notify: {
      async send(input) {
        const result = await server.notifications.send({
          title: input.title,
          body: input.body,
          key: input.key,
          open: { type: "agent", agentId: input.agentId },
        });
        return result.status;
      },
    },
    logger: {
      info(message) {
        console.log(`[neon-failover] ${message}`);
      },
      error(message) {
        console.error(`[neon-failover] ${message}`);
      },
    },
    clock: { now: () => Date.now() },
  });
  void engine.init().catch(() => {
    console.error("[neon-failover] rules init failed");
  });

  const removeCreate = server.addHook("agent.create.before", async ({ request }) => {
    try {
      const metadata = await engine.assignRole({
        provider: request.config.provider,
        systemPrompt: request.config.systemPrompt,
        metadata: request.metadata,
      });
      if (!metadata) return;
      return {
        config: request.config,
        env: request.env,
        metadata,
      };
    } catch {
      console.error("[neon-failover] create hook failed");
    }
  });
  const removeOpen = server.addHook("agent.open.before", async ({ request }) => {
    try {
      await engine.rememberLaunchSlot({
        agentId: request.agentId,
        provider: request.provider,
        background: request.background,
        purpose: request.purpose,
        reason: request.reason,
      });
    } catch {
      console.error("[neon-failover] open hook failed");
    }
  });
  const removeTurn = server.addHook("agent.turn.after", async (payload, context) => {
    try {
      await engine.handleTurn({
        agent: {
          id: payload.agent.id,
          provider: payload.agent.provider,
          background: payload.agent.background,
          parentAgentId: payload.agent.parentAgentId,
          title: payload.agent.title,
          metadata: payload.agent.metadata,
        },
        turnId: payload.turnId,
        outcome: payload.outcome,
      }, agentClient(context.paseo));
    } catch {
      console.error("[neon-failover] turn hook failed");
    }
  });

  return () => {
    engine.dispose();
    removeCreate();
    removeOpen();
    removeTurn();
  };
}
