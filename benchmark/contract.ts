export const BENCHMARK_SCALES = [100, 1_000, 10_000, 100_000] as const;
export const BENCHMARK_WARMUPS = 3;
export const BENCHMARK_SAMPLES = 10;
export const QUEUE_PERCENTILES = [10, 50, 90] as const;

export const USER_OPERATION_IDS = [
  "discord.request.form.prefilled",
  "discord.activity.open",
  "discord.activity.take",
  "discord.requests.page",
  "discord.requests.remove",
  "discord.cancel",
  "twitch.activity",
  "twitch.activity.busy",
  "twitch.activity.return",
  "discord.activity.take.all",
  "discord.activity.release.all",
  "discord.request.submit.created",
  "discord.request.submit.already-active",
  "discord.request.submit.exact-replay",
  "discord.queue.p10",
  "discord.queue.p50",
  "discord.queue.p90",
  "discord.link.self",
  "twitch.request.created",
  "twitch.request.already-active",
  "twitch.request.invalid",
  "twitch.request.invalid.expired-receipts",
  "twitch.queue.expired-receipts",
  "scheduled.receipts",
  "twitch.request.exact-replay",
  "twitch.queue.p10",
  "twitch.queue.p50",
  "twitch.queue.p90",

  "twitch.request.concurrent-exact-10",
  "discord.stats.all-time",
  "discord.users.first",
  "discord.users.middle",
  "discord.users.last",
  "discord.users.complete-eft",
  "operator.status",
] as const;

export type UserOperationId = (typeof USER_OPERATION_IDS)[number];

export const FOCUSED_D1_OPERATION_IDS = [
  "discord.activity.open",
  "discord.activity.take",
  "discord.requests.page",
  "discord.requests.remove",
  "discord.cancel",
  "twitch.activity",
  "twitch.activity.busy",
  "twitch.activity.return",
  "discord.activity.take.all",
  "discord.activity.release.all",
  "discord.request.submit.created",
  "discord.request.submit.exact-replay",
  "twitch.request.created",
  "twitch.request.invalid",
  "twitch.request.invalid.expired-receipts",
  "twitch.queue.expired-receipts",
  "scheduled.receipts",
  "twitch.request.exact-replay",
  "discord.queue.p10",
  "discord.queue.p50",
  "discord.queue.p90",
  "twitch.queue.p10",
  "twitch.queue.p50",
  "twitch.queue.p90",

  "operator.status",
] as const satisfies readonly UserOperationId[];

export const BENCHMARK_SCALES_BY_OPERATION: Readonly<
  Partial<Record<UserOperationId, readonly number[]>>
> = {
  "twitch.request.invalid.expired-receipts": [1_000],
  "twitch.queue.expired-receipts": [1_000],
  "scheduled.receipts": [1_000],
  "twitch.request.concurrent-exact-10": [1_000],
};

export const BENCHMARK_SAMPLE_OVERRIDE: Readonly<
  Partial<Record<UserOperationId, { warmups: number; samples: number }>>
> = {
  "twitch.request.concurrent-exact-10": { warmups: 0, samples: 1 },
};

export const BENCHMARK_OPERATION_FAMILIES = [
  "discord:request",
  "discord:queue",
  "activity:open",
  "activity:take",
  "discord:requests-page",
  "activity:chat",
  "activity:return-all",
  "activity:take-all",
  "discord:link-twitch",
  "twitch:request",
  "twitch:queue",
  "maintenance:receipts",
  "twitch:overlap",
  "discord:stats",
  "discord:users-page",
  "discord:users-complete",
  "operator:status",
] as const;

export type BenchmarkOperationFamily = (typeof BENCHMARK_OPERATION_FAMILIES)[number];

export const OPERATION_FAMILY_BY_ID: Readonly<Record<UserOperationId, BenchmarkOperationFamily>> = {
  "discord.request.form.prefilled": "discord:request",
  "discord.request.submit.created": "discord:request",
  "discord.request.submit.already-active": "discord:request",
  "discord.request.submit.exact-replay": "discord:request",
  "discord.queue.p10": "discord:queue",
  "discord.queue.p50": "discord:queue",
  "discord.queue.p90": "discord:queue",
  "discord.activity.open": "activity:open",
  "discord.activity.take": "activity:take",
  "discord.requests.page": "discord:requests-page",
  "discord.requests.remove": "activity:take",
  "discord.cancel": "discord:queue",
  "twitch.activity": "activity:chat",
  "twitch.activity.busy": "activity:chat",
  "twitch.activity.return": "activity:return-all",
  "discord.activity.take.all": "activity:take-all",
  "discord.activity.release.all": "activity:take",
  "discord.link.self": "discord:link-twitch",
  "twitch.request.created": "twitch:request",
  "twitch.request.already-active": "twitch:request",
  "twitch.request.invalid": "twitch:request",
  "twitch.request.invalid.expired-receipts": "twitch:request",
  "twitch.queue.expired-receipts": "twitch:queue",
  "scheduled.receipts": "maintenance:receipts",
  "twitch.request.exact-replay": "twitch:request",
  "twitch.queue.p10": "twitch:queue",
  "twitch.queue.p50": "twitch:queue",
  "twitch.queue.p90": "twitch:queue",

  "twitch.request.concurrent-exact-10": "twitch:overlap",
  "discord.stats.all-time": "discord:stats",
  "discord.users.first": "discord:users-page",
  "discord.users.middle": "discord:users-page",
  "discord.users.last": "discord:users-page",
  "discord.users.complete-eft": "discord:users-complete",
  "operator.status": "operator:status",
};
