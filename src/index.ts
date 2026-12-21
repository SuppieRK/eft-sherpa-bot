import {
  type CommunityConfig,
  communityConfigFromEnvironment,
  validateCommunityConfig,
} from "./config/community";
import { formatModeMap, parseGameMode } from "./domain/game-mode";
import { resolveTarkovMap } from "./domain/maps/catalog";
import { DiscordIdentityConflictError, isTwitchIdentityConflict } from "./domain/sherpa-repository";
import { isStaffBoardMember } from "./domain/staff-board";
import { twitchName } from "./domain/user-identity";
import { recordActivity, sweepActivity } from "./infrastructure/cloudflare/activity";
import {
  D1MvpRepository,
  type TwitchReplyDeliveryClaim,
} from "./infrastructure/cloudflare/d1-mvp-repository";
import { logDiagnostic } from "./infrastructure/cloudflare/diagnostics";
import type { CloudflareEnvironment } from "./infrastructure/cloudflare/environment";
import { requireEnvironmentValue } from "./infrastructure/cloudflare/environment";
import {
  observeWorkerRequest,
  type TrackedExecutionContext,
} from "./infrastructure/cloudflare/telemetry";
import {
  activityAction,
  observeViewerCommand,
  withdrawRequest,
} from "./infrastructure/discord/activity-actions";
import {
  navigateActivity,
  openActivity,
  publishActivity,
} from "./infrastructure/discord/activity-board";
import {
  DISCORD_EPHEMERAL_MESSAGE_FLAG,
  DISCORD_INTERACTION_RESPONSE_CHANNEL_MESSAGE,
  DISCORD_INTERACTION_RESPONSE_MODAL,
  DISCORD_INTERACTION_RESPONSE_PONG,
  DISCORD_INTERACTION_RESPONSE_UPDATE_MESSAGE,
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
  verifiedProfile,
} from "./infrastructure/discord/link-twitch";
import {
  discordReceipt,
  executeDiscordMutation,
} from "./infrastructure/discord/mutation-lifecycle";
import { synchronizeCanonicalBoard } from "./infrastructure/discord/raid-messages";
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
  DISCORD_STAFF_BOARD_COMMAND,
  parseRaidMessageAction,
  parseStaffBoardAction,
} from "./infrastructure/discord/staff-board";
import {
  handleDiscordStaffBoardComponent,
  openDiscordStaffBoard,
} from "./infrastructure/discord/staff-board-handler";
import {
  buildEftNameModal,
  DISCORD_STAFF_STATS_COMMAND,
  DISCORD_STAFF_USERS_COMMAND,
  parseUserDirectoryAction,
  renderStaffStatistics,
  renderUserDetail,
  renderUserDirectory,
  type StaffInsightsMessage,
  USER_DIRECTORY_EFT_FIELD,
} from "./infrastructure/discord/staff-insights";
import {
  parseEventSubChallenge,
  parseTwitchChatMessageEvent,
  verifyTwitchEventSubRequest,
} from "./infrastructure/twitch/eventsub";
import {
  type PreparedTwitchCommand,
  prepareTwitchPublicCommand,
} from "./infrastructure/twitch/public-commands";
import {
  resolveReusedLogin,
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

function discordEphemeralInsights(message: StaffInsightsMessage): Response {
  return Response.json({
    type: DISCORD_INTERACTION_RESPONSE_CHANNEL_MESSAGE,
    data: { ...message, flags: DISCORD_EPHEMERAL_MESSAGE_FLAG },
  });
}

function discordUpdateInsights(message: StaffInsightsMessage): Response {
  return Response.json({ type: DISCORD_INTERACTION_RESPONSE_UPDATE_MESSAGE, data: message });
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
    isStaffBoardMember({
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
type UserDirectoryAction = NonNullable<ReturnType<typeof parseUserDirectoryAction>>;
type UserDirectoryEditAction = Extract<UserDirectoryAction, { twitchLogin: string }>;

export interface DiscordInteractionDependencies {
  environment: CloudflareEnvironment;
  communityConfig: CommunityConfig;
  context: TrackedExecutionContext;
  changedAt: Date;
  repository: D1MvpRepository;
}

async function handleStaffInsightsCommand(
  interaction: DiscordApplicationCommandInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const { communityConfig, repository } = dependencies;
  if (!hasStaffAccess(interaction, communityConfig)) return staffDenied();
  if (interaction.commandName === DISCORD_STAFF_STATS_COMMAND) {
    return discordEphemeralInsights(renderStaffStatistics(await repository.getStaffStatistics()));
  }
  return discordEphemeralInsights(
    renderUserDirectory(await repository.getUserDirectoryPage({ direction: "first" })),
  );
}

async function bookingPrompt(
  interaction: DiscordApplicationCommandInteraction | DiscordMessageComponentInteraction,
  { environment }: DiscordInteractionDependencies,
  mode?: string,
) {
  const gameMode = parseGameMode(mode);
  if (mode !== undefined && !gameMode)
    return discordEphemeralMessage("Select PvE, PvP, or PvP Seasonal, then try again.");
  const profile = await verifiedProfile(environment.DB, interaction.discordUserId);
  if (!profile) {
    if (interaction.type === "message_component")
      return discordEphemeralMessage(
        "Connect Twitch first. Use /request again if your link expired.",
      );
    const url = await beginLink(environment, interaction.discordUserId, interaction.interactionId);
    if (!url) return discordEphemeralMessage("Account linking is unavailable. Try again later.");
    const controls: unknown[] = [{ type: 2, style: 5, label: "Connect Twitch", url }];
    if (gameMode)
      controls.push({ type: 2, style: 1, label: "Continue", custom_id: `booking:${gameMode}` });
    return discordEphemeralMessage(
      "Verify Discord and Twitch once. This link expires in 10 minutes.",
      [{ type: 1, components: controls }],
    );
  }
  if (!gameMode) return discordEphemeralMessage(`Connected to Twitch @${profile.twitch_login}.`);
  return Response.json({
    type: DISCORD_INTERACTION_RESPONSE_MODAL,
    data: buildDiscordRequestModal(
      gameMode,
      profile.in_game_name ? { inGameName: profile.in_game_name } : undefined,
    ),
  });
}

async function handleDiscordQueueCommand(
  interaction: DiscordApplicationCommandInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const facts = await dependencies.repository.getQueueFacts({
    platform: "discord",
    userId: interaction.discordUserId,
  });
  if (facts.caller) observeViewerCommand(interaction.discordUserId, dependencies);
  return discordEphemeralMessage(renderQueueFacts(facts, "discord"));
}

async function handleDiscordApplicationCommand(
  interaction: DiscordApplicationCommandInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  if (
    interaction.commandName === DISCORD_STAFF_STATS_COMMAND ||
    interaction.commandName === DISCORD_STAFF_USERS_COMMAND
  ) {
    return handleStaffInsightsCommand(interaction, dependencies);
  }
  if (interaction.commandName === DISCORD_STAFF_BOARD_COMMAND) {
    return openDiscordStaffBoard(interaction, dependencies);
  }
  if (interaction.commandName === "requests") {
    if (!hasStaffAccess(interaction, dependencies.communityConfig)) return staffDenied();
    return reviewRequests(interaction, dependencies);
  }
  if (interaction.commandName === "activity") {
    if (!hasStaffAccess(interaction, dependencies.communityConfig)) return staffDenied();
    dependencies.context.waitUntilTask("discord.activity", (environment) =>
      openActivity(environment, dependencies.communityConfig, interaction),
    );
    return Response.json({ type: 5, data: { flags: 64 } });
  }
  if (interaction.commandName === DISCORD_REQUEST_COMMAND) {
    return bookingPrompt(interaction, dependencies, interaction.options.mode ?? "");
  }
  if (interaction.commandName === DISCORD_LINK_TWITCH_COMMAND) {
    return bookingPrompt(interaction, dependencies);
  }
  if (interaction.commandName === "queue") {
    return handleDiscordQueueCommand(interaction, dependencies);
  }
  if (interaction.commandName === "cancel") return withdrawRequest(interaction, dependencies);
  return new Response("Unsupported application command", { status: 400 });
}

function updatedUserDetail(
  outcome: "updated" | "stale",
  entry: Awaited<ReturnType<D1MvpRepository["findUserMappingByTwitchLogin"]>>,
  pageFirst: string,
): Response {
  if (outcome === "updated" && entry !== undefined) {
    return discordUpdateInsights(renderUserDetail(entry, pageFirst));
  }
  return discordEphemeralMessage("User details changed. Open `/users` again.");
}

async function handleUserDirectoryComponent(
  interaction: DiscordMessageComponentInteraction,
  action: UserDirectoryAction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const { communityConfig, repository } = dependencies;
  if (!hasStaffAccess(interaction, communityConfig)) return staffDenied();
  if (action.action === "next" || action.action === "previous" || action.action === "at") {
    const page = await repository.getUserDirectoryPage({
      direction: action.action,
      cursor: action.cursor,
    });
    return discordUpdateInsights(renderUserDirectory(page));
  }
  if (action.action === "detail") {
    const twitchLogin = interaction.values[0];
    const entry =
      twitchLogin === undefined
        ? undefined
        : await repository.findUserMappingByTwitchLogin(twitchLogin);
    if (entry === undefined) {
      return discordEphemeralMessage("Open `/users` again and select a current user.");
    }
    return discordUpdateInsights(
      renderUserDetail(
        entry,
        action.pageFirst,
        interaction.discordUserId === communityConfig.discord.streamerUserId,
      ),
    );
  }
  if (action.action === "add_eft") {
    return Response.json({
      type: DISCORD_INTERACTION_RESPONSE_MODAL,
      data: buildEftNameModal(interaction.customId),
    });
  }

  return discordEphemeralMessage("Open `/users` again and use a current control.");
}

async function resetLink(
  interaction: DiscordMessageComponentInteraction,
  dependencies: DiscordInteractionDependencies,
) {
  const { communityConfig, environment } = dependencies;
  if (
    !hasStaffAccess(interaction, communityConfig) ||
    interaction.discordUserId !== communityConfig.discord.streamerUserId
  )
    return staffDenied();
  const [, , , login, actor, stamp] = interaction.customId.split(":");
  if (!login || !actor) return discordEphemeralMessage("Open /users again.");
  if (!stamp) {
    const profile = await environment.DB.prepare(
      "SELECT coalesce(twitch_link_verified_at,0) stamp FROM user_mappings WHERE twitch_login=? AND discord_user_id=?",
    )
      .bind(login, actor)
      .first<number>("stamp");
    if (profile === null) return discordEphemeralMessage("Open /users again.");
    return discordEphemeralMessage(
      `Reset Twitch ${twitchName(login, "@")} for <@${actor}>? Existing requests will stay open.`,
      [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 4,
              label: "Confirm",
              custom_id: `${interaction.customId}:${profile}`,
            },
          ],
        },
      ],
    );
  }
  const [, result] = await environment.DB.batch([
    discordReceipt(environment.DB, interaction.interactionId, "reset"),
    environment.DB.prepare(`UPDATE user_mappings SET discord_user_id=NULL,discord_display_name=NULL,twitch_link_verified_at=NULL,updated_at=?
      WHERE twitch_login=? AND discord_user_id=? AND coalesce(twitch_link_verified_at,0)=? AND changes()=1`).bind(
      dependencies.changedAt.getTime(),
      login,
      actor,
      Number(stamp),
    ),
  ]);
  if (result?.meta.changes)
    dependencies.context.waitUntilTask("discord.reset", (background) =>
      publishActivity(background, communityConfig),
    );
  return discordEphemeralMessage(
    result?.meta.changes
      ? "Twitch link reset. Use /link-twitch to reconnect."
      : "Open /users again.",
  );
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
  if (interaction.customId.startsWith("booking:"))
    return bookingPrompt(interaction, dependencies, interaction.customId.slice(8));
  if (interaction.customId.startsWith("users:v1:reset:"))
    return resetLink(interaction, dependencies);
  const directoryAction = parseUserDirectoryAction(interaction.customId);
  if (interaction.customId.startsWith("withdraw:"))
    return withdrawRequest(interaction, dependencies);
  if (
    interaction.customId.startsWith("requests:") ||
    interaction.customId.startsWith("activity:")
  ) {
    return staffListAction(interaction, dependencies);
  }
  if (directoryAction !== undefined) {
    return handleUserDirectoryComponent(interaction, directoryAction, dependencies);
  }
  const isBoardControl =
    parseStaffBoardAction(interaction.customId) !== undefined ||
    parseRaidMessageAction(interaction.customId) !== undefined;
  if (isBoardControl) {
    return handleDiscordStaffBoardComponent(interaction, dependencies);
  }
  if (interaction.customId.startsWith("users:")) {
    return discordEphemeralMessage("Open `/users` again and use a current control.");
  }
  return new Response("Unsupported component", { status: 400 });
}

async function handleUserDirectoryEftModal(
  interaction: DiscordModalSubmitInteraction,
  action: UserDirectoryEditAction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const { communityConfig, repository, changedAt } = dependencies;
  if (!hasStaffAccess(interaction, communityConfig)) return staffDenied();
  const inGameName = interaction.values[USER_DIRECTORY_EFT_FIELD]?.trim();
  if (inGameName === undefined || inGameName.length < 1 || inGameName.length > 64) {
    return discordEphemeralMessage("Enter an Escape from Tarkov name from 1 to 64 characters.");
  }
  const mutation = await executeDiscordMutation(
    {
      ...dependencies,
      deliveryId: interaction.interactionId,
      eventType: "identity:complete-eft",
    },
    () =>
      repository.completeMissingInGameNameAndGet({
        expectedTwitchId: action.expectedTwitchId,
        correct: action.correct,
        twitchLogin: action.twitchLogin,
        inGameName,
        changedAt,
      }),
  );
  if (mutation.outcome === "duplicate") {
    return discordEphemeralMessage("That user update was already received. Open `/users` again.");
  }
  return updatedUserDetail(mutation.value.outcome, mutation.value.entry, action.pageFirst);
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
  const profile = await verifiedProfile(dependencies.environment.DB, interaction.discordUserId);
  if (!profile) return discordEphemeralMessage("Connect Twitch with /request before booking.");
  const validation = validateDiscordRequestModal(
    interaction.values,
    gameMode,
    profile.twitch_login,
  );
  if (!validation.valid) {
    return discordEphemeralMessage(buildDiscordRequestValidationReply(validation));
  }
  const created = await repository.createRequest({
    sourcePlatform: "discord",
    verifiedTwitchId: profile.twitch_user_id,
    sourceDeliveryId: interaction.interactionId,
    discordUserId: interaction.discordUserId,
    ...(interaction.discordDisplayName === undefined
      ? {}
      : { discordDisplayName: interaction.discordDisplayName }),
    twitchLogin: validation.value.twitchLogin,
    gameMode: validation.value.gameMode,
    inGameName: validation.value.inGameName,
    mapId: validation.value.mapId,
    objective: validation.value.objective,
    ...(validation.value.notes === undefined ? {} : { notes: validation.value.notes }),
    recipientLimit: communityConfig.policies.recipientLimit,
    observedAt: changedAt,
  });
  if (created.queueChanged || created.outcome === "already_active") {
    context.waitUntilTask("discord.activity", (background) =>
      publishActivity(background, communityConfig),
    );
  }
  if (created.queueChanged) {
    context.waitUntilTask("discord.board_drain", async (backgroundEnvironment) => {
      await synchronizeCanonicalBoard({
        environment: backgroundEnvironment,
        communityConfig,
        changedAt,
        createIfMissing: false,
        context,
      });
    });
  }
  const mapName = resolveTarkovMap(validation.value.mapId)?.name ?? validation.value.mapId;
  return discordEphemeralMessage(
    buildDiscordRequestReply(validation.value.gameMode, mapName, created),
  );
}

async function handleDiscordModalSubmit(
  interaction: DiscordModalSubmitInteraction,
  dependencies: DiscordInteractionDependencies,
): Promise<Response> {
  const userAction = parseUserDirectoryAction(interaction.customId);
  if (userAction?.action === "add_eft") {
    return handleUserDirectoryEftModal(interaction, userAction, dependencies);
  }
  if (interaction.customId.startsWith("users:")) {
    return discordEphemeralMessage("Open `/users` again and use a current control.");
  }
  return handleDiscordRequestModal(interaction, dependencies);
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
    return handleDiscordApplicationCommand(interaction, dependencies).catch(
      discordIdentityErrorResponse,
    );
  }
  if (interaction.type === "message_component") {
    return handleDiscordMessageComponent(interaction, dependencies);
  }
  return handleDiscordModalSubmit(interaction, dependencies).catch(discordIdentityErrorResponse);
}

function discordIdentityErrorResponse(error: unknown): Response {
  if (error instanceof DiscordIdentityConflictError) return discordEphemeralMessage(error.message);
  throw error;
}

async function buildTwitchPublicReply(
  command: PreparedTwitchCommand,
  twitchUserId: string,
  twitchLogin: string,
  deliveryId: string,
  observedAt: Date,
  repository: D1MvpRepository,
  communityConfig: CommunityConfig,
): Promise<{ replyText: string; boardChanged: boolean }> {
  if (command.name === "request") {
    const result = await repository.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: deliveryId,
      twitchUserId,
      twitchLogin,
      gameMode: command.gameMode,
      mapId: command.map.id,
      objective: command.goal,
      recipientLimit: communityConfig.policies.recipientLimit,
      observedAt,
    });
    const raidName = formatModeMap(command.gameMode, command.map.name);
    if (result.outcome === "already_active" && result.unverifiedDiscordBooking)
      return {
        replyText:
          "No new request was created. Use /link-twitch on the original Discord account. If you already linked another account, ask the streamer for help.",
        boardChanged: false,
      };
    return {
      replyText:
        (result.outcome === "already_active"
          ? `You already have an open request for ${raidName}. No new request was created. Your original goal and place are unchanged. Use !queue to check it.`
          : `You are queued for ${raidName}. Use !queue to check it.`) +
        (result.request.needsDiscordLink
          ? " Use /link-twitch in Discord so sherpas can reach you."
          : ""),
      boardChanged: result.queueChanged,
    };
  }
  await repository.observeTwitchIdentity({
    twitchUserId,
    twitchLogin,
    observedAt,
  });
  return {
    replyText: renderQueueFacts(
      await repository.getQueueFacts({ platform: "twitch", userId: twitchUserId }),
      "twitch",
    ),
    boardChanged: false,
  };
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

