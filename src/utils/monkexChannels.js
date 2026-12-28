import { ChannelType } from 'discord.js';

/** Finds MonkeX channels and roles by name, ignoring emoji and separators such as "🎫┃tickets". */

function plainName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function findChannel(guild, name, types = null) {
  return guild?.channels?.cache?.find(
    (channel) => plainName(channel.name) === name
      && (types ? types.includes(channel.type) : channel.type !== ChannelType.GuildCategory),
  ) || null;
}

export function findRole(guild, name) {
  return guild?.roles?.cache?.find((role) => plainName(role.name) === plainName(name)) || null;
}

/** Clickable channel mention, or the plain name if the channel does not exist. */
export function mentionChannel(guild, name) {
  const channel = findChannel(guild, name);
  return channel ? `<#${channel.id}>` : `**#${name}**`;
}
