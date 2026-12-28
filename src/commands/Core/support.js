import { SlashCommandBuilder, ButtonBuilder, ButtonStyle, ActionRowBuilder, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';

import { InteractionHelper } from '../../utils/interactionHelper.js';
import { botConfig } from '../../config/bot.js';
import { mentionChannel } from '../../utils/monkexChannels.js';

export default {
    data: new SlashCommandBuilder()
    .setName("support")
    .setDescription("Get help with MonkeX"),

  async execute(interaction) {
    try {
      const supportButton = new ButtonBuilder()
        .setLabel("Open MonkeX Server")
        .setStyle(ButtonStyle.Link)
        .setURL(botConfig.game.serverUrl);

      const actionRow = new ActionRowBuilder().addComponents(supportButton);

      await InteractionHelper.safeReply(interaction, {
        embeds: [
          createEmbed({ title: "Need Help?", description: [
            `**Need staff?** Open a ticket in ${mentionChannel(interaction.guild, 'tickets')}`,
            `**Found a bug?** Post it in ${mentionChannel(interaction.guild, 'report-bugs')}`,
            `**Someone breaking rules?** Tell us in ${mentionChannel(interaction.guild, 'report-players')}`,
            `**Got an idea?** Share it in ${mentionChannel(interaction.guild, 'suggestions')}`,
          ].join('\n') }),
        ],
        components: [actionRow],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      logger.error('Support command error:', error);
      
      try {
        return await InteractionHelper.safeReply(interaction, {
          embeds: [createEmbed({ title: 'System Error', description: 'Could not display support information.', color: 'error' })],
          flags: MessageFlags.Ephemeral,
        });
      } catch (replyError) {
        logger.error('Failed to send error reply:', replyError);
      }
    }
  },
};