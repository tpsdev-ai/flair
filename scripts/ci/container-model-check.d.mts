export function fetchedModels(input: {
  env: Record<string, string | undefined>;
  startedAt: string | undefined;
  checksums: string;
}): string[];
