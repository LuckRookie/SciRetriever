/**
 * What “设置 → Agent 与扩展” hands over (page specs “Agent 与扩展”, ADR 0075
 * revised 2026-12-04): Agents and the browser extension use the Web key
 * only. The page never sees the key itself.
 */

/** The page's own address with an explicit port, as the owner requires. */
export function libraryAddress(origin = location.origin): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

/** The one install page for Agents, on GitHub (docs/agent/install.md). */
export const AGENT_INSTALL_URL =
  "https://raw.githubusercontent.com/LuckRookie/SciRetriever/master/docs/agent/install.md";

/** Where the key is kept on the Agent's computer, readable by its owner only. */
export const WEB_KEY_FILE = "~/.config/sciretriever/web-key";

/** The terminal command that stores the Web key there; the key is typed, not shown. Works in bash and zsh. */
export const WEB_KEY_COMMAND = `mkdir -p ~/.config/sciretriever && chmod 700 ~/.config/sciretriever && (umask 077; printf 'Web 密钥：'; stty -echo; IFS= read -r k; stty echo; echo; [ -n "$k" ] && printf '%s' "$k" > ${WEB_KEY_FILE})`;

/**
 * The sentence the user hands to an Agent: follow the install page, for
 * this library, with the key in its file. The steps live only on that page;
 * the library serves the same page at <address>/agent/install.md.
 */
export function agentBrief(address: string): string {
  return `请按 ${AGENT_INSTALL_URL} 把 ${address} 的文献库接到你这里，密钥在 ${WEB_KEY_FILE}。打不开 GitHub 时读 ${address}/agent/install.md，是同一份。`;
}
