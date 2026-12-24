export function isTwitchQueueCommand(text: string): boolean {
  // Twitch clients append invisible markers to repeated chat messages.
  return (
    text
      .replaceAll(/[\u034F\u200B\u2063\u{E0000}\u{E0001}]/gu, "")
      .trim()
      .toLowerCase() === "!queue"
  );
}
