import type {
  AccountDeleteRequest,
  AccountProfileUpdateRequest,
  AccountRoleUpdateRequest,
  SelfAccountProfileUpdateRequest,
} from "@sciretriever/contracts";
import type { AccountRole } from "./accounts.js";
import type { ApiClient } from "./api.js";

/**
 * Renaming, changing the role of and deleting accounts (technical 10, 4.3
 * and 6): everyone changes their own display name; an administrator
 * renames any account, makes it an administrator or a member, and deletes
 * a disabled one, its library's files staying on the server.
 */
const accountPath = (id: string, action: string) =>
  `/api/accounts/${encodeURIComponent(id)}/${action}`;

export function setOwnDisplayName(api: ApiClient, displayName: string) {
  return api.request("/api/account/profile", {
    display_name: displayName,
  } satisfies SelfAccountProfileUpdateRequest);
}
/** Only the names given change; id, library, sessions and keys stay. */
export function renameAccount(
  api: ApiClient,
  id: string,
  change: AccountProfileUpdateRequest,
) {
  return api.request(accountPath(id, "profile"), change);
}
/** A library open under the old role is closed and opens again under the new one. */
export async function setAccountRole(
  api: ApiClient,
  id: string,
  role: AccountRole,
): Promise<{ libraryRestarted: boolean }> {
  const value = await api.request(accountPath(id, "role"), {
    role,
  } satisfies AccountRoleUpdateRequest);
  return { libraryRestarted: value.library_restarted === true };
}
export interface DeletedAccount {
  username: string;
  /** Where the library's files stay on the server. */
  libraryHome: string;
}
export async function deleteAccount(
  api: ApiClient,
  id: string,
  confirmUsername: string,
): Promise<DeletedAccount> {
  const value = await api.request(accountPath(id, "delete"), {
    confirm_username: confirmUsername,
  } satisfies AccountDeleteRequest);
  return {
    username: typeof value.username === "string" ? value.username : "",
    libraryHome:
      typeof value.library_home === "string" ? value.library_home : "",
  };
}
