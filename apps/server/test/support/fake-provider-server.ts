import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createConnection } from "node:net";
import type { TLSSocket } from "node:tls";
import type { AgentCall, AgentRole } from "../../src/agents/protocol.js";
import type { ConfigurationProbeSeams } from "../../src/configuration/owner.js";

export function sampleStructuredCall(
  role: AgentRole = "analysis",
  maxOutputTokens = 64,
): AgentCall {
  return {
    role,
    messages: [
      {
        role: "user",
        parts: [{ media_type: "text/plain", text: "Return fixture result" }],
      },
    ],
    required_capabilities: ["structured_text"],
    input_sha256: "a".repeat(64),
    max_output_tokens: maxOutputTokens,
    response_schema: {
      type: "object",
      additionalProperties: false,
      properties: { ok: { type: "boolean" } },
      required: ["ok"],
    },
  };
}

export async function startFakeProviderServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
) {
  const requests: { url: string; headers: IncomingMessage["headers"] }[] = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url ?? "/", headers: { ...req.headers } });
    void Promise.resolve(handler(req, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("fake server listen failed");
  const port = address.port;
  const httpsSeams = (hostname: string): ConfigurationProbeSeams => ({
    resolver: async () => ["93.184.216.34"],
    connection: {
      connect: () => createConnection({ host: "127.0.0.1", port }),
      tlsConnect: ({ socket }) => {
        const fakeTls = Object.assign(socket!, {
          authorized: true,
          getPeerCertificate: () => ({ subjectaltname: `DNS:${hostname}` }),
        }) as unknown as TLSSocket;
        queueMicrotask(() => fakeTls.emit("secureConnect"));
        return fakeTls;
      },
    },
  });
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    requests,
    httpsSeams,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}
