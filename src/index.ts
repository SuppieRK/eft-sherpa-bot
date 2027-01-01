import {
  type CommunityConfig,
  communityConfigFromEnvironment,
  validateCommunityConfig,
} from "./config/community";
import { parseGameMode } from "./domain/game-mode";
import { resolveTarkovMap } from "./domain/maps/catalog";
import { recordActivity, sweepActivity } from "./infrastructure/cloudflare/activity";
import {
  D1MvpRepository,
  type TwitchReplyDeliveryClaim,
} from "./infrastructure/cloudflare/d1-mvp-repository";
import { logDiagnostic } from "./infrastructure/cloudflare/diagnostics";
import type { CloudflareEnvironment } from "./infrastructure/cloudflare/environment";
import { requireEnvironmentValue } from "./infrastructure/cloudflare/environment";
import {
  observeScheduledRun,
  observeWorkerRequest,
  type TrackedExecutionContext,
} from "./infrastructure/cloudflare/telemetry";
import {
  activityAction,
  observeViewerCommand,
  refreshAfterRequestChange,
} from "./infrastructure/discord/activity-actions";
import {
  button,
  navigateActivity,
  openActivity,
  publishActivity,
  safeText,
} from "./infrastructure/discord/activity-board";
import {
  DISCORD_EPHEMERAL_MESSAGE_FLAG,
  DISCORD_INTERACTION_RESPONSE_CHANNEL_MESSAGE,
  DISCORD_INTERACTION_RESPONSE_MODAL,
  DISCORD_INTERACTION_RESPONSE_PONG,
  type DiscordApplicationCommandInteraction,
  type DiscordMessageComponentInteraction,
  type ParsedDiscordInteraction,
  parseDiscordInteraction,
  readDiscordInteractionTimestamp,
  verifyDiscordInteractionRequest,
} from "./infrastructure/discord/interactions";
import {
  authorize,
  beginLink,
  DISCORD_LINK_TWITCH_COMMAND,
} from "./infrastructure/discord/link-twitch";
import { discordReceipt } from "./infrastructure/discord/mutation-lifecycle";
import { personalQueue } from "./infrastructure/discord/personal-queue";
import {
  buildDiscordRequestModal,
  buildDiscordRequestReply,
  buildDiscordRequestValidationReply,
  DISCORD_REQUEST_COMMAND,
  DISCORD_REQUEST_MODAL_V2_PREFIX,
  requestModalGameMode,
  validateDiscordRequestModal,
} from "./infrastructure/discord/request-form";
import { reviewRequests } from "./infrastructure/discord/request-management";
import {
  DISCORD_STAFF_STATS_COMMAND,
  renderStaffStatistics,
} from "./infrastructure/discord/staff-insights";
import { transferRequests } from "./infrastructure/discord/transfer";
import {
  parseEventSubChallenge,
  parseTwitchChatMessageEvent,
  verifyTwitchEventSubRequest,
} from "./infrastructure/twitch/eventsub";
import { isTwitchQueueCommand } from "./infrastructure/twitch/public-commands";
import {
  sendTwitchChatMessage,
  TwitchApiError,
  type TwitchAuthorizationHealth,
  validateTwitchAuthorization,
} from "./infrastructure/twitch/twitch-api";
import { renderQueueFacts } from "./presentation/public-responses";

function discordEphemeralMessage(content: string, components?: unknown[]): Response {
  return Response.json({
    type: DISCORD_INTERACTION_RESPONSE_CHANNEL_MESSAGE,
    data: {
      content,
      flags: DISCORD_EPHEMERAL_MESSAGE_FLAG,
      allowed_mentions: { parse: [] },
      ...(components === undefined ? {} : { components }),
    },
  });
}

function discordEphemeralInsights(message: ReturnType<typeof renderStaffStatistics>): Response {
  return Response.json({
    type: DISCORD_INTERACTION_RESPONSE_CHANNEL_MESSAGE,
    data: { ...message, flags: DISCORD_EPHEMERAL_MESSAGE_FLAG },
  });
}

function hasStaffAccess(
  interaction: {
    channelId: string;
    discordUserId: string;
    discordRoleIds: readonly string[];
  },
  communityConfig: CommunityConfig,
): boolean {
  return (
    interaction.channelId === communityConfig.discord.staffChannelId &&
    isStaffMember({
      discordUserId: interaction.discordUserId,
      discordRoleIds: interaction.discordRoleIds,
      streamerDiscordUserId: communityConfig.discord.streamerUserId,
      volunteerRoleId: communityConfig.discord.volunteerRoleId,
    })
  );
}

