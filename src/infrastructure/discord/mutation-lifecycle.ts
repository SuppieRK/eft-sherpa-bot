// The next statement in the same D1 batch must guard on changes()=1.
export function discordReceipt(db: D1Database, id: string, event: string) {
  return db
    .prepare(`INSERT OR IGNORE INTO event_receipts(platform,delivery_id,event_type,received_at)
      VALUES(0,?,?,?)`)
    .bind(id, event, Date.now());
}
