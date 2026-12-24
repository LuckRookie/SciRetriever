import * as encoding from "lib0/encoding";

/** One message to a page, by the kinds of `WRITING_SYNC`. */
export function message(
  kind: number,
  write: (encoder: encoding.Encoder) => void,
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, kind);
  write(encoder);
  return encoding.toUint8Array(encoder);
}
