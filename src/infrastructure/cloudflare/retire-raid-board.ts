import { ACTIVITY_WINDOW_MS } from "./activity";
// DELETE_AFTER_RETIREMENT (#67) — remove this module, its route and deployment
// step together as soon as the last installation has released its old groups.
export async function retireRaidBoard(db: D1Database, now: number) {
  // The pending rows themselves are the retry guard. No marker or schema change.
  const pending = `EXISTS(SELECT 1 FROM raid_groups WHERE state IN (0,1))
    OR EXISTS(SELECT 1 FROM raid_group_members WHERE state=0)
    OR EXISTS(SELECT 1 FROM help_requests WHERE state=0)`;
  if (!(await db.prepare(`SELECT ${pending} AS pending`).first("pending"))) return false;
  await db.batch([
    db.prepare(`UPDATE activity_board_messages SET version=version+1,anchor_map=NULL,
      anchor_time=NULL,anchor_id=NULL,direction=1
      WHERE version>0 AND (${pending})`),
    db.prepare("UPDATE raid_group_members SET state=2,updated_at=? WHERE state=0").bind(now),
    db
      .prepare(`UPDATE raid_groups SET state=3,outcome=1,staff_message_id=NULL,manual_order=0,
      completed_at=?1,updated_at=?1 WHERE state IN (0,1)`)
      .bind(now),
    // Keep active Manage panels and their hidden siblings intact. The
    // existing triggers maintain totals for each changed booking.
    db
      .prepare(`UPDATE help_requests SET state=1,action_revision=coalesce(action_revision,0)+1,
      (protected,board_visible)=(SELECT blocked,
        iif(taken_by_discord_user_id IS NOT NULL OR (blocked IS NULL AND latest>?),1,NULL)
        FROM request_eligibility e WHERE e.id=help_requests.id)
      WHERE state IN (0,1) AND (state=0 OR (protected=1 AND taken_by_discord_user_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM individually_busy WHERE request_id=help_requests.id)))`)
      .bind(now - ACTIVITY_WINDOW_MS),
  ]);
  return true;
}
