const DISCORD_ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);

export type DiscordAttachmentRef = {
  channelId: string;
  attachmentId: string;
  filename: string;
};

export const parseDiscordAttachmentUrl = (rawUrl: string): DiscordAttachmentRef | null => {
  try {
    const url = new URL(rawUrl);
    if (!DISCORD_ATTACHMENT_HOSTS.has(url.hostname)) {
      return null;
    }

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'attachments' || parts.length < 4) {
      return null;
    }

    const [, channelId, attachmentId, ...filenameParts] = parts;
    if (!channelId || !attachmentId || filenameParts.length === 0) {
      return null;
    }

    return {
      channelId,
      attachmentId,
      filename: filenameParts.join('/'),
    };
  } catch {
    return null;
  }
};

export const buildDiscordAttachmentProxyPath = (ref: DiscordAttachmentRef): string =>
  `/api/assets/discord-attachments/${encodeURIComponent(ref.channelId)}/${encodeURIComponent(
    ref.attachmentId
  )}/${encodeURIComponent(ref.filename)}`;

export const toStableDiscordAttachmentUrl = (rawUrl: string): string => {
  const ref = parseDiscordAttachmentUrl(rawUrl);
  return ref ? buildDiscordAttachmentProxyPath(ref) : rawUrl;
};

export const getDiscordCdnExpiry = (rawUrl: string): number | null => {
  try {
    const url = new URL(rawUrl);
    const expiresHex = url.searchParams.get('ex');
    if (!expiresHex || !/^[0-9a-fA-F]+$/.test(expiresHex)) {
      return null;
    }

    const expiresSeconds = Number.parseInt(expiresHex, 16);
    if (!Number.isFinite(expiresSeconds)) {
      return null;
    }

    return expiresSeconds * 1000;
  } catch {
    return null;
  }
};
