export const DEFAULT_CITATION_RESULT_LIMIT = 200;

export function citationDiscoveryInput(
  args: Record<string, unknown>,
): Record<string, unknown> {
  return {
    kind: "citation",
    ...args,
    direction: args.direction ?? "both",
    result_limit:
      args.result_limit === undefined
        ? DEFAULT_CITATION_RESULT_LIMIT
        : args.result_limit,
  };
}

export function topicDiscoveryInput(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const providers = args.providers as
    | { provider_name: string; scan_limit: number }[]
    | undefined;
  return {
    kind: "topic",
    query: args.query as string,
    year_from: (args.year_from as number | null | undefined) ?? null,
    year_to: (args.year_to as number | null | undefined) ?? null,
    ...(args.scan_limit === undefined ? {} : { scan_limit: args.scan_limit }),
    ...(providers === undefined
      ? {}
      : {
          providers: providers.map((p) => ({
            source: p.provider_name,
            scan_limit: p.scan_limit,
          })),
        }),
  };
}
