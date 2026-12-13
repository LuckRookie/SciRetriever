import { createHash, randomBytes } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  parseAssetId,
  type IntakeWithdrawalPreview,
} from "@sciretriever/contracts";
import { recordOperation } from "../application/operations.js";
import type {
  Application,
  QueryApplication,
} from "../bootstrap/application.js";
import { ProductOperationError } from "../entry/query-operations.js";
import { IntakeWithdrawalError } from "../literature/intake-withdrawal.js";

export function withdrawalTools<M>(
  mk: (n: string, d: string, s: Tool["inputSchema"], m?: true | M) => Tool,
  obj: (p: Record<string, object>) => Tool["inputSchema"],
  id: object,
  destructive: M,
  write: M,
): [Tool, Tool, Tool] {
  const tok = { type: "string", minLength: 1, maxLength: 128 };
  return [
    mk(
      "intake_batch_withdrawal_preview",
      "Preview withdrawing one finished or cancelled intake batch without writing. Returns {batch, withdrawal, preview_token, preview_expires_at}; pass preview_token to intake_batch_withdraw to confirm.",
      obj({ batch_id: id }),
    ),
    mk(
      "intake_batch_withdraw",
      "Withdraw one intake batch after reading intake_batch_withdrawal_preview. Requires batch_id and the preview_token from that preview; rejects missing, expired, or stale previews.",
      obj({ batch_id: id, preview_token: tok }),
      destructive,
    ),
    mk(
      "intake_batch_restore",
      "Restore one withdrawn intake batch to its prior state, returning {batch, restoration}.",
      obj({ batch_id: id }),
      write,
    ),
  ];
}

const digest = (p: IntakeWithdrawalPreview) => {
  const payload = [
    p.remove,
    p.keep.literatures,
    Object.entries(p.keep.by_reason).sort(),
    p.kept_items,
    p.registered,
  ];
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
};

type ToolName =
  | "intake_batch_withdrawal_preview"
  | "intake_batch_withdraw"
  | "intake_batch_restore";

export function createIntakeWithdrawal(
  reading: () => Promise<QueryApplication>,
  application: () => Promise<Application>,
  now: () => number = Date.now,
) {
  const tokens = new Map<string, [string, string, number]>();
  return async (name: ToolName, args: Record<string, unknown>) => {
    const id = parseAssetId(args.batch_id);
    if (name === "intake_batch_withdrawal_preview") {
      const q = await reading();
      if (q.readiness.status !== "ready" || !q.importSessions)
        throw new ProductOperationError("query-unavailable");
      const preview = await q.importSessions.withdrawalPreview(id);
      const t = now(),
        exp = t + 600_000,
        tok = randomBytes(16).toString("hex");
      for (const [k, v] of tokens) if (v[2] <= t) tokens.delete(k);
      if (tokens.size >= 128) tokens.delete(tokens.keys().next().value!);
      tokens.set(tok, [id, digest(preview.withdrawal), exp]);
      return {
        ...preview,
        preview_token: tok,
        preview_expires_at: new Date(exp).toISOString(),
      };
    }
    const app = await application(),
      isWithdraw = name === "intake_batch_withdraw";
    if (isWithdraw) {
      const tok = String(args.preview_token),
        e = tokens.get(tok);
      if (!e || e[0] !== id)
        throw new IntakeWithdrawalError("intake-withdrawal-preview-required");
      if (now() > e[2]) {
        tokens.delete(tok);
        throw new IntakeWithdrawalError("intake-withdrawal-preview-expired");
      }
      const current = await app.importSessions.withdrawalPreview(id);
      tokens.delete(tok);
      if (digest(current.withdrawal) !== e[1])
        throw new IntakeWithdrawalError("intake-withdrawal-preview-stale");
    }
    return recordOperation<unknown>(
      app.database,
      isWithdraw ? "intake-batch-withdraw" : "intake-batch-restore",
      { batch_id: id },
      () =>
        isWithdraw
          ? app.importSessions.withdraw(id)
          : app.importSessions.restore(id),
    );
  };
}
