import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach } from "vitest";

type TestEnvironment = typeof env & {
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};

beforeEach(async () => {
  const testEnvironment = env as TestEnvironment;
  await applyD1Migrations(testEnvironment.DB, testEnvironment.TEST_MIGRATIONS);
  await testEnvironment.DB.batch([
    testEnvironment.DB.prepare(
      "UPDATE activity_board_messages SET message_id=NULL,version=0,rendered=0,rendered_at=0,activity_pending=0,anchor_map=NULL,anchor_time=NULL,anchor_id=NULL,direction=1,lease_token=NULL,lease_until=NULL",
    ),
    testEnvironment.DB.prepare("DELETE FROM twitch_link_attempts"),
    testEnvironment.DB.prepare("DELETE FROM help_requests"),
    testEnvironment.DB.prepare("DELETE FROM users"),
    testEnvironment.DB.prepare("DELETE FROM community_state"),
    testEnvironment.DB.prepare("DELETE FROM event_receipts"),
    testEnvironment.DB.prepare("DELETE FROM sqlite_sequence WHERE name='help_requests'"),
  ]);
});
