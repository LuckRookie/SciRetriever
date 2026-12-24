import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WritingManuscript, WritingNotes } from "@sciretriever/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { WebSupervisor } from "../src/cli/web-supervisor.js";
import { SdkTransportAdapter } from "../src/mcp/transport.js";
import { textOf } from "./manuscript-fixture.js";
import {
  attachPortalClient,
  createPortalMemberAccount,
  loginAndChangeInitialPassword,
} from "./portal-client-fixture.js";
import { client, start } from "./web-supervisor-fixture.js";
import { WORKBENCH_TEST_PASSWORD } from "./workbench-auth-fixture.js";

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/** The admin's service, with Bob in it, and Agents by their keys. */
async function service() {
  const { server } = await start(false, { writing: { restartMs: 200 } });
  const { origin, cookie: admin } = await client(server as WebSupervisor);
  const adminClient = await attachPortalClient(origin, admin.split("; ")[0]!);
  const bobId = await createPortalMemberAccount(adminClient, {
    username: "bob",
    displayName: "鲍勃",
    initialPassword: "first-password-1",
  });
  const bob = await loginAndChangeInitialPassword(
    origin,
    "bob",
    "first-password-1",
    "second-password-2",
  );
  const write = async (
    cookie: string,
    method: string,
    path: string,
    body?: unknown,
  ) => {
    const answer = await fetch(`${origin}/api/writing/${path}`, {
      method,
      headers: { Cookie: cookie, Origin: origin },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    expect([path, answer.ok]).toEqual([path, true]);
    return answer.json() as Promise<unknown>;
  };
  const agent = async (key: string) => {
    const one = new Client({ name: "portal-manuscript", version: "1" });
    await one.connect(
      new SdkTransportAdapter(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${key}` } },
        }),
      ),
    );
    closing.push(() => one.close());
    return async (name: string, args: Record<string, unknown> = {}) => {
      const reply = await one.callTool({ name, arguments: args });
      return { error: reply.isError === true, text: textOf(reply) };
    };
  };
  const bobs = await attachPortalClient(origin, bob);
  const { key } = (await (
    await bobs.call("/api/account/keys", {
      name: "Claude 代码",
      tier: "organize-intake",
    })
  ).json()) as { key: string };
  return { server, admin, bob, bobId, write, agent, key };
}

describe("an Agent through the whole service", () => {
  it("reads and writes a note as its own person, and as nobody else", async () => {
    const { admin, bob, bobId, write, agent, key } = await service();
    const make = async (cookie: string, title: string) => {
      const { manuscript_id: id } = (await write(
        cookie,
        "POST",
        "manuscripts",
        {
          title,
        },
      )) as WritingManuscript;
      await write(cookie, "POST", `manuscripts/${id}`, { agents: true });
      await write(
        cookie,
        "PUT",
        `manuscripts/${id}/files?path=words.tex`,
        "\\section{One}\nThe films grow slowly.\n",
      );
      return id;
    };
    const shared = await make(admin, "Ours");
    const alone = await make(admin, "The admin's alone");
    await write(admin, "PUT", `manuscripts/${shared}/members/${bobId}`, {
      role: "reviewer",
    });

    const claude = await agent(key);
    const listed = await claude("manuscript");
    expect(listed.error).toBe(false);
    expect(listed.text).toContain(`id ${shared}`);
    expect(listed.text).not.toContain("alone");
    expect((await claude("manuscript", { manuscript: alone })).text).toContain(
      "没有这份稿件",
    );
    const read = await claude("manuscript", {
      ...{ manuscript: shared, file: "words.tex" },
    });
    expect(read.text).toContain("2\tThe films grow slowly.");
    const note = {
      manuscript: shared,
      notes: [
        { quote: "slowly", text: "How slowly?", replacement: "by 1 nm/s" },
      ],
    };
    expect((await claude("suggest", note)).text).toContain("写好了 1 条批注");
    // The Web key has no name of its own; what it writes says that it was the key.
    const web = await agent(WORKBENCH_TEST_PASSWORD);
    expect((await web("manuscript")).text).toContain(`id ${alone}`);
    expect((await web("suggest", note)).text).toContain("写好了 1 条批注");

    const { notes } = (await write(
      bob,
      "GET",
      `manuscripts/${shared}/notes`,
    )) as WritingNotes;
    expect(notes).toMatchObject([
      { by: { account_id: bobId }, agent: "Claude 代码", quote: "slowly" },
      { by: { display_name: "管理员" }, agent: "原 web 钥匙" },
    ]);
    expect((await claude("look")).text).not.toContain("没有问到");
  }, 120_000);
});
