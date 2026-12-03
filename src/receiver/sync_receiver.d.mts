export function enforceNodeVersion(
  version: string,
  options?: { write?: (message: string) => void; exit?: (code: number) => void }
): boolean;
