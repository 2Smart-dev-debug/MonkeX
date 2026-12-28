// ticketPermissions.js

import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { getTicketData } from '../database.js';
import { botConfig } from '../../config/bot.js';
import { findRole } from '../monkexChannels.js';

/** IDs of every role that works on tickets: the /ticket setup role plus tickets.supportRoles. */
export function getTicketStaffRoleIds(guild, config) {
  const extra = (botConfig.tickets?.supportRoles || [])
    .map((name) => findRole(guild, name)?.id);
  return [...new Set([config?.ticketStaffRoleId, ...extra].filter(Boolean))];
}

export async function getTicketPermissionContext({ client, interaction }) {
  const guildId = interaction.guildId;
  const channelId = interaction.channelId;

  const [config, ticketData] = await Promise.all([
    getGuildConfig(client, guildId),
    getTicketData(guildId, channelId)
  ]);

  const hasManageChannels = interaction.member.permissions.has(PermissionFlagsBits.ManageChannels);
  const hasTicketStaffRole = getTicketStaffRoleIds(interaction.guild, config)
    .some((roleId) => interaction.member.roles?.cache?.has(roleId));
  const isTicketCreator = Boolean(
    ticketData?.userId && String(ticketData.userId) === String(interaction.user.id),
  );

  return {
    config,
    ticketData,
    hasManageChannels,
    hasTicketStaffRole,
    isTicketCreator,
    canManageTicket: hasManageChannels || hasTicketStaffRole,
    canCloseTicket: hasManageChannels || hasTicketStaffRole || isTicketCreator,
  };
}