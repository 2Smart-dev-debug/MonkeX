// The message in the update-log channel. There is one message, and each new update edits it.

import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { botConfig } from '../config/bot.js';
import { createEmbed } from '../utils/embeds.js';
import { findChannel } from '../utils/monkexChannels.js';
import { getGuildConfig, updateGuildConfig } from './config/guildConfig.js';

/** "New maps: go explore" becomes a bullet with a bold name. Links are left alone. */
function formatLine(line) {
  const text = line.trim().replace(/^[-•*]\s*/, '');
  if (!text) return '';
  const [, name, details] = text.match(/^([^:*]{1,60}):\s+(.+)$/) || [];
  return name ? `• **${name}:** ${details}` : `• ${text}`;
}

export function buildUpdateMessage({ title, changes, updatedAt }) {
  return {
    embeds: [createEmbed({
      title,
      description: [
        changes.split('\n').map(formatLine).filter(Boolean).join('\n\n'),
        `Updated <t:${Math.floor(updatedAt / 1000)}:D>`,
      ].join('\n\n'),
      color: 'primary',
    })],
    allowedMentions: { parse: [] },
  };
}

/** What the form starts with: the live update, or the default one from the config. */
export async function getCurrentUpdate(client, guildId) {
  const { updateLog } = await getGuildConfig(client, guildId);
  return {
    title: updateLog?.title || botConfig.game.updateLog.title,
    changes: updateLog?.changes || botConfig.game.updateLog.changes,
  };
}

export async function publishUpdate(client, guild, { title, changes }) {
  const name = botConfig.game.updateLog.channel;
  const channel = findChannel(guild, name, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
  if (!channel) return { error: `I could not find a channel called **${name}**.` };
  if (!channel.permissionsFor(guild.members.me)?.has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
  ])) {
    return { error: `Give my role **View Channel**, **Send Messages** and **Embed Links** in ${channel}, then try again.` };
  }

  const { updateLog } = await getGuildConfig(client, guild.id);
  const payload = buildUpdateMessage({ title, changes, updatedAt: Date.now() });
  const existing = updateLog?.channelId === channel.id && updateLog.messageId
    ? await channel.messages.fetch(updateLog.messageId).catch(() => null)
    : null;
  const message = existing ? await existing.edit(payload) : await channel.send(payload);

  await updateGuildConfig(client, guild.id, {
    updateLog: { channelId: channel.id, messageId: message.id, title, changes },
  });
  return { channel, edited: Boolean(existing) };
}
