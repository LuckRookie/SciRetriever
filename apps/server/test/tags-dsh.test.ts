import { expect, it } from "vitest";
import { DshAgentRuntime } from "../src/agents/dsh/runtime.js";
import { dshTagModel, TAG_MODEL_METHODS } from "../src/tags/model.js";
import type {
  AgentAdapter,
  AgentRole,
  AgentSessionRequest,
} from "../src/agents/protocol.js";
it("routes tagging, consolidation and backfill through the shared DSH foundation, records real adapter tokens, and includes 2-level hierarchy constraints in consolidate prompt", async () => {
  const calls: AgentRole[] = [];
  const requests = new Map<string, AgentSessionRequest>();
  const adapter: AgentAdapter = {
    provider: "fixture",
    model: "offline",
    async execute(call) {
      calls.push(call.role);
      const userText = call.messages.find((m) => m.role === "user")?.parts[0];
      if (userText && "text" in userText) {
        const body = JSON.parse(userText.text) as { task: string };
        requests.set(body.task, call);
      }
      return {
        kind: "structured",
        value: { synthetic: true },
        provenance: {
          provider: "fixture",
          model: "offline",
          usage: { input_tokens: 13, output_tokens: 7 },
        },
      };
    },
  };
  const runtime = new DshAgentRuntime(
    (["tagging", "tag-consolidation", "tag-backfill"] as const).map((role) => ({
      role,
      provider: "fixture",
      model: "offline",
      capabilities: ["structured_text"],
      reasoning: "default",
      stream: false,
      context_window_tokens: 100000,
      max_output_tokens: 10000,
      adapter,
    })),
  );
  try {
    const model = await dshTagModel(runtime);
    for (const task of ["topics", "select", "consolidate", "backfill"] as const)
      expect((await model.run(task, {})).usage).toEqual({
        calls: 1,
        input_tokens: 13,
        output_tokens: 7,
      });
    expect(calls).toEqual([
      "tagging",
      "tagging",
      "tag-consolidation",
      "tag-backfill",
    ]);
    expect(TAG_MODEL_METHODS.consolidate).toBe("archive-tags-dsh-v2");
    const consolidateReq = requests.get("consolidate")!;
    const systemPart = consolidateReq.messages.find((m) => m.role === "system")!
      .parts[0]!;
    const userPart = consolidateReq.messages.find((m) => m.role === "user")!
      .parts[0]!;
    expect("text" in systemPart && systemPart.text).toContain("two levels");
    expect("text" in systemPart && systemPart.text).toContain("parent_id=null");
    expect("text" in systemPart && systemPart.text).toContain(
      "has_children=true",
    );
    expect("text" in systemPart && systemPart.text).toContain(
      "never merge a parent into its child",
    );
    expect(
      "text" in userPart &&
        (JSON.parse(userPart.text) as { method: string }).method,
    ).toBe("archive-tags-dsh-v2");
  } finally {
    await runtime.close();
  }
});
