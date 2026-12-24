import { WRITING_SYNC, type WritingPresence } from "@sciretriever/contracts";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { message } from "./message.js";
import type { Peer } from "./rooms.js";

/** A cursor as a page says it, and when it last moved; at first when the page opened. */
export interface PageCursor {
  readonly cursor: unknown;
  readonly moved: number;
}

/**
 * Who has a manuscript open and where their cursors are. A page is one of
 * them once it has said where its cursor is, or that it has none. Nothing of
 * this is stored.
 */
export class Presence {
  private readonly pages = new Map<
    Peer,
    { readonly clientId: number; cursor: string; moved: number }
  >();
  private clock = 0;

  /** `peers` are all with the manuscript open. */
  constructor(private readonly peers: ReadonlyMap<Peer, unknown>) {}

  join(peer: Peer): void {
    peer.send(this.present());
    for (const { clientId, cursor } of this.pages.values())
      peer.send(this.cursor(clientId, cursor));
  }

  hear(peer: Peer, update: Uint8Array): void {
    const decoder = decoding.createDecoder(update);
    for (let left = decoding.readVarUint(decoder); left > 0; left--) {
      const clientId = decoding.readVarUint(decoder);
      decoding.readVarUint(decoder);
      const said = JSON.parse(decoding.readVarString(decoder)) as {
        readonly cursor?: unknown;
      } | null;
      if (!this.owns(peer, clientId)) continue;
      // Only the cursor: whose it is, `present` says.
      const cursor = JSON.stringify(said && { cursor: said.cursor ?? null });
      const page = this.pages.get(peer)!;
      // A page says the same again every few seconds as long as it is open,
      // and that it has none when the person leaves it: neither is a move.
      if (cursor !== page.cursor && said && (said.cursor ?? null) !== null)
        page.moved = Date.now();
      page.cursor = cursor;
      this.tell(this.cursor(clientId, cursor), peer);
    }
  }

  private owns(peer: Peer, clientId: number): boolean {
    const mine = this.pages.get(peer);
    if (mine) return mine.clientId === clientId;
    for (const [other, page] of this.pages)
      if (page.clientId === clientId) {
        // The same page back again before its last connection was found dead.
        if (other.accountId !== peer.accountId) return false;
        this.pages.delete(other);
      }
    this.pages.set(peer, { clientId, cursor: "null", moved: Date.now() });
    this.tell(this.present());
    return true;
  }

  leave(peer: Peer): void {
    const page = this.pages.get(peer);
    if (!page) return;
    this.pages.delete(peer);
    this.tell(this.cursor(page.clientId, "null"), peer);
    this.tell(this.present(), peer);
  }

  /** What the pages of an account last said of their cursors, the last moved first. */
  of(accountId: string): readonly PageCursor[] {
    return [...this.pages]
      .filter(([peer]) => peer.accountId === accountId)
      .map(([, { cursor, moved }]) => ({
        moved,
        cursor:
          (JSON.parse(cursor) as { readonly cursor: unknown } | null)?.cursor ??
          null,
      }))
      .sort((a, b) => b.moved - a.moved);
  }

  private tell(bytes: Uint8Array, except?: Peer): void {
    for (const peer of this.peers.keys()) if (peer !== except) peer.send(bytes);
  }

  private present(): Uint8Array {
    const present = [...this.pages].map(
      ([peer, { clientId }]): WritingPresence => ({
        account_id: peer.accountId,
        display_name: peer.displayName,
        client_id: clientId,
      }),
    );
    return message(WRITING_SYNC.present, (encoder) =>
      encoding.writeVarString(encoder, JSON.stringify(present)),
    );
  }

  /**
   * One entry of y-protocols' awareness. Pages take only a later clock than
   * the last they had of a client, which goes on from before this process.
   */
  private cursor(clientId: number, cursor: string): Uint8Array {
    this.clock = Math.max(this.clock + 1, Date.now());
    const entry = encoding.createEncoder();
    encoding.writeVarUint(entry, 1);
    encoding.writeVarUint(entry, clientId);
    encoding.writeVarUint(entry, this.clock);
    encoding.writeVarString(entry, cursor);
    return message(WRITING_SYNC.awareness, (encoder) =>
      encoding.writeVarUint8Array(encoder, encoding.toUint8Array(entry)),
    );
  }
}