function staffDenied(): Response {
  return discordEphemeralMessage(
    "Use this command in the staff channel as the streamer or a volunteer sherpa.",
  );
}

function getTwitchAuthorizationRecovery(
  authorization: TwitchAuthorizationHealth,
): { action: "refresh_twitch_app_token"; operatorCommand: "npm run twitch:token" } | undefined {
  if (authorization.ok || !["revoked_or_expired", "wrong_client"].includes(authorization.reason)) {
    return undefined;
  }
  return { action: "refresh_twitch_app_token", operatorCommand: "npm run twitch:token" };
}

type DiscordModalSubmitInteraction = Extract<ParsedDiscordInteraction, { type: "modal_submit" }>;

export interface DiscordInteractionDependencies {
  environment: CloudflareEnvironment;
  communityConfig: CommunityConfig;
  context: TrackedExecutionContext;
  changedAt: Date;
  repository: D1MvpRepository;
}

const fullMessage =
  "You have 10 open requests or more. Use /queue in the request channel to cancel one, or wait for a sherpa to complete one.";
async function bookingPrompt(
  interaction: DiscordApplicationCommandInteraction,
  { repository }: DiscordInteractionDependencies,
) {
  const mode = parseGameMode(interaction.options.mode ?? "");
  if (!mode) return discordEphemeralMessage("Select PvE, PvP, or PvP Seasonal, then try again.");
  const form = await repository.bookingForm(interaction.discordUserId);
  if (form?.full) return discordEphemeralMessage(fullMessage);
  return Response.json({
    type: DISCORD_INTERACTION_RESPONSE_MODAL,
    data: buildDiscordRequestModal(mode, form?.name ? { inGameName: form.name } : undefined),
  });
}
async function linkedAccount(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  deps: DiscordInteractionDependencies,
  profile: { id: string; login: string },
) {
  const db = deps.environment.DB;
  const actor = interaction.discordUserId;
  const key = `link:disconnect:${profile.id}`;
  const control = interaction.type === "message_component" ? interaction.customId : "";
  if (control === `${key}:confirm`) {
    const [, result] = await db.batch([
      discordReceipt(db, interaction.interactionId, "unlink"),
      db
        .prepare(
          "UPDATE users SET twitch_user_id=NULL,twitch_login=NULL WHERE changes()=1 AND discord_user_id=? AND twitch_user_id=?",
        )
        .bind(actor, profile.id),
      db
        .prepare("DELETE FROM twitch_link_attempts WHERE changes()=1 AND discord_user_id=?")
        .bind(actor),
    ]);
    if (result?.meta.changes) refreshAfterRequestChange(deps);
    return discordEphemeralMessage(
      result?.meta.changes
        ? "Twitch disconnected. Use /link-twitch to connect again."
        : "Use /link-twitch to check your account.",
    );
  }
  const confirm = control === key;
  return discordEphemeralMessage(
    `Connected to **${safeText(profile.login, 55)}**.${confirm ? " Disconnect Twitch? Your requests will stay open." : ""}`,
    [
      {
        type: 1,
        components: [
          button(confirm ? "Confirm" : "Disconnect", confirm ? `${key}:confirm` : key, false, 4),
        ],
      },
    ],
  );
}
async function linkPrompt(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  deps: DiscordInteractionDependencies,
) {
  const { environment } = deps;
  const db = environment.DB;
  const actor = interaction.discordUserId;
  const profile = await db
    .prepare("SELECT twitch_user_id id,twitch_login login FROM users WHERE discord_user_id=?")
    .bind(actor)
    .first<{ id: string | null; login: string | null }>();
  if (!profile) return discordEphemeralMessage("Book with /request first. Twitch is optional.");
  if (profile.id && profile.login)
    return linkedAccount(interaction, deps, { id: profile.id, login: profile.login });
  if (interaction.type === "message_component" && interaction.customId !== "link:start")
    return discordEphemeralMessage("Use /link-twitch to check your account.");
  const url = await beginLink(environment, actor, interaction.interactionId);
  return url
    ? discordEphemeralMessage("Verify Discord and Twitch. This link expires in 10 minutes.", [
        { type: 1, components: [{ type: 2, style: 5, label: "Connect Twitch", url }] },
      ])
    : discordEphemeralMessage("Account linking is unavailable. Try again later.");
}
function help(
  interaction: DiscordApplicationCommandInteraction,
  deps: DiscordInteractionDependencies,
) {
  observeViewerCommand(interaction.discordUserId, deps);
  const staff = hasStaffAccess(interaction, deps.communityConfig);
  return discordEphemeralMessage(`## How to get help
Use /request, select a mode and give your EFT name, map and goal. Stay active in Discord or linked Twitch chat. Sherpas see requests from people active in the last hour.
## Discord commands
/request · Book up to 10 open requests, including repeat runs.
/queue · See your requests and sherpa. Cancel in <#${deps.communityConfig.discord.requestChannelId}>.
/link-twitch · Connect or disconnect Twitch. This is optional.
/help · Show this guide.
## Twitch
!queue · Check linked requests in chat.${staff ? "\n## Staff\n/activity · Take and manage requests.\n/requests · Review all open requests.\n/stats · See totals.\n/transfer · Move request history between Discord accounts." : ""}`);
}

