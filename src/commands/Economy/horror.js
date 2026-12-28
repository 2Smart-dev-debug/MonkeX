import { SlashCommandBuilder } from 'discord.js';
import { createEmbed } from '../../utils/embeds.js';
import { getEconomyData, setEconomyData } from '../../utils/economy.js';
import { withErrorHandling, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

const HORROR_COOLDOWN = 45 * 60 * 1000;

const HORROR_ACTIVITIES = [
    { name: "Peek Through the Portal", min: 120, max: 450, risk: 0.2 },
    { name: "Explore the Dark Hallway", min: 220, max: 700, risk: 0.25 },
    { name: "Search the Facility", min: 320, max: 900, risk: 0.3 },
    { name: "Grab the Hidden Crate", min: 550, max: 1400, risk: 0.35 },
    { name: "Outrun the Monster", min: 850, max: 2200, risk: 0.4 },
];

const POSITIVE_OUTCOMES = [
    "You found a stash of coins behind a locked door.",
    "The monster never saw you, and you left with full pockets.",
    "You made it back through the portal with a huge haul.",
    "You sold what you found at the cosmetics shop.",
];

const FINE_OUTCOMES = [
    "You broke a lamp on the way in and had to pay for it.",
    "You set off the alarm and paid to have it reset.",
    "You got lost and paid another monke to lead you out.",
];

const ROBBED_OUTCOMES = [
    "The monster caught you and shook the coins out of your pockets.",
    "Another monke grabbed your loot and swung away.",
    "You dropped your bag while running from the monster.",
];

const LOSS_OUTCOMES = [
    "Your flashlight died and you left some coins behind.",
    "You ran out scared and dropped coins on the way.",
    "Every room was empty, and the batteries were not cheap.",
];

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomChoice(items) {
    return items[Math.floor(Math.random() * items.length)];
}

function resolveOutcome(activity, wallet) {
    const successChance = Math.max(0.35, 0.55 - activity.risk * 0.2);
    const fineChance = 0.22;
    const robbedChance = 0.2;
    const roll = Math.random();

    if (roll < successChance) {
        const amount = randomInt(activity.min, activity.max);
        return {
            type: 'payout',
            delta: amount,
            message: randomChoice(POSITIVE_OUTCOMES),
            title: `${activity.name} - Payout`
        };
    }

    const remainingAfterSuccess = roll - successChance;

    if (remainingAfterSuccess < fineChance) {
        const maxFine = Math.min(wallet, Math.max(150, Math.floor(activity.max * 0.4)));
        const minFine = Math.min(maxFine, Math.max(50, Math.floor(activity.min * 0.2)));
        const amount = maxFine > 0 ? randomInt(minFine, maxFine) : 0;
        return {
            type: 'fine',
            delta: -amount,
            message: randomChoice(FINE_OUTCOMES),
            title: `${activity.name} - Fined`
        };
    }

    if (remainingAfterSuccess < fineChance + robbedChance) {
        const maxRobbed = Math.min(wallet, Math.max(200, Math.floor(wallet * 0.35)));
        const minRobbed = Math.min(maxRobbed, Math.max(75, Math.floor(wallet * 0.1)));
        const amount = maxRobbed > 0 ? randomInt(minRobbed, maxRobbed) : 0;
        return {
            type: 'robbed',
            delta: -amount,
            message: randomChoice(ROBBED_OUTCOMES),
            title: `${activity.name} - Robbed`
        };
    }

    const maxLoss = Math.min(wallet, Math.max(100, Math.floor(activity.max * 0.3)));
    const minLoss = Math.min(maxLoss, Math.max(40, Math.floor(activity.min * 0.15)));
    const amount = maxLoss > 0 ? randomInt(minLoss, maxLoss) : 0;
    return {
        type: 'loss',
        delta: -amount,
        message: randomChoice(LOSS_OUTCOMES),
        title: `${activity.name} - Loss`
    };
}

export default {
    data: new SlashCommandBuilder()
        .setName('horror')
        .setDescription('Sneak into the MonkeX horror map for a random payout or loss'),

    execute: withErrorHandling(async (interaction, config, client) => {
        const deferred = await InteractionHelper.safeDefer(interaction);
        if (!deferred) return;

            const userId = interaction.user.id;
            const guildId = interaction.guildId;
            const now = Date.now();

            logger.debug(`[ECONOMY] Horror command started for ${userId}`, { userId, guildId });

            const userData = await getEconomyData(client, guildId, userId);

            if (!userData) {
                throw createError(
                    "Failed to load economy data for horror command",
                    ErrorTypes.DATABASE,
                    "Failed to load your economy data. Please try again later.",
                    { userId, guildId }
                );
            }

            // The stored key names come from the command this replaced. They are kept so saved stats still work.
            const lastSlut = userData.lastSlut || 0;

            if (now - lastSlut < HORROR_COOLDOWN) {
                const remainingTime = lastSlut + HORROR_COOLDOWN - now;
                throw createError(
                    "Horror cooldown active",
                    ErrorTypes.RATE_LIMIT,
                    `You need to wait before you can go back in! Try again in **${Math.ceil(remainingTime / 60000)}** minutes.`,
                    { timeRemaining: remainingTime, cooldownType: 'horror' }
                );
            }

            const activity = randomChoice(HORROR_ACTIVITIES);

            const outcome = resolveOutcome(activity, userData.wallet || 0);

            userData.lastSlut = now;
            userData.totalSluts = (userData.totalSluts || 0) + 1;
            userData.totalSlutEarnings = (userData.totalSlutEarnings || 0) + Math.max(0, outcome.delta);
            userData.totalSlutLosses = (userData.totalSlutLosses || 0) + Math.max(0, -outcome.delta);

            if (outcome.type !== 'payout') {
                userData.failedSluts = (userData.failedSluts || 0) + 1;
            }

            userData.wallet = Math.max(0, (userData.wallet || 0) + outcome.delta);

            await setEconomyData(client, guildId, userId, userData);

            logger.info(`[ECONOMY_TRANSACTION] Horror run resolved`, {
                userId,
                guildId,
                activity: activity.name,
                outcomeType: outcome.type,
                amountDelta: outcome.delta,
                newWallet: userData.wallet,
                timestamp: new Date().toISOString()
            });

            const amountLabel = `${outcome.delta >= 0 ? '+' : '-'}$${Math.abs(outcome.delta).toLocaleString()}`;
            const summaryLines = [
                `${outcome.message}`,
                `💸 **Net Result:** ${amountLabel}`,
                `💳 **Current Balance:** $${userData.wallet.toLocaleString()}`,
                `📊 **Total Runs:** ${userData.totalSluts}`,
                `💵 **Total Earned:** $${(userData.totalSlutEarnings || 0).toLocaleString()}`,
                `🧾 **Total Lost:** $${(userData.totalSlutLosses || 0).toLocaleString()}`
            ];

            const embed = createEmbed({
                title: outcome.title,
                description: summaryLines.join('\n'),
                color: outcome.delta >= 0 ? 'success' : 'error',
                timestamp: true
            });

            await InteractionHelper.safeEditReply(interaction, { embeds: [embed] });
    }, { command: 'horror' })
};