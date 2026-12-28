// The message in the applications channel, with one Apply button per application.
// What it says and asks is in applications.panel in src/config/bot.js.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits } from 'discord.js';
import { botConfig } from '../config/bot.js';
import { createEmbed } from '../utils/embeds.js';
import { findChannel, findRole } from '../utils/monkexChannels.js';
import {
  getApplicationRoles,
  getApplicationRoleSettings,
  saveApplicationRoles,
  saveApplicationRoleSettings,
  saveApplicationSettings,
} from '../utils/database.js';
import { getGuildConfig, updateGuildConfig } from './config/guildConfig.js';

export const APPLY_BUTTON_ID = 'apply_open';

function buildPanel(entries) {
  const { title, intro, outro } = botConfig.applications.panel;
  return {
    embeds: [createEmbed({
      title,
      description: intro,
      color: 'primary',
      fields: [
        ...entries.map(({ app, role }) => ({
          name: app.name,
          value: `${role}\n${app.description}`,
          inline: false,
        })),
        { name: 'Before you apply', value: outro, inline: false },
      ],
    })],
    components: [new ActionRowBuilder().addComponents(entries.map(({ app, role }) => new ButtonBuilder()
      .setCustomId(`${APPLY_BUTTON_ID}:${role.id}`)
      .setLabel(app.name)
      .setEmoji(app.emoji)
      .setStyle(ButtonStyle.Primary)))],
    allowedMentions: { parse: [] },
  };
}

/** Creates missing roles and applications, then posts the message or updates the one already there. */
export async function setupApplicationPanel(client, guild) {
  const { panel } = botConfig.applications;
  const me = guild.members.me;
  const notes = [];

  const channel = findChannel(guild, panel.channel, [ChannelType.GuildText, ChannelType.GuildAnnouncement]);
  if (!channel) return { error: `I could not find a channel called **${panel.channel}**.` };
  const permissions = channel.permissionsFor(me);
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
    return { error: `Give my role **View Channel**, **Send Messages** and **Embed Links** in ${channel}, then run this again.` };
  }

  const entries = [];
  for (const app of panel.list) {
    let role = app.roleNames.map((name) => findRole(guild, name)).find(Boolean);
    if (!role) {
      if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        return { error: `The **${app.roleNames[0]}** role is missing. Make it, or give my role **Manage Roles**, then run this again.` };
      }
      // No permissions of its own: it is only a badge until staff decide otherwise.
      role = await guild.roles.create({
        name: app.roleNames[0],
        color: app.color,
        permissions: [],
        reason: 'MonkeX applications',
      });
      notes.push(`I made the ${role} role.`);
    }
    entries.push({ app, role });
  }

  const saved = await getApplicationRoles(client, guild.id);
  for (const { app, role } of entries) {
    if (!saved.some((entry) => entry.roleId === role.id)) {
      saved.push({ roleId: role.id, name: app.name, enabled: true });
    }
    const settings = await getApplicationRoleSettings(client, guild.id, role.id);
    // Questions staff changed in /app-admin dashboard are kept.
    if (!settings.questions?.length) {
      await saveApplicationRoleSettings(client, guild.id, role.id, { ...settings, questions: app.questions });
    }
  }
  const stored = await saveApplicationRoles(client, guild.id, saved)
    && await saveApplicationSettings(client, guild.id, { enabled: true });
  if (!stored) return { error: 'The applications could not be saved. Please try again.' };

  const tooHigh = entries.filter(({ role }) => role.position >= me.roles.highest.position).map(({ role }) => `${role}`);
  if (tooHigh.length) {
    notes.push(`Drag my role above ${tooHigh.join(', ')} in Server Settings > Roles, or I cannot give the role when you approve someone.`);
  }

  const { applicationPanel } = await getGuildConfig(client, guild.id);
  const payload = buildPanel(entries);
  let message = applicationPanel?.channelId === channel.id
    ? await channel.messages.fetch(applicationPanel.messageId).catch(() => null)
    : null;
  message = message ? await message.edit(payload) : await channel.send(payload);
  await updateGuildConfig(client, guild.id, { applicationPanel: { channelId: channel.id, messageId: message.id } });

  return { channel, notes };
}
