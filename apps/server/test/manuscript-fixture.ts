import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseLiterature, type WritingRole } from "@sciretriever/contracts";
import {
  createQueryApplication,
  type Application,
} from "../src/bootstrap/application.js";
import { askingWriting } from "../src/cli/writing-ask-ipc.js";
import { executeMaintenance } from "../src/entry/maintenance-operations.js";
import type { HeldKey } from "../src/mcp/key-tier.js";
import type { AgentWriting } from "../src/mcp/manuscript/desk.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { AccountStore } from "../src/workbench/account-store.js";
import { SharedViewService } from "../src/workbench/shared-view.js";
import { FIXTURE_LITERATURE } from "../src/workbench/synthetic-fixture.js";
import type { WritingCompiler } from "../src/writing/compile/index.js";
import { createOfflineApp } from "./support/mcp-bugfix-harness.js";
import { startWriting, type WritingAccount } from "./writing-fixture.js";

export const textOf = (reply: unknown) =>
  (reply as { content: { text?: string }[] }).content
    .map((c) => c.text ?? "")
    .join("\n");

/** A library, the writing server in this process, and an Agent of Bob's between them. */
export async function studio(compiler?: WritingCompiler) {
  const home = await mkdtemp(join(tmpdir(), "sciretriever-manuscript-"));
  const app: Application = await createOfflineApp(home);
  const query = await createQueryApplication(home);
  const writing = await startWriting(compiler ? { compiler } : {});
  const [ann, bob] = ["安妮", "鲍勃"].map((name) => writing.account(name)) as [
    WritingAccount,
    WritingAccount,
  ];
  const views = await SharedViewService.create();
  /** As the portal asks for the account of this library. */
  const ask = askingWriting(
    { socket: () => Promise.resolve(writing.socketPath) },
    {
      findAccountById: (id) =>
        ({
          account_id: id,
          display_name: id === ann.id ? ann.name : bob.name,
          status: "active",
        }) as ReturnType<AccountStore["findAccountById"]>,
    },
  );
  const closing: (() => Promise<unknown>)[] = [];
  const agent = async (
    key: HeldKey = { tier: "organize-intake", name: "Claude" },
    way: AgentWriting | null = { ask: (request) => ask(bob.id, request) },
  ) => {
    const server = createMcpServer({
      home,
      maintenance: true,
      httpAccess: { actor: "mcp:web-key", key: () => key },
      sharedView: views,
      ...(way ? { writing: way } : {}),
      sharedApplications: true,
      applicationFactory: async () => app,
      queryFactory: async () => query,
    });
    const client = new Client({ name: "manuscript", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    closing.push(async () => {
      await client.close();
      await server.close();
    });
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const reply = await client.callTool({ name, arguments: args });
      return { error: reply.isError === true, text: textOf(reply) };
    };
    return Object.assign(call, { client });
  };
  const paper = async (metadata: object, collect = true): Promise<string> => {
    const literature = parseLiterature({
      ...FIXTURE_LITERATURE,
      literature_id: randomUUID(),
      meta_literature_id: randomUUID(),
      metadata: {
        ...FIXTURE_LITERATURE.metadata,
        identifiers: [],
        ...metadata,
      },
    });
    await app.database.putLiterature(literature);
    const { literature_id } = literature;
    if (collect)
      await executeMaintenance(app, "library-collect", {
        selector: { kind: "literatures", literature_ids: [literature_id] },
      });
    return literature_id;
  };
  /** Ann's, with these files, that Bob is in. */
  const manuscript = async (
    title: string,
    files: Readonly<Record<string, string>>,
    {
      role = "reviewer",
      agents = true,
    }: { role?: WritingRole; agents?: boolean } = {},
  ) => {
    const { manuscript_id: id } = await ann.create(title);
    await ann.share(id, bob, role);
    for (const [path, text] of Object.entries(files))
      if (path !== "main.tex")
        await ann.call(
          "PUT",
          `manuscripts/${id}/files?path=${encodeURIComponent(path)}`,
          Buffer.from(text),
        );
    const page = await ann.open(id).ready();
    const main = page.text();
    main.delete(0, main.length);
    main.insert(0, files["main.tex"] ?? "");
    await page.allSaved();
    await ann.call("POST", `manuscripts/${id}`, { agents });
    return { id, page };
  };
  const close = async () => {
    for (const end of closing.reverse()) await end();
    await views.close();
    await query.close();
    await app.close();
    await writing.close();
    await rm(home, { recursive: true, force: true });
  };
  return { ann, bob, views, agent, paper, manuscript, close, ask };
}

/** The lines that are the tool's own, and those of others. */
export const marked = (text: string) => {
  const all = text.split("\n");
  return {
    own: all.filter((line) => line.startsWith("▌")).join("\n"),
    others: all.filter((line) => !line.startsWith("▌")).join("\n"),
  };
};
