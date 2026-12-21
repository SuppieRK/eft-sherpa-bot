const twitchLoginPattern = /^[a-z0-9_]{1,25}$/;

// A retired record has a directory key outside the Twitch login alphabet.
export function retiredLogin() {
  return `retired-${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

export function isRetiredLogin(value: string) {
  return /^retired-[0-9a-f]{16}$/.test(value);
}

export function twitchName(login: string, prefix = "") {
  return isRetiredLogin(login) ? "Retired account" : prefix + login;
}

export function directoryKey(value: string) {
  return isRetiredLogin(value) ? value : normalizeTwitchLogin(value);
}

export function normalizeTwitchLogin(value: string): string | undefined {
  const normalized = value.trim().replace(/^@+/, "").toLocaleLowerCase("en-US");
  return twitchLoginPattern.test(normalized) ? normalized : undefined;
}