async function handleDiscordApplicationCommand(
  interaction: DiscordApplicationCommandInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  switch (interaction.commandName) {
    case "help":
      return help(interaction, dependencies);
    case DISCORD_REQUEST_COMMAND:
      return bookingPrompt(interaction, dependencies);
    case DISCORD_LINK_TWITCH_COMMAND:
      return linkPrompt(interaction, dependencies);
    case "queue":
      return personalQueue(interaction, dependencies);
  }
  if (!hasStaffAccess(interaction, dependencies.communityConfig)) return staffDenied();
  switch (interaction.commandName) {
    case "transfer":
      return transferRequests(interaction, dependencies);
    case DISCORD_STAFF_STATS_COMMAND:
      return discordEphemeralInsights(
        renderStaffStatistics(await dependencies.repository.getStaffStatistics()),
      );
    case "requests":
      return reviewRequests(interaction, dependencies);
    case "activity":
      dependencies.context.waitUntilTask("discord.activity", (environment) =>
        openActivity(environment, dependencies.communityConfig, interaction),
      );
      return Response.json({ type: 5, data: { flags: 64 } });
    default:
      return new Response("Unsupported application command", { status: 400 });
  }
}

async function staffListAction(
  interaction: DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  if (!hasStaffAccess(interaction, dependencies.communityConfig)) return staffDenied();
  const nav = /^activity:(prev|next|refresh):([012]):(\d+)$/.exec(interaction.customId);
  if (nav) {
    const changed = await navigateActivity(
      dependencies.environment.DB,
      nav[1] ?? "",
      Number(nav[2]),
      Number(nav[3]),
      interaction.messageId ?? "",
      interaction.interactionId,
    );
    dependencies.context.waitUntilTask("discord.activity", (environment) =>
      publishActivity(environment, dependencies.communityConfig),
    );
    return changed
      ? Response.json({ type: 6 })
      : discordEphemeralMessage("The board changed. Use its current controls.");
  }
  return interaction.customId.startsWith("requests:")
    ? reviewRequests(interaction, dependencies)
    : activityAction(interaction, dependencies);
}

async function handleDiscordMessageComponent(
  interaction: DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  if (interaction.customId.startsWith("transfer:"))
    return hasStaffAccess(interaction, dependencies.communityConfig)
      ? transferRequests(interaction, dependencies)
      : staffDenied();
  if (interaction.customId.startsWith("link:")) return linkPrompt(interaction, dependencies);
  if (interaction.customId.startsWith("queue:")) return personalQueue(interaction, dependencies);
  if (
    interaction.customId.startsWith("requests:") ||
    interaction.customId.startsWith("activity:")
  ) {
    return staffListAction(interaction, dependencies);
  }
  if (/^(board|raid):/.test(interaction.customId))
    return discordEphemeralMessage("The raid board was retired. Use /activity.");
  return new Response("Unsupported component", { status: 400 });
}

