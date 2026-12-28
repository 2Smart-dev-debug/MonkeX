import { PermissionFlagsBits } from 'discord.js';
import { botConfig } from '../config/bot.js';
import { findChannel } from './monkexChannels.js';

/**
 * Players use bot commands in one channel. Staff (Manage Messages) can use them anywhere.
 * Returns the channel the player should use instead, or null if the command is fine here.
 */
export function getRequiredCommandChannel({ guild, channel, permissions, commandName }) {
  const { playerCommandChannel, allowedAnywhere = [] } = botConfig.commands;
  if (!guild || !playerCommandChannel || allowedAnywhere.includes(commandName)) return null;
  if (permissions?.has(PermissionFlagsBits.ManageMessages)) return null;

  const target = findChannel(guild, playerCommandChannel);
  if (!target) return null;
  const here = channel?.isThread?.() ? channel.parentId : channel?.id;
  return here === target.id ? null : target;
}