async function deliverBestEffortTwitchGuidance(input: {
  environment: CloudflareEnvironment;
  communityConfig: CommunityConfig;
  message: string;
  replyToMessageId: string;
}): Promise<void> {
  try {
    await sendTwitchChatMessage(
      input.environment,
      {
        clientId: input.communityConfig.twitch.clientId,
        botUserId: input.communityConfig.twitch.botUserId,
      },
      {
        broadcasterId: input.communityConfig.twitch.broadcasterUserId,
        message: input.message,
        replyParentMessageId: input.replyToMessageId,
      },
    );
  } catch (error) {
    const errorCode = error instanceof TwitchApiError ? error.code : "unexpected_error";
    logDiagnostic("error", "twitch_guidance_failed", { errorCode });
  }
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

async function buildClaimedTwitchCommandResult(input: {
  command: PreparedTwitchCommand;
  chatterUserId: string;
  chatterUserLogin: string;
  deliveryId: string;
  observedAt: Date;
  repository: D1MvpRepository;
  communityConfig: CommunityConfig;
  claimToken: string;
}): Promise<{ replyText: string; boardChanged: boolean }> {
  try {
    return await buildTwitchPublicReply(
      input.command,
      input.chatterUserId,
      input.chatterUserLogin,
      input.deliveryId,
      input.observedAt,
      input.repository,
      input.communityConfig,
    );
  } catch (error) {
    if (isTwitchIdentityConflict(error)) {
      return {
        replyText:
          "I could not verify that Twitch login. Your accounts were kept separate. Ask the streamer to check the conflicting profiles.",
        boardChanged: false,
      };
    }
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
  const prepared = prepareTwitchPublicCommand(event.text);
  if (prepared.kind === "ignored") {
    context.waitUntilTask("twitch.activity", async ({ DB }) => {
      await recordActivity(
        DB,
        1,
        new Map([[event.chatterUserId, Date.parse(verification.headers.messageTimestamp)]]),
      );
    });
    return new Response(null, { status: 204 });
  }
  if (prepared.kind === "guidance") {
    context.waitUntilTask("twitch.invalid_request_guidance", async (backgroundEnvironment) => {
      await deliverBestEffortTwitchGuidance({
        environment: backgroundEnvironment,
        communityConfig,
        message: prepared.message,
        replyToMessageId: event.messageId,
      });
    });
    return new Response(null, { status: 204 });
  }
  const command = prepared.command;
  const observedAt = new Date(verification.headers.messageTimestamp);
  const resolveLogin = resolveReusedLogin(environment, communityConfig.twitch.clientId);
  let recycledLogin = false;
  const repository = new D1MvpRepository(environment.DB, async (...args) => {
    const login = await resolveLogin(...args);
    recycledLogin = login !== undefined;
    return login;
  });
  const commandClaim = await repository.claimTwitchCommand({
    deliveryId: verification.headers.messageId,
    eventType: `command:${command.name}`,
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
  const commandResult = await buildClaimedTwitchCommandResult({
    command,
    chatterUserId: event.chatterUserId,
    chatterUserLogin: event.chatterUserLogin,
    deliveryId: verification.headers.messageId,
    observedAt,
    repository,
    communityConfig,
    claimToken: commandClaim.claimToken,
  });
  if (!commandResult.boardChanged)
    context.waitUntilTask("twitch.activity", ({ DB }) =>
      recordActivity(DB, 1, new Map([[event.chatterUserId, observedAt.getTime()]])),
    );
  const delivery = await repository.completeTwitchCommand({
    deliveryId: verification.headers.messageId,
    claimToken: commandClaim.claimToken,
    replyText: commandResult.replyText,
    ...(replyToMessage ? { replyToMessageId: event.messageId } : {}),
  });
  context.waitUntilTask("twitch.receipt_cleanup", async (backgroundEnvironment) => {
    await new D1MvpRepository(backgroundEnvironment.DB).maintainExpiredReceipts(observedAt);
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
  if (commandResult.boardChanged || recycledLogin) {
    context.waitUntilTask("twitch.activity_board", (background) =>
      publishActivity(background, communityConfig),
    );
    context.waitUntilTask("twitch.board_drain", async (backgroundEnvironment) => {
      await synchronizeCanonicalBoard({
        environment: backgroundEnvironment,
        communityConfig,
        changedAt: observedAt,
        createIfMissing: false,
        context,
      });
    });
  }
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

type WorkerRoute = "health" | "twitch" | "discord" | "status" | "legacy_repair";

function workerRoute(request: Request, url: URL): WorkerRoute | undefined {
  if (request.method === "GET" && url.pathname === "/health") return "health";
  if (request.method === "POST" && url.pathname === "/webhooks/twitch/eventsub") return "twitch";
  if (request.method === "POST" && url.pathname === "/webhooks/discord/interactions") {
    return "discord";
  }
  if (request.method === "GET" && url.pathname === "/internal/status") return "status";
  if (request.method === "POST" && url.pathname === "/internal/repair-unassigned-requests") {
    return "legacy_repair";
  }
  return undefined;
}

async function handleLegacyRepair(
  environment: CloudflareEnvironment,
  communityConfig: CommunityConfig,
  context: TrackedExecutionContext,
): Promise<Response> {
  const repository = new D1MvpRepository(environment.DB);
  const result = await repository.repairLegacyUnassignedRequests({
    recipientLimit: communityConfig.policies.recipientLimit,
    changedAt: new Date(),
  });
  if (result.repaired > 0 && !result.hasMore) {
    await synchronizeCanonicalBoard({
      environment,
      communityConfig,
      changedAt: new Date(),
      createIfMissing: false,
      context,
    });
  }
  return Response.json(result);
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
  return input.route === "legacy_repair"
    ? handleLegacyRepair(input.environment, input.communityConfig, input.context)
    : handleInternalStatus(input.environment, input.communityConfig);
}

async function handleWorkerRequest(input: {
  request: Request;
  environment: CloudflareEnvironment;
  context: TrackedExecutionContext;
  communityConfigOverride?: CommunityConfig;
}): Promise<Response> {
  const communityConfig =
    input.communityConfigOverride ?? communityConfigFromEnvironment(input.environment);
  const configurationErrors = validateCommunityConfig(communityConfig);
  if (input.request.method === "GET" && new URL(input.request.url).pathname.startsWith("/oauth/")) {
    const response = await authorize(input.request, input.environment, communityConfig);
    if (response.status === 200)
      input.context.waitUntilTask("discord.account_link", async (environment) => {
        await Promise.all([
          publishActivity(environment, communityConfig),
          synchronizeCanonicalBoard({
            environment,
            communityConfig,
            context: input.context,
            changedAt: new Date(),
            createIfMissing: false,
          }),
        ]);
      });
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
      const config = communityConfigOverride ?? communityConfigFromEnvironment(environment);
      await sweepActivity(environment, scheduledTime, config.discord.guildId);
      await Promise.all([
        publishActivity(environment, config),
        synchronizeCanonicalBoard({
          environment,
          communityConfig: config,
          changedAt: new Date(scheduledTime),
          createIfMissing: false,
        }).catch(() => logDiagnostic("warn", "discord_board_retry_failed", {})),
      ]);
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
