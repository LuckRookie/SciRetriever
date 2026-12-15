import { useEffect, type ReactNode } from "react";
import { bindTheme, readTheme } from "../../data/preferences.js";

/**
 * The page the login entry's cards sit on (page specs “登录”): the current
 * theme's sidebar colour, a brand bar on top, one card 448 wide.
 */
export function AuthPage({
  accounts,
  children,
}: {
  accounts: boolean;
  children: ReactNode;
}) {
  useEffect(() => bindTheme(readTheme()), []);
  return (
    <div className="auth-page">
      <header className="auth-brand">
        <span aria-hidden="true" className="auth-logo">
          S
        </span>
        SciRetriever
      </header>
      <main className="auth-main" data-accounts={accounts ? "" : undefined}>
        {children}
      </main>
    </div>
  );
}
