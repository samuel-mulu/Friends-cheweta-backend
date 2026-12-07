import { createHash } from 'node:crypto';

/** Hash the entire authenticated command, independent of object key order. */
export function commandFingerprint(command: unknown): string {
  const canonical = JSON.stringify(command, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Older Redis receipts contain the serialized command rather than its digest. */
export function normalizeCommandFingerprint(fingerprint: string): string {
  return fingerprint.startsWith('{') ? commandFingerprint(JSON.parse(fingerprint)) : fingerprint;
}
