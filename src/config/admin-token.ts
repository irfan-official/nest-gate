import { timingSafeEqual } from 'node:crypto';

export function isValidAdminToken(
  provided: string | undefined,
  expected: string,
): boolean {
  if (!expected || !provided) return false;
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  return (
    providedBytes.length === expectedBytes.length &&
    timingSafeEqual(providedBytes, expectedBytes)
  );
}
