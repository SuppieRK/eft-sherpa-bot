import type { D1MvpRepository } from "../cloudflare/d1-mvp-repository";

export async function executeDiscordMutation<T>(
  input: {
    repository: D1MvpRepository;
    changedAt: Date;
    deliveryId: string;
    eventType: string;
  },
  action: () => Promise<T>,
): Promise<{ outcome: "duplicate" } | { outcome: "completed"; value: T }> {
  const { repository, deliveryId, changedAt } = input;
  const token = await repository.claimDiscordMutation(
    deliveryId,
    input.eventType,
    changedAt,
    new Date(),
  );
  if (token === undefined) return { outcome: "duplicate" };

  let value: T;
  try {
    value = await action();
  } catch (error) {
    await repository.releaseDiscordMutation(deliveryId, token);
    throw error;
  }

  // The action succeeded. A completion error must leave its claim pending until lease expiry.
  await repository.completeDiscordMutation(deliveryId, token);
  return { outcome: "completed", value };
}

// For single-statement mutations only. The next statement in the same D1 batch must guard on changes()=1.
export function discordReceipt(db: D1Database, id: string, event: string) {
  return db
    .prepare(`INSERT OR IGNORE INTO event_receipts(platform,delivery_id,event_type,received_at,discord_mutation_status)
      VALUES(0,?,?,?,1)`)
    .bind(id, event, Date.now());
}
