import { resolve } from "node:path";
import {
  LayeredConfigurationOwner,
  synthesizeTwoLayerConfiguration,
  type InternalSharedModelInfo,
} from "./account-layer.js";
import { loadCredentialBundle, type CredentialBundle } from "./credentials.js";
import type { OrdinaryConfiguration } from "./index.js";
import {
  SYSTEM_SERVICES_SOURCE,
  TypeScriptConfigurationOwner,
  type ConfigurationServicesSource,
  type ModelAssignmentEntry,
  type ParsingAssignmentState,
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
  readonly systemConfiguration: OrdinaryConfiguration;
  readonly systemCredentials: CredentialBundle;
  readonly services: ConfigurationServicesSource;
  readonly assignments?: readonly ModelAssignmentEntry[];
  readonly parsing?: ParsingAssignmentState;
  readonly internalToSharedModels?: ReadonlyMap<
    string,
    InternalSharedModelInfo
  >;
}

export function createLibraryConfigurationOwner(
  systemHome: string,
  libraryHome: string,
  role?: "admin" | "member",
): TypeScriptConfigurationOwner {
  const sys = resolve(systemHome);
  const lib = resolve(libraryHome);
  if (lib === sys || role === "admin")
    return new TypeScriptConfigurationOwner(sys);
  return new LayeredConfigurationOwner(sys, lib);
}

/**
 * Load system-layer configuration and credentials while isolating catalog/artifact
 * paths and synthesizing any account-layer overrides (ADR 0082 / spec §§2, 9.5, 10)
 * for isolated account libraries.
 * Shared by portal library workers, CLI `--account`, and stdio MCP `--account`.
 * Never writes member paths or member services back to system `config.toml`.
 */
export async function loadAccountLibraryContext(
  systemHome: string,
  libraryHome: string,
  options: {
    readonly ensureAdminStoragePaths?: boolean;
    readonly role?: "admin" | "member";
  } = {},
): Promise<AccountLibraryContext> {
  const sys = resolve(systemHome);
  const lib = resolve(libraryHome);
  const isIsolatedLibrary = lib !== sys;
  const systemOwner = new TypeScriptConfigurationOwner(sys);
  const rawSnapshot =
    !isIsolatedLibrary && options.ensureAdminStoragePaths
      ? await systemOwner.ensureStoragePaths()
      : await systemOwner.read();
  const systemCredentials = await loadCredentialBundle(sys);

  if (!isIsolatedLibrary) {
    return {
      systemHome: sys,
      libraryHome: lib,
      isIsolatedLibrary: false,
      owner: systemOwner,
      rawSnapshot,
      snapshot: {
        ...rawSnapshot,
        services: SYSTEM_SERVICES_SOURCE,
      },
      credentials: systemCredentials,
      systemConfiguration: rawSnapshot.configuration,
      systemCredentials,
      services: SYSTEM_SERVICES_SOURCE,
    };
  }

  const synthesized = await synthesizeTwoLayerConfiguration({
    systemConfiguration: rawSnapshot.configuration,
    systemRevision: rawSnapshot.revision,
    systemCredentials,
    accountHome: lib,
  });
  const owner =
    options.role === "admin"
      ? systemOwner
      : new LayeredConfigurationOwner(sys, lib);
  const snapshot: TypeScriptConfigurationSnapshot = {
    revision: synthesized.revision,
    configuration: synthesized.configuration,
    services: synthesized.services,
    assignments: synthesized.assignments,
    parsing: synthesized.parsing,
  };
  return {
    systemHome: sys,
    libraryHome: lib,
    isIsolatedLibrary: true,
    owner,
    rawSnapshot,
    snapshot,
    credentials: synthesized.credentials,
    systemConfiguration: rawSnapshot.configuration,
    systemCredentials,
    services: synthesized.services,
    assignments: synthesized.assignments,
    parsing: synthesized.parsing,
    internalToSharedModels: synthesized.internalToSharedModels,
  };
}
