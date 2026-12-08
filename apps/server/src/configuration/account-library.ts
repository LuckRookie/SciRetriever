import { join, resolve } from "node:path";
import { loadCredentialBundle, type CredentialBundle } from "./credentials.js";
import {
  TypeScriptConfigurationOwner,
  type TypeScriptConfigurationSnapshot,
} from "./owner.js";

export interface AccountLibraryContext {
  readonly systemHome: string;
  readonly libraryHome: string;
  readonly isIsolatedLibrary: boolean;
  readonly owner: TypeScriptConfigurationOwner;
  readonly rawSnapshot: TypeScriptConfigurationSnapshot;
  readonly snapshot: TypeScriptConfigurationSnapshot;
  readonly credentials: CredentialBundle;
}

/**
 * Load system-layer configuration and credentials while isolating catalog and
 * artifact paths inside an account's own library directory (spec §§2, 9.5).
 * Shared by portal library workers, CLI `--account`, and stdio MCP `--account`.
 * Never writes member paths back to system `config.toml`.
 */
export async function loadAccountLibraryContext(
  systemHome: string,
  libraryHome: string,
  options: { readonly ensureAdminStoragePaths?: boolean } = {},
): Promise<AccountLibraryContext> {
  const sys = resolve(systemHome);
  const lib = resolve(libraryHome);
  const isIsolatedLibrary = lib !== sys;
  const owner = new TypeScriptConfigurationOwner(sys);
  const rawSnapshot =
    !isIsolatedLibrary && options.ensureAdminStoragePaths
      ? await owner.ensureStoragePaths()
      : await owner.read();
  const snapshot = isIsolatedLibrary
    ? {
        ...rawSnapshot,
        configuration: Object.freeze({
          ...rawSnapshot.configuration,
          paths: Object.freeze({
            catalog_path: join(lib, ".sciretriever", "catalog.sqlite"),
            artifact_root: join(lib, ".sciretriever", "artifacts"),
          }),
        }),
      }
    : rawSnapshot;
  const credentials = await loadCredentialBundle(sys);
  return {
    systemHome: sys,
    libraryHome: lib,
    isIsolatedLibrary,
    owner,
    rawSnapshot,
    snapshot,
    credentials,
  };
}
