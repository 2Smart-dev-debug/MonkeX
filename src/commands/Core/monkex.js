import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
} from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { withErrorHandling, replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { setupApplicationPanel } from '../../services/applicationPanelService.js';
import { getGuildConfig, updateGuildConfig } from '../../services/config/guildConfig.js';
import { getLevelingConfig, saveLevelingConfig } from '../../services/leveling/leveling.js';
import { setLogChannel } from '../../services/loggingService.js';
import { getWelcomeConfig, saveWelcomeConfig } from '../../utils/database.js';
import { getCurrentUpdate, publishUpdate } from '../../services/updateLogService.js';
import { botConfig } from '../../config/bot.js';
import { findChannel, findRole, mentionChannel } from '../../utils/monkexChannels.js';
import {
    connectPhoton,
    ensureCounterChannel,
    getPlayerCount,
    showPlayerCount,
    usePhotonWatcher,
} from '../../services/photonService.js';

const PHOTON_MODAL_ID = 'monkex_photon_modal';
const UPDATE_MODAL_ID = 'monkex_update_modal';
const APP_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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

    // The Photon App ID has to be typed in by staff.
    if (guildConfig.photon?.appId) {
        kept.push('**Player count:** connected to Photon');
    } else {
        todo.push('**Player count:** run `/monkex photon` and paste in your Photon App ID.');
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

async function runApplicationsSetup(interaction, client) {
    const { error, channel, notes } = await setupApplicationPanel(client, interaction.guild);
    if (error) {
        return replyUserError(interaction, { type: ErrorTypes.CONFIGURATION, message: error });
    }
    return InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
            title: 'Applications are open',
            description: [`The message is in ${channel}.`, ...notes].join('\n\n'),
            color: notes.some((note) => note.startsWith('Drag')) ? 'warning' : 'success',
        })],
    });
}

async function runUpdateForm(interaction, client) {
    const current = await getCurrentUpdate(client, interaction.guildId);
    await interaction.showModal(new ModalBuilder()
        .setCustomId(UPDATE_MODAL_ID)
        .setTitle('Update log')
        .addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('title').setLabel('Update name').setStyle(TextInputStyle.Short)
                .setRequired(true).setMaxLength(100).setValue(current.title)),
            new ActionRowBuilder().addComponents(new TextInputBuilder()
                .setCustomId('changes').setLabel('What is new? One thing per line').setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('New map: Go check out the snowy canyon')
                .setRequired(true).setMaxLength(3000).setValue(current.changes)),
        ));

    const form = await interaction.awaitModalSubmit({
        time: 14 * 60 * 1000,
        filter: (i) => i.customId === UPDATE_MODAL_ID && i.user.id === interaction.user.id,
    }).catch(() => null);
    if (!form) return;
    await form.deferReply({ flags: MessageFlags.Ephemeral });

    let result;
    try {
        result = await publishUpdate(client, interaction.guild, {
            title: form.fields.getTextInputValue('title').trim(),
            changes: form.fields.getTextInputValue('changes').trim(),
        });
    } catch (error) {
        logger.error('Update log failed:', error);
        result = { error: 'Something went wrong while posting. Please try again.' };
    }
    await form.editReply({
        embeds: [result.error
            ? createEmbed({ title: 'Update not posted', description: result.error, color: 'error' })
            : createEmbed({
                title: result.edited ? 'Update log changed' : 'Update log posted',
                description: `See it in ${result.channel}. Run \`/monkex update\` again to change it.`,
                color: 'success',
            })],
    });
}

