import {
  parseWorkbenchObservation,
  type WorkbenchObservation,
} from "@sciretriever/contracts";
import type { BrowserArticleClock } from "./article-session.js";
import type { BrowserElement } from "./page-runtime.js";
import { createHash } from "node:crypto";
export type BrowserPageState =
  | "NORMAL"
  | "CHALLENGE"
  | "LOGIN_REQUIRED"
  | "MFA_REQUIRED"
  | "NOT_ENTITLED"
  | "ACCESS_DENIED"
  | "NOT_FOUND"
  | "FAILED";
export type BrowserCaptureState = "NONE" | "CANDIDATE" | "CAPTURED";

export interface BrowserViewport {
  readonly width: number;
  readonly height: number;
  readonly device_scale_factor: number;
}
export interface BrowserPageSnapshot {
  /** Transport fact used to distinguish an incomplete/error document from a normal miss. */
  readonly http_status?: number;
  readonly document_generation?: number;
  readonly text?: string;
  readonly elements?: readonly BrowserElement[];
  readonly loading?: boolean;
  readonly partial?: boolean;
  readonly url: string;
  readonly title: string;
  readonly viewport: BrowserViewport;
  readonly screenshot: Uint8Array | null;
}
export interface BrowserObservation {
  /** Native Host generation, distinct from the legacy observation change counter. */
  readonly document_generation?: number;
  readonly article_id: string;
  readonly page_id: string;
  readonly revision: number;
  readonly document_version: number;
  readonly viewport_version: number;
  readonly url: string;
  readonly title: string;
  readonly viewport: BrowserViewport;
  readonly frame: Uint8Array | null;
  readonly frame_truncated: boolean;
  readonly page_state: BrowserPageState;
  readonly capture_state: BrowserCaptureState;
  readonly text?: string;
  readonly elements?: readonly BrowserElement[];
  readonly loading?: boolean;
  readonly partial?: boolean;
}
export interface BrowserObservationSource {
  snapshot(): Promise<BrowserPageSnapshot>;
}

const MAX_FRAME_BYTES = 2_000_000;
const SECRET_TITLE =
  /(?:api[_ -]?key|access[_ -]?token|authorization|bearer|cookie|password|secret|token|signature)\s*[:=]/iu;

function safeUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("browser observation failed");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== ""
  )
    throw new Error("browser observation failed");
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function pageState(title: string, text: string): BrowserPageState {
  const titleValue = title.toLowerCase();
  const textValue = text.toLowerCase();
  const value = `${titleValue}\n${textValue}`;
  if (/(?:mfa|two-factor|二次验证)/u.test(value)) return "MFA_REQUIRED";
  // Article pages commonly keep a passive "Sign in" or institutional switcher in
  // their global navigation even when the requested article is readable. Treat login
  // as a blocking state only when the copy describes an access gate or the page is
  // explicitly asking the visitor to authenticate.
  if (
    /(?:login|sign in|登录)\s*(?:is\s*)?(?:required|to\s+(?:access|continue|view|read)|才能|后才能)/u.test(
      value,
    ) ||
    /(?:please|must|需要|请)\s*(?:log\s*in|sign\s*in|登录)/u.test(value) ||
    /(?:access|continue|view|read|全文|访问|查看).{0,80}(?:login|sign in|登录)/u.test(
      value,
    )
  )
    return "LOGIN_REQUIRED";
  // Challenge pages commonly use a neutral title such as "Just a moment..." and
  // put the human-verification copy in the document body or an iframe visible in
  // the screenshot. Keep this as a page-state hint only: the Agent still acts on
  // the visible page and never receives a solver/token or frame selector.
  if (
    /(?:challenge|验证|just a moment|checking your browser|security check|one more step|attention required)/u.test(
      titleValue,
    ) ||
    /(?:verify (?:you are|that you(?:'re| are)) human|i['’]?m human|checking your browser|performing security verification|complete the security check|press and hold|turnstile|cf[-_ ]?challenge)/u.test(
      textValue,
    )
  )
    return "CHALLENGE";
  if (/(?:not entitled|subscription required)/u.test(value))
    return "NOT_ENTITLED";
  if (/(?:access denied|forbidden|拒绝访问)/u.test(value))
    return "ACCESS_DENIED";
  if (/(?:not found|page missing|404)/u.test(value)) return "NOT_FOUND";
  return "NORMAL";
}

function boundedFrame(
  value: Uint8Array | null,
): readonly [Uint8Array | null, boolean] {
  if (value === null) return [null, false];
  if (value.byteLength <= MAX_FRAME_BYTES)
    return [new Uint8Array(value), false];
  return [null, true];
}

export class BrowserObservationStore {
  private revision = 0;
  private documentVersion = 0;
  private viewportVersion = 0;
  private lastUrl: string | undefined;
  private lastDocumentGeneration: number | undefined;
  private lastPageId: string | undefined;
  private lastViewport: BrowserViewport | undefined;
  private current: BrowserObservation | undefined;
  private digest: string | undefined;

  async observe(
    articleId: string,
    pageId: string,
    source: BrowserObservationSource,
    captureState: BrowserCaptureState = "NONE",
  ): Promise<BrowserObservation> {
    if (
      !/^[a-zA-Z0-9._:-]{1,128}$/u.test(articleId) ||
      !/^[a-zA-Z0-9._:-]{1,128}$/u.test(pageId)
    )
      throw new Error("browser observation failed");
    const snapshot = await source.snapshot();
    const url = safeUrl(snapshot.url);
    const title =
      snapshot.title.length > 4096 || SECRET_TITLE.test(snapshot.title)
        ? "[redacted]"
        : snapshot.title;
    if (
      !Number.isSafeInteger(snapshot.viewport.width) ||
      !Number.isSafeInteger(snapshot.viewport.height) ||
      snapshot.viewport.width < 1 ||
      snapshot.viewport.height < 1 ||
      !Number.isFinite(snapshot.viewport.device_scale_factor) ||
      snapshot.viewport.device_scale_factor <= 0 ||
      !(
        snapshot.screenshot === null ||
        snapshot.screenshot instanceof Uint8Array
      )
    )
      throw new Error("browser observation failed");
    if (
      url !== this.lastUrl ||
      pageId !== this.lastPageId ||
      snapshot.document_generation !== this.lastDocumentGeneration
    ) {
      this.documentVersion += 1;
      this.lastUrl = url;
      this.lastPageId = pageId;
      this.lastDocumentGeneration = snapshot.document_generation;
    }
    if (
      !this.lastViewport ||
      JSON.stringify(this.lastViewport) !== JSON.stringify(snapshot.viewport)
    ) {
      this.viewportVersion += 1;
      this.lastViewport = Object.freeze({ ...snapshot.viewport });
    }
    const [frame, frameTruncated] = boundedFrame(snapshot.screenshot);
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          articleId,
          pageId,
          url,
          title,
          viewport: snapshot.viewport,
          generation: snapshot.document_generation,
          text: snapshot.text ?? "",
          elements: snapshot.elements ?? [],
          loading: snapshot.loading ?? false,
          partial: snapshot.partial ?? false,
          captureState,
          frameTruncated,
        }),
      )
      .update(frame ?? new Uint8Array())
      .digest("hex");
    if (this.current && digest === this.digest) return this.current;
    this.digest = digest;
    this.revision += 1;
    this.current = Object.freeze({
      ...(snapshot.document_generation === undefined
        ? {}
        : { document_generation: snapshot.document_generation }),
      article_id: articleId,
      page_id: pageId,
      revision: this.revision,
      document_version: this.documentVersion,
      viewport_version: this.viewportVersion,
      url,
      title,
      viewport: this.lastViewport,
      frame,
      frame_truncated: frameTruncated,
      page_state: pageState(title, snapshot.text ?? ""),
      capture_state: captureState,
      text: snapshot.text ?? "",
      elements: snapshot.elements ?? [],
      loading: snapshot.loading ?? false,
      partial: snapshot.partial ?? false,
    });
    return this.current;
  }

  currentObservation(): BrowserObservation | undefined {
    return this.current;
  }
}

/** Maps a sanitized BrowserObservation onto the model-facing wire contract. */
export function toWireObservation(
  observation: BrowserObservation,
  options: { readonly session_id: string; readonly article_id: string },
  clock: Pick<BrowserArticleClock, "remaining">,
  pageId: string,
  controlEpoch: number,
): WorkbenchObservation {
  return parseWorkbenchObservation({
    session_id: options.session_id,
    article_id: options.article_id,
    page_id: pageId,
    document_generation: observation.document_generation ?? 0,
    observation_revision: observation.revision,
    viewport_revision: observation.viewport_version,
    control_epoch: controlEpoch,
    frame_seq: observation.revision,
    frame_available: observation.frame !== null,
    frame_dropped: false,
    observed_at: new Date().toISOString(),
    url: observation.url,
    title: observation.title,
    text: observation.text ?? "",
    loading: observation.loading ?? false,
    partial: observation.partial ?? false,
    viewport: observation.viewport,
    elements: observation.elements ?? [],
    page_state: observation.page_state,
    capture_state: observation.capture_state ?? "NONE",
    remaining: {
      actions: clock.remaining().actions,
      model_calls: clock.remaining().model_calls,
      bytes: 0,
      deadline_ms: clock.remaining().deadline_ms,
    },
  });
}
