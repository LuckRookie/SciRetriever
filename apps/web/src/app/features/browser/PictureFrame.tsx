import type { ReactNode } from "react";

/** A web page's picture under its address, live or as it was at a step. */
export function PictureFrame({
  address,
  title,
  children,
}: {
  address: string | null;
  /** The page's title, on hover. */
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="browser-window">
      <p className="browser-address" title={title || undefined}>
        {address ?? "网页"}
      </p>
      {children}
    </div>
  );
}