async function runPhotonSetup(interaction, client) {
    const field = (id, label, required, placeholder, value) => {
        const input = new TextInputBuilder()
            .setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short)
            .setRequired(required).setPlaceholder(placeholder).setMaxLength(60);
        if (value) input.setValue(value);
        return new ActionRowBuilder().addComponents(input);
    };

    await interaction.showModal(new ModalBuilder()
        .setCustomId(PHOTON_MODAL_ID)
        .setTitle('Connect to Photon')
        .addComponents(
            field('app_id', 'Photon App ID (PUN or Realtime, not Voice)', true, '00000000-0000-0000-0000-000000000000'),
            field('region', 'Region', true, 'us', botConfig.game.photon.defaultRegion),
            field('version', 'App Version in PhotonServerSettings', false, 'Leave empty if it is empty in Unity'),
        ));

    const form = await interaction.awaitModalSubmit({
        time: 10 * 60 * 1000,
        filter: (i) => i.customId === PHOTON_MODAL_ID && i.user.id === interaction.user.id,
    }).catch(() => null);
    if (!form) return;
    await form.deferReply({ flags: MessageFlags.Ephemeral });

    const say = (title, description, color) => form.editReply({ embeds: [createEmbed({ title, description, color })] });

    const appId = form.fields.getTextInputValue('app_id').trim();
    const regions = form.fields.getTextInputValue('region').toLowerCase().split(/[\s,]+/).filter(Boolean);
    const gameVersion = form.fields.getTextInputValue('version').trim();
    if (!APP_ID_PATTERN.test(appId)) {
        return say('That is not an App ID', 'A Photon App ID has 36 characters with dashes. Copy it from the Photon Dashboard and try again.', 'error');
    }
    if (!regions.length || regions.length > 5 || !regions.every((region) => /^[a-z]{2,5}$/.test(region))) {
        return say('Check the region', 'Use a short code like `us` or `eu`. For more than one, separate them with commas.', 'error');
    }

    const photon = { appId, regions, appVersion: gameVersion };
    let result;
    let watcher;
    try {
        ({ watcher, result } = await connectPhoton(photon));
    } catch (error) {
        logger.warn(`Photon setup failed: ${error.message}`);
        return say('Could not connect to Photon', `${error.userMessage || 'Something went wrong.'}\n\nNothing was saved.`, 'error');
    }

    const { photon: previous } = await getGuildConfig(client, interaction.guildId);
    await updateGuildConfig(client, interaction.guildId, { photon: { ...photon, channelId: previous?.channelId || null } });
    usePhotonWatcher(interaction.guildId, watcher);

    let channel = null;
    try {
        channel = await ensureCounterChannel(client, interaction.guild, result.online);
        await showPlayerCount(client, interaction.guild, result);
    } catch (error) {
        logger.warn(`Player counter channel failed: ${error.message}`);
    }

    return say('Connected to Photon', [
        `**Players online:** ${result.online}`,
        channel
            ? `**Live counter:** ${channel}`
            : '**Live counter:** give my role **Manage Channels**, then run this again.',
        '',
        'To test it, start the game and run `/monkex players` a minute later.',
    ].join('\n'), 'success');
}

async function showPlayers(interaction, client) {
    let result;
    try {
        result = await getPlayerCount(client, interaction.guildId);
    } catch (error) {
        logger.warn(`Player count failed: ${error.message}`);
        return replyUserError(interaction, {
            type: ErrorTypes.UNKNOWN,
            message: 'I could not reach the game servers. Try again in a minute.',
        });
    }
    if (!result) {
        return replyUserError(interaction, {
            type: ErrorTypes.CONFIGURATION,
            message: 'The player count is not set up yet. Staff can run `/monkex photon`.',
        });
    }

    return InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
            title: 'MonkeX Players',
            description: [
                `**Online now:** ${result.online}`,
                `**In a room:** ${result.inRooms}`,
                `**Rooms open:** ${result.rooms}`,
                '',
                `Checked <t:${Math.floor(result.at / 1000)}:R>`,
            ].join('\n'),
            color: result.online ? 'success' : 'primary',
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
            .setName('players')
            .setDescription('See how many people are playing MonkeX right now'))
        .addSubcommand((sub) => sub
            .setName('photon')
            .setDescription('Staff only: connect the live player count to Photon'))
        .addSubcommand((sub) => sub
            .setName('update')
            .setDescription('Staff only: change the message in the update log'))
        .addSubcommand((sub) => sub
            .setName('applications')
            .setDescription('Staff only: post or update the applications message'))
        .addSubcommand((sub) => sub
            .setName('setup')
            .setDescription('Staff only: connect the bot to the MonkeX channels and roles')),

    execute: withErrorHandling(async (interaction, config, client) => {
        const subcommand = interaction.options.getSubcommand();
        const isSetup = subcommand === 'setup' || subcommand === 'applications';

        // A form has to be the first response, so this one cannot be deferred.
        if (subcommand === 'photon' || subcommand === 'update') {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.PERMISSION,
                    message: `You need the **Manage Server** permission to use \`/monkex ${subcommand}\`.`,
                });
            }
            return subcommand === 'update'
                ? await runUpdateForm(interaction, client)
                : await runPhotonSetup(interaction, client);
        }

        const deferred = await InteractionHelper.safeDefer(interaction, isSetup ? { flags: MessageFlags.Ephemeral } : {});
        if (!deferred) return;

        if (isSetup) {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
                return await replyUserError(interaction, {
                    type: ErrorTypes.PERMISSION,
                    message: `You need the **Manage Server** permission to use \`/monkex ${subcommand}\`.`,
                });
            }
            return subcommand === 'applications'
                ? await runApplicationsSetup(interaction, client)
                : await runSetup(interaction, client);
        }

        if (subcommand === 'players') {
            return await showPlayers(interaction, client);
        }

        const at = (name) => mentionChannel(interaction.guild, name);
        await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
                title: 'MonkeX',
                description: [
                    'A VR monke game. Swing, climb and survive the horror map.',
                    '',
                    `**Download:** ${at('monkex')}`,
                    '**Players online:** `/monkex players`',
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
