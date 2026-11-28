export function refuseLiveByok(): never {
  // Attestation and post-write ciphertext cannot prove exclusive ownership.
  throw new Error(
    'live BYOK disabled: ownership of shared state cannot be proven; refusing the live suite',
  );
}
