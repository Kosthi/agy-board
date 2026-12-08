import { normalizeSha256Hex } from "./crypto.js";

export const INVITE_SCHEME = "agyboard://join";

const encoder = new TextEncoder();

function toBase64Url(str: string): string {
  const bytes = encoder.encode(str);
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function encodeInviteUri(params: {
  url: string;
  token: string;
  memberName?: string;
  boardTitle?: string;
  expectedEmailHash?: string | null;
}): string {
  const cleanUrl = params.url.trim().replace(/\/+$/, "");
  const cleanToken = params.token.trim();
  const cleanHash = normalizeSha256Hex(params.expectedEmailHash);
  const wire: Record<string, unknown> = {
    v: 1,
    u: cleanUrl,
    t: cleanToken,
  };
  if (params.memberName?.trim()) {
    wire.m = params.memberName.trim().slice(0, 40);
  }
  if (params.boardTitle?.trim()) {
    wire.b = params.boardTitle.trim().slice(0, 60);
  }
  if (cleanHash) {
    wire.e = cleanHash;
  }
  return `${INVITE_SCHEME}?d=${toBase64Url(JSON.stringify(wire))}`;
}
