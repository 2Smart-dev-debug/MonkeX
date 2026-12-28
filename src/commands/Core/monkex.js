import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { withErrorHandling, replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { getGuildConfig, updateGuildConfig } from '../../services/config/guildConfig.js';
import { getLevelingConfig, saveLevelingConfig } from '../../services/leveling/leveling.js';
import { setLogChannel } from '../../services/loggingService.js';
import { getWelcomeConfig, saveWelcomeConfig } from '../../utils/database.js';
import { botConfig } from '../../config/bot.js';
import { findChannel, findRole, mentionChannel } from '../../utils/monkexChannels.js';

const TEXT = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

function missingPermissions(guild, channel) {
    const permissions = channel.permissionsFor(guild.members.me);
    return [
        ['View Channel', PermissionFlagsBits.ViewChannel],
        ['Send Messages', PermissionFlagsBits.SendMessages],
        ['Embed Links', PermissionFlagsBits.EmbedLinks],
    ].filter(([, flag]) => !permissions?.has(flag)).map(([label]) => label);
}

async function runSetup(interaction, client) {
    const { guild } = interaction;
    const done = [];
    const kept = [];
    const todo = [];

    // Returns the channel only if it exists and the bot can post there.
    const usable = (name, purpose) => {
        const channel = findChannel(guild, name, TEXT);
        if (!channel) {
            todo.push(`**${purpose}:** I could not find a channel called \`${name}\`.`);
            return null;
        }
        const missing = missingPermissions(guild, channel);
        if (missing.length) {
            todo.push(`**${purpose}:** give my role ${missing.map((m) => `**${m}**`).join(', ')} in ${channel}.`);
            return null;
        }
        return channel;
    };

    const guildConfig = await getGuildConfig(client, guild.id);
    const welcome = await getWelcomeConfig(client, guild.id);

    // Welcome messages
    if (welcome?.channelId) {
        kept.push(`**Welcome messages:** <#${welcome.channelId}>`);
    } else {
        const channel = usable('welcome', 'Welcome messages');
        if (channel) {
            const saved = await saveWelcomeConfig(client, guild.id, {
                enabled: true,
                channelId: channel.id,
                welcomeMessage: botConfig.welcome.defaultWelcomeMessage,
                welcomePing: false,
            });
            (saved ? done : todo).push(saved ? `**Welcome messages:** ${channel}` : '**Welcome messages:** could not be saved.');
        }
    }

    // Monke role for new members
    if (welcome?.roleIds?.length) {
        kept.push(`**New member role:** <@&${welcome.roleIds[0]}>`);
    } else if (guildConfig.verification?.enabled || guildConfig.verification?.autoVerify?.enabled) {
        kept.push('**New member role:** handled by your verification system');
    } else {
        const role = findRole(guild, 'monke');
        const me = guild.members.me;
        if (!role) {
            todo.push('**New member role:** I could not find a role called `Monke`.');
        } else if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) {
            todo.push('**New member role:** give my role the **Manage Roles** permission.');
        } else if (role.position >= me.roles.highest.position) {
            todo.push(`**New member role:** drag my role above ${role} in Server Settings > Roles.`);
        } else {
            const saved = await saveWelcomeConfig(client, guild.id, { roleIds: [role.id] });
            (saved ? done : todo).push(saved ? `**New member role:** ${role}` : '**New member role:** could not be saved.');
        }
    }

    // Moderator role
    if (guildConfig.modRole) {
        kept.push(`**Moderator role:** <@&${guildConfig.modRole}>`);
    } else {
        const role = findRole(guild, 'moderator');
        if (role) {
            await updateGuildConfig(client, guild.id, { modRole: role.id });
            done.push(`**Moderator role:** ${role}`);
        } else {
            todo.push('**Moderator role:** I could not find a role called `Moderator`.');
        }
    }

    // Logs
    for (const [destination, name, label] of [
        ['audit', 'mod-log', 'Mod log'],
        ['reports', 'mod-log', 'Player reports'],
        ['applications', 'staff-chat', 'Staff applications'],
    ]) {
        const current = guildConfig.logging?.channels?.[destination];
        if (current) {
            kept.push(`**${label}:** <#${current}>`);
            continue;
        }
        const channel = usable(name, label);
        if (channel) {
            const saved = await setLogChannel(client, guild.id, destination, channel.id);
            (saved ? done : todo).push(saved ? `**${label}:** ${channel}` : `**${label}:** could not be saved.`);
        }
    }

    // Level-ups
    const leveling = await getLevelingConfig(client, guild.id);
    if (leveling.configured || leveling.levelUpChannel) {
        kept.push(`**Level-ups:** ${leveling.levelUpChannel ? `<#${leveling.levelUpChannel}>` : 'already set up'}`);
    } else {
        const channel = usable('levels', 'Level-ups');
        if (channel) {
            await saveLevelingConfig(client, guild.id, {
                ...leveling,
                configured: true,
                enabled: true,
                levelUpChannel: channel.id,
                xpRange: { min: 15, max: 25 },
                xpCooldown: 60,
                levelUpMessage: '{user} climbed to level {level}!',
                announceLevelUp: true,
            });
            done.push(`**Level-ups:** ${channel}`);
        }
    }

    // Tickets post a public panel, so staff start that one themselves.
    if (guildConfig.ticketPanelChannelId) {
        kept.push(`**Tickets:** <#${guildConfig.ticketPanelChannelId}>`);
    } else {
        todo.push(`**Tickets:** run \`/ticket setup\` and choose ${mentionChannel(guild, 'tickets')} for the panel.`);
    }

    const fields = [
        ['Connected', done],
        ['Already set, not changed', kept],
        ['Still to do', todo],
    ].filter(([, lines]) => lines.length)
        .map(([name, lines]) => ({ name, value: lines.join('\n').slice(0, 1024), inline: false }));

    await InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
            title: 'MonkeX Setup',
            description: 'You can run this again any time. It never replaces a setting you already have.',
            color: todo.length ? 'warning' : 'success',
            fields,
        })],
    });
}

export default {
    data: new SlashCommandBuilder()
        .setName('monkex')
        .setDescription('MonkeX game info and server setup')
        .setDMPermission(false)
        .addSubcommand((sub) => sub
            .setName('info')
            .setDescription('Where to find everything for MonkeX'))
        .addSubcommand((sub) => sub
            .setName('setup')
            .setDescription('Staff only: connect the bot to the MonkeX channels and roles')),

    execute: withErrorHandling(async (interaction, config, client) => {
        const isSetup = interaction.options.getSubcommand() === 'setup';
        const deferred = await InteractionHelper.safeDefer(interaction, isSetup ? { flags: MessageFlags.Ephemeral } : {});
        if (!deferred) return;

        if (isSetup) {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.PERMISSION,
                    message: 'You need the **Manage Server** permission to use `/monkex setup`.',
                });
            }
            return await runSetup(interaction, client);
        }

        const at = (name) => mentionChannel(interaction.guild, name);
        await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
                title: 'MonkeX',
                description: [
                    'A VR monke game. Swing, climb and survive the horror map.',
                    '',
                    `**Download:** ${at('monkex')}`,
                    `**News:** ${at('announcements')} and ${at('update-log')}`,
                    `**Sneak peeks:** ${at('sneak-peeks')}`,
                    `**Find players:** ${at('looking-for-group')}`,
                    `**Report a bug:** ${at('report-bugs')}`,
                    `**Suggest something:** ${at('suggestions')}`,
                    `**Get help:** ${at('tickets')}`,
                ].join('\n'),
                color: 'primary',
            })],
        });
    }, { command: 'monkex' }),
};
