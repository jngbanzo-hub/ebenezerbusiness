// Only a digest and the opaque request UUID survive a reload. No expense text.
export async function reserveExpense(
  actor: string, fingerprint: string, createId: () => string,
  storage: Storage = localStorage, locks: LockManager = navigator.locks
) {
  const bytes = new TextEncoder().encode(JSON.stringify([actor, fingerprint]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const key = "eeb:expense:v1:" + Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
  if (!locks) throw new Error("Protection multi-onglets indisponible. Aucun envoi.");
  return locks.request(key, () => {
    const previous = storage.getItem(key);
    const requestId = previous ?? createId();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))
      throw new Error("Référence locale invalide. Vérification Admin nécessaire.");
    if (previous === null) storage.setItem(key, requestId);
    if (storage.getItem(key) !== requestId) throw new Error("Référence non conservée. Aucun envoi.");
    return {
      requestId,
      confirm: (returnedId: unknown) => locks.request(key, () => {
        if (returnedId !== requestId) throw new Error("Réponse non concordante. Ne recréez pas la dépense.");
        if (storage.getItem(key) === requestId) storage.removeItem(key);
      })
    };
  });
}