async function handleDiscordRequestModal(
  interaction: DiscordModalSubmitInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const { communityConfig, context, changedAt, repository } = dependencies;
  const gameMode = requestModalGameMode(interaction.customId);
  if (gameMode === undefined) {
    if (interaction.customId.startsWith(DISCORD_REQUEST_MODAL_V2_PREFIX)) {
      return discordEphemeralMessage("Select a valid game mode and open `/request` again.");
    }
    return new Response("Unsupported modal", { status: 400 });
  }
  const validation = validateDiscordRequestModal(interaction.values, gameMode);
  if (!validation.valid) {
    return discordEphemeralMessage(buildDiscordRequestValidationReply(validation));
  }
  const created = await repository.createRequest({
    sourceDeliveryId: interaction.interactionId,
    discordUserId: interaction.discordUserId,
    ...(interaction.discordDisplayName === undefined
      ? {}
      : { discordDisplayName: interaction.discordDisplayName }),
    ...validation.value,
    observedAt: changedAt,
  });
  if (created.outcome === "full") return discordEphemeralMessage(fullMessage);
  if (created.outcome === "duplicate_delivery")
    return discordEphemeralMessage("Already received. Use /queue to check your requests.");
  context.waitUntilTask("discord.activity", (background) =>
    publishActivity(background, communityConfig),
  );
  const mapName = resolveTarkovMap(validation.value.mapId)?.name ?? validation.value.mapId;
  return discordEphemeralMessage(
    buildDiscordRequestReply(validation.value.gameMode, mapName, validation.value.inGameName) +
      (created.prompt
        ? "\nWatching on Twitch? Connect so chat counts as activity and !queue shows your requests. You can also connect later with /link-twitch."
        : ""),
    created.prompt
      ? [{ type: 1, components: [button("Connect Twitch", "link:start", false, 1)] }]
      : undefined,
  );
}

async function handleDiscordInteraction(
  request: Request,
  environment: CloudflareEnvironment,
  communityConfig: CommunityConfig,
  context: TrackedExecutionContext,
): Promise<Response> {
  const rawBody = await request.text();
  const verified = await verifyDiscordInteractionRequest(
    request.headers,
    rawBody,
    communityConfig.discord.publicKey,
    new Date(),
  );
  if (!verified) return new Response("Invalid request signature", { status: 401 });
  const parsedBody = parseJsonBody(rawBody);
  if (!parsedBody.ok) return new Response("Invalid JSON", { status: 400 });
  const interaction = parseDiscordInteraction(parsedBody.payload);
  if (interaction === undefined) {
    return new Response("Unsupported interaction", { status: 400 });
  }
  if (interaction.type === "ping") {
    return Response.json({ type: DISCORD_INTERACTION_RESPONSE_PONG });
  }
  if (
    interaction.applicationId !== communityConfig.discord.applicationId ||
    interaction.guildId !== communityConfig.discord.guildId
  ) {
    return new Response("Unexpected Discord community", { status: 403 });
  }
  const dependencies: DiscordInteractionDependencies = {
    environment,
    communityConfig,
    context,
    changedAt: readDiscordInteractionTimestamp(request.headers),
    repository: new D1MvpRepository(environment.DB),
  };
  if (interaction.type === "application_command") {
    return handleDiscordApplicationCommand(interaction, dependencies);
  }
  if (interaction.type === "message_component") {
    return handleDiscordMessageComponent(interaction, dependencies);
  }
  return handleDiscordRequestModal(interaction, dependencies);
}

type VerifiedEventSubHeaders = Extract<
  Awaited<ReturnType<typeof verifyTwitchEventSubRequest>>,
  { ok: true }
>["headers"];
type TwitchChatEvent = NonNullable<ReturnType<typeof parseTwitchChatMessageEvent>>;

function parseJsonBody(rawBody: string): { ok: true; payload: unknown } | { ok: false } {
  try {
    return { ok: true, payload: JSON.parse(rawBody) };
  } catch {
    return { ok: false };
  }
}

