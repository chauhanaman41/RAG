import { getConfig } from "./config";

export function isBlockedCountry(countryHeader: string | null | undefined): boolean {
  if (!countryHeader) return false;
  const code = countryHeader.trim().toUpperCase();
  if (!code) return false;
  return getConfig().limits.blocked_countries.includes(code);
}

export const GEO_BLOCK_MESSAGE = "Not available in your region yet";
