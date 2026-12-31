// The disposable host advertises ten seats and no machine or provider pressure.
// Each test can replace these readings to exercise a degraded host.
export function clearCapacity(catalog, observedAt = Date.now()) {
  return {
    observedAt, projectLimit: 10,
    machine: { pressure: { cpu: "none", memory: "none", io: "none", disk: "none" } },
    providers: Object.fromEntries(catalog.providers.map((p) => [p.providerInstanceId, { available: true }])),
  };
}
