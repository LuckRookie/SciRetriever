import type { ReactNode } from "react";
import { BackButton, PageHeader } from "../../components/index.js";
import "./tasks.css";

/** A page kept for one use, with the way back to where it is opened from. */
export function SubPage({
  title,
  back,
  className = "",
  children,
}: {
  title: string;
  back: { readonly label: string; readonly go: () => void };
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`task-page ${className}`}>
      <BackButton onPress={back.go}>{back.label}</BackButton>
      <PageHeader title={title} />
      {children}
    </section>
  );
}