function eventSubControlResponse(
  headers: VerifiedEventSubHeaders,
  payload: unknown,
): Response | undefined {
  if (headers.messageType === "webhook_callback_verification") {
    const challenge = parseEventSubChallenge(payload);
    if (challenge === undefined) return new Response("Missing challenge", { status: 400 });
    return new Response(challenge, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (headers.messageType === "revocation") {
    logDiagnostic("warn", "twitch_eventsub_revoked", {
      subscriptionType: headers.subscriptionType ?? "unknown",
    });
    return new Response(null, { status: 204 });
  }
  if (
    headers.messageType !== "notification" ||
    headers.subscriptionType !== "channel.chat.message"
  ) {
    return new Response(null, { status: 204 });
  }
  return undefined;
}

function acceptedTwitchChatEvent(
  payload: unknown,
  broadcasterUserId: string,
): TwitchChatEvent | Response {
  const event = parseTwitchChatMessageEvent(payload);
  if (event === undefined) {
    return new Response("Invalid channel.chat.message payload", { status: 400 });
  }
  if (event.broadcasterUserId !== broadcasterUserId) {
    return new Response("Unexpected broadcaster", { status: 403 });
  }
  return event;
}

async function deliverTwitchReply(input: {
  environment: CloudflareEnvironment;
  communityConfig: CommunityConfig;
  repository: D1MvpRepository;
  deliveryId: string;
  delivery: TwitchReplyDeliveryClaim;
}): Promise<void> {
  let messageId: string;
  try {
    messageId = await sendTwitchChatMessage(
      input.environment,
      {
        clientId: input.communityConfig.twitch.clientId,
        botUserId: input.communityConfig.twitch.botUserId,
      },
      {
        broadcasterId: input.communityConfig.twitch.broadcasterUserId,
        message: input.delivery.receipt.replyText,
        ...(input.delivery.receipt.replyToMessageId === undefined
          ? {}
          : { replyParentMessageId: input.delivery.receipt.replyToMessageId }),
      },
    );
  } catch (error) {
    const errorCode = error instanceof TwitchApiError ? error.code : "unexpected_error";
    if (error instanceof TwitchApiError) {
      await input.repository
        .markTwitchReplyFailed(input.deliveryId, input.delivery.sendToken, errorCode)
        .catch(() => {
          logDiagnostic("error", "twitch_reply_failure_state_failed", { errorCode });
        });
      logDiagnostic("error", "twitch_reply_failed", { errorCode });
    } else {
      await input.repository
        .markTwitchReplyAmbiguous(input.deliveryId, input.delivery.sendToken, errorCode)
        .catch(() => {
          logDiagnostic("error", "twitch_reply_ambiguous_state_failed", { errorCode });
        });
      logDiagnostic("error", "twitch_reply_ambiguous", { errorCode });
    }
    return;
  }
  try {
    await input.repository.markTwitchReplySent(
      input.deliveryId,
      input.delivery.sendToken,
      messageId,
    );
  } catch {
    logDiagnostic("error", "twitch_reply_ack_failed", { errorCode: "d1_ack_failed" });
  }
}

async function handleExistingTwitchReceipt(input: {
  deliveryId: string;
  receipt: TwitchReplyDeliveryClaim["receipt"];
  repository: D1MvpRepository;
  context: TrackedExecutionContext;
  communityConfig: CommunityConfig;
}): Promise<Response> {
  if (input.receipt.replyStatus === "sent" || input.receipt.sendClaimed) {
    return new Response(null, { status: 204 });
  }
  const delivery = await input.repository.claimTwitchReplyDelivery(input.deliveryId);
  if (delivery !== undefined) {
    input.context.waitUntilTask("twitch.reply_retry", async (backgroundEnvironment) => {
      await deliverTwitchReply({
        environment: backgroundEnvironment,
        communityConfig: input.communityConfig,
        repository: new D1MvpRepository(backgroundEnvironment.DB),
        deliveryId: input.deliveryId,
        delivery,
      });
    });
  }
  return new Response(null, { status: 204 });
}

async function buildTwitchQueueReply(input: {
  chatterUserId: string;
  deliveryId: string;
  repository: D1MvpRepository;
  claimToken: string;
}): Promise<string> {
  try {
    return renderQueueFacts(
      await input.repository.getQueueFacts({ platform: "twitch", userId: input.chatterUserId }),
      "twitch",
    );
  } catch (error) {
    await input.repository.releaseTwitchCommand(input.deliveryId, input.claimToken);
    throw error;
  }
}

async function handleTwitchEventSub(
  request: Request,
  environment: CloudflareEnvironment,
  communityConfig: CommunityConfig,
  context: TrackedExecutionContext,
  replyToMessage = true,
): Promise<Response> {
  const rawBody = await request.text();
  const verification = await verifyTwitchEventSubRequest(
    request.headers,
    rawBody,
    requireEnvironmentValue(environment, "TWITCH_EVENTSUB_SECRET"),
    new Date(),
  );
  if (!verification.ok) {
    return new Response("Rejected EventSub delivery", {
      status: verification.reason === "missing_headers" ? 400 : 403,
    });
  }
  const parsedBody = parseJsonBody(rawBody);
  if (!parsedBody.ok) {
    return new Response("Invalid JSON", { status: 400 });
  }
  const controlResponse = eventSubControlResponse(verification.headers, parsedBody.payload);
  if (controlResponse !== undefined) return controlResponse;
  const acceptedEvent = acceptedTwitchChatEvent(
    parsedBody.payload,
    communityConfig.twitch.broadcasterUserId,
  );
  if (acceptedEvent instanceof Response) return acceptedEvent;
  const event = acceptedEvent;
  if (event.chatterUserId === communityConfig.twitch.botUserId)
    return new Response(null, { status: 204 });
  if (!isTwitchQueueCommand(event.text)) {
    context.waitUntilTask("twitch.activity", async ({ DB }) => {
      await recordActivity(
        DB,
        1,
        new Map([[event.chatterUserId, Date.parse(verification.headers.messageTimestamp)]]),
        event.chatterUserLogin,
      );
    });
    return new Response(null, { status: 204 });
  }
  const observedAt = new Date(verification.headers.messageTimestamp);
  const repository = new D1MvpRepository(environment.DB);
  const commandClaim = await repository.claimTwitchCommand({
    deliveryId: verification.headers.messageId,
    eventType: "command:queue",
    receivedAt: observedAt,
    claimedAt: new Date(),
  });
  if (commandClaim.outcome === "processing") return new Response(null, { status: 204 });
  if (commandClaim.outcome === "ready") {
    return handleExistingTwitchReceipt({
      deliveryId: verification.headers.messageId,
      receipt: commandClaim.receipt,
      repository,
      context,
      communityConfig,
    });
  }
  const replyText = await buildTwitchQueueReply({
    chatterUserId: event.chatterUserId,
    deliveryId: verification.headers.messageId,
    repository,
    claimToken: commandClaim.claimToken,
  });
  context.waitUntilTask("twitch.activity", ({ DB }) =>
    recordActivity(
      DB,
      1,
      new Map([[event.chatterUserId, observedAt.getTime()]]),
      event.chatterUserLogin,
    ),
  );
  const delivery = await repository.completeTwitchCommand({
    deliveryId: verification.headers.messageId,
    claimToken: commandClaim.claimToken,
    replyText,
    ...(replyToMessage ? { replyToMessageId: event.messageId } : {}),
  });
  context.waitUntilTask("twitch.reply_delivery", async (backgroundEnvironment) => {
    await deliverTwitchReply({
      environment: backgroundEnvironment,
      communityConfig,
      repository: new D1MvpRepository(backgroundEnvironment.DB),
      deliveryId: verification.headers.messageId,
      delivery,
    });
  });
  return new Response(null, { status: 204 });
}

function hasDiagnosticsAccess(request: Request, environment: CloudflareEnvironment): boolean {
  const expected = `Bearer ${requireEnvironmentValue(environment, "SPIKE_DIAGNOSTICS_TOKEN")}`;
  const actual = request.headers.get("Authorization") ?? "";
  if (expected.length !== actual.length) {
    return false;
  }
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= (expected.codePointAt(index) ?? 0) ^ (actual.codePointAt(index) ?? 0);
  }
  return mismatch === 0;
}

type WorkerRoute = "health" | "twitch" | "discord" | "status";

function workerRoute(request: Request, url: URL): WorkerRoute | undefined {
  if (request.method === "GET" && url.pathname === "/health") return "health";
  if (request.method === "POST" && url.pathname === "/webhooks/twitch/eventsub") return "twitch";
  if (request.method === "POST" && url.pathname === "/webhooks/discord/interactions") {
    return "discord";
  }
  if (request.method === "GET" && url.pathname === "/internal/status") return "status";
  return undefined;
}

async function handleInternalStatus(
  environment: CloudflareEnvironment,
  communityConfig: CommunityConfig,
): Promise<Response> {
  const [authorization, database] = await Promise.all([
    validateTwitchAuthorization(environment, {
      clientId: communityConfig.twitch.clientId,
      botUserId: communityConfig.twitch.botUserId,
    }),
    new D1MvpRepository(environment.DB).getDiagnostics(),
  ]);
  const recovery = getTwitchAuthorizationRecovery(authorization);
  return Response.json({
    authorization,
    database,
    maintenance: environment.MAINTENANCE === "1",
    commit: environment.DEPLOYMENT_COMMIT,
    versionId: environment.WORKER_VERSION?.id,
    ...(recovery === undefined ? {} : { recovery }),
  });
}

async function handleConfiguredWorkerRequest(input: {
  route: Exclude<WorkerRoute, "health">;
  request: Request;
  environment: CloudflareEnvironment;
  communityConfig: CommunityConfig;
  context: TrackedExecutionContext;
}): Promise<Response> {
  if (input.route === "twitch") {
    return handleTwitchEventSub(
      input.request,
      input.environment,
      input.communityConfig,
      input.context,
    );
  }
  if (input.route === "discord") {
    return handleDiscordInteraction(
      input.request,
      input.environment,
      input.communityConfig,
      input.context,
    );
  }
  if (!hasDiagnosticsAccess(input.request, input.environment)) {
    return new Response("Not found", { status: 404 });
  }
  return handleInternalStatus(input.environment, input.communityConfig);
}

async function handleWorkerRequest(input: {
  request: Request;
  environment: CloudflareEnvironment;
  context: TrackedExecutionContext;
  communityConfigOverride?: CommunityConfig;
}): Promise<Response> {
  const communityConfig =
    input.communityConfigOverride ?? communityConfigFromEnvironment(input.environment);
  if (
    input.environment.MAINTENANCE === "1" &&
    !["health", "status"].includes(workerRoute(input.request, new URL(input.request.url)) ?? "")
  )
    return new Response("Upgrade in progress. Try again shortly.", {
      status: 503,
      headers: { "retry-after": "60" },
    });
  const configurationErrors = validateCommunityConfig(communityConfig);
  if (input.request.method === "GET" && new URL(input.request.url).pathname.startsWith("/oauth/")) {
    const response = await authorize(input.request, input.environment, communityConfig);
    if (response.status === 200)
      input.context.waitUntilTask("discord.account_link", (environment) =>
        publishActivity(environment, communityConfig),
      );
    return response;
  }
  const route = workerRoute(input.request, new URL(input.request.url));
  if (route === "health") {
    return Response.json({
      status: "ok",
      environment: input.environment.APP_ENV,
      configuration: configurationErrors.length === 0 ? "ready" : "incomplete",
    });
  }
  if (route === undefined) return new Response("Not found", { status: 404 });
  if (configurationErrors.length > 0) {
    return new Response("Community configuration is incomplete", { status: 503 });
  }
  return handleConfiguredWorkerRequest({
    route,
    request: input.request,
    environment: input.environment,
    communityConfig,
    context: input.context,
  });
}

export function createWorker(communityConfigOverride?: CommunityConfig) {
  return {
    async scheduled(
      { scheduledTime }: Pick<ScheduledController, "scheduledTime">,
      environment: CloudflareEnvironment,
    ) {
      if (environment.MAINTENANCE === "1") return;
      const config = communityConfigOverride ?? communityConfigFromEnvironment(environment);
      await observeScheduledRun(environment, async (measured) => {
        await new D1MvpRepository(measured.DB)
          .maintainExpiredReceipts(new Date(scheduledTime))
          .catch(() => logDiagnostic("warn", "receipt_cleanup_failed"));
        await sweepActivity(measured, scheduledTime, config.discord.guildId);
        await publishActivity(measured, config);
      });
    },
    async fetch(
      request: Request,
      environment: CloudflareEnvironment,
      context: ExecutionContext,
    ): Promise<Response> {
      return observeWorkerRequest(request, environment, context, async (measured, tracked) => {
        return handleWorkerRequest({
          request,
          environment: measured,
          context: tracked,
          ...(communityConfigOverride === undefined ? {} : { communityConfigOverride }),
        });
      });
    },
  } satisfies ExportedHandler<CloudflareEnvironment>;
}

export default createWorker();

function isStaffMember(input: {
  discordUserId: string;
  discordRoleIds: readonly string[];
  streamerDiscordUserId: string;
  volunteerRoleId: string;
}): boolean {
  return (
    input.discordUserId === input.streamerDiscordUserId ||
    input.discordRoleIds.includes(input.volunteerRoleId)
  );
}
