// Reads how many people are playing MonkeX from Photon Cloud.
//
// The bot joins the same "virtual app" as the game (App ID + app version + region), waits for the
// player totals Photon sends to every connected client, then leaves again. While connected it uses
// one of the plan's player slots, so it only stays for a few seconds at a time.

import Photon from 'photon-realtime';
import { ActivityType, ChannelType, PermissionFlagsBits } from 'discord.js';
import { botConfig } from '../config/bot.js';
import { logger } from '../utils/logger.js';
import { getGuildConfig, updateGuildConfig } from './config/guildConfig.js';

const { LoadBalancingClient } = Photon.LoadBalancing;

// The library throws from inside its network callbacks, for example if a connection closes while a
// message is being sent. Uncaught, that would shut down the whole bot. The timeout below still
// reports the failed read.
Photon.Logger.setExceptionHandler((code, message) => {
  logger.debug(`Photon library error ${code}: ${message}`);
  return true;
});

const TIMEOUT_MS = 25_000;
// How long to wait for a second update before trusting the first one.
const SECOND_UPDATE_MS = 8_000;
const CACHE_MS = 60_000;
// Discord allows two channel renames per ten minutes.
const RENAME_INTERVAL_MS = 5.5 * 60_000;

const cache = new Map();
const inFlight = new Map();
const lastRename = new Map();

/** PUN adds its own version to the game version, for example "1.0_2.56". */
export function toPhotonAppVersion(gameVersion = '') {
  return `${gameVersion}_${botConfig.game.photon.punVersion}`;
}

function explainError(code, message) {
  const text = String(message || '');
  if (/32757/.test(text)) return 'Your Photon app is full, so the bot could not get in to count.';
  if (/32756/.test(text)) return 'That region is not turned on for this Photon app.';
  if (/32755/.test(text)) return 'This Photon app only lets in logged-in players. Allow anonymous clients in the Photon Dashboard.';
  if (code === LoadBalancingClient.PeerErrorCode.NameServerAuthenticationFailed
    || code === LoadBalancingClient.PeerErrorCode.MasterAuthenticationFailed) {
    return 'Photon did not accept that App ID. Use the App ID from the PUN or Realtime app, not Voice.';
  }
  if (code === 'timeout') return `Photon connected, but never sent a player count. (Stopped at: ${text})`;
  if (code >= 1000 && code < 2000) {
    return `Photon accepted the App ID, but the region server did not connect. The bot's host may be blocking port 19090. (Error ${code})`;
  }
  return `Could not reach Photon. The bot's host may be blocking port 19093. (Error ${code})`;
}

export function readRegion({ appId, appVersion, region, createClient }) {
  const client = createClient
    ? createClient(appId, appVersion)
    : new LoadBalancingClient(Photon.ConnectionProtocol.Wss, appId, appVersion);
  client.setLogLevel(Photon.LogLevel.OFF);

  return new Promise((resolve, reject) => {
    let settled = false;
    let updates = 0;
    let secondUpdateTimer = null;

    const finish = (error, stats) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(secondUpdateTimer);
      // Let the library finish its own handler before closing the connection.
      setImmediate(() => {
        try { client.disconnect(); } catch { /* already closed */ }
      });
      if (error) reject(error);
      else resolve(stats);
    };

    const fail = (code, message) => {
      const error = new Error(`Photon error ${code}: ${message}`);
      error.userMessage = explainError(code, message);
      finish(error);
    };

    const timer = setTimeout(
      () => fail('timeout', LoadBalancingClient.StateToName(client.state())),
      TIMEOUT_MS,
    );

    client.onError = (code, message) => fail(code, message);
    client.onAppStats = (code, message, stats) => {
      if (code) return fail(code, message);
      updates += 1;
      const inRooms = Number(stats.peerCount) || 0;
      const inMenus = Math.max(0, (Number(stats.masterPeerCount) || 0) - 1);
      const result = { online: inRooms + inMenus, inRooms, rooms: Number(stats.gameCount) || 0 };

      // The first update can be from before the bot was counted, so the second is more exact.
      // An empty game may never send one, so do not wait for it forever.
      if (updates >= 2) return finish(null, result);
      secondUpdateTimer = setTimeout(() => finish(null, result), SECOND_UPDATE_MS);
    };

    if (!client.connectToRegionMaster(region)) fail('connect', 'could not start connecting');
  });
}

export async function readPlayerCount({ appId, appVersion, regions, createClient }) {
  const total = { online: 0, inRooms: 0, rooms: 0 };
  for (const region of regions) {
    const stats = await readRegion({ appId, appVersion, region, createClient });
    for (const key of Object.keys(total)) total[key] += stats[key];
  }
  return { ...total, at: Date.now() };
}

/** Player count for a server, or null if Photon is not set up there. Reuses results under a minute old. */
export async function getPlayerCount(client, guildId, { maxAge = CACHE_MS } = {}) {
  const { photon } = await getGuildConfig(client, guildId);
  if (!photon?.appId) return null;

  const cached = cache.get(guildId);
  if (cached && Date.now() - cached.at < maxAge) return cached;
  if (!inFlight.has(guildId)) {
    inFlight.set(guildId, readPlayerCount(photon)
      .then((result) => {
        cache.set(guildId, result);
        return result;
      })
      .finally(() => inFlight.delete(guildId)));
  }
  return inFlight.get(guildId);
}

export function rememberPlayerCount(guildId, result) {
  cache.set(guildId, result);
}

const counterName = (online) => `🟢┃Players Online: ${online}`;

/** Makes the locked voice channel that shows the count. Returns null if the bot is not allowed to. */
export async function ensureCounterChannel(client, guild, online) {
  const { photon } = await getGuildConfig(client, guild.id);
  const existing = photon?.channelId && guild.channels.cache.get(photon.channelId);
  if (existing) return existing;
  if (!guild.members.me.permissions.has(PermissionFlagsBits.ManageChannels)) return null;

  const channel = await guild.channels.create({
    name: counterName(online),
    type: ChannelType.GuildVoice,
    position: 0,
    permissionOverwrites: [
      { id: guild.id, allow: [PermissionFlagsBits.ViewChannel], deny: [PermissionFlagsBits.Connect] },
      { id: guild.members.me.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect] },
    ],
    reason: 'MonkeX player counter',
  });
  lastRename.set(channel.id, Date.now());
  await updateGuildConfig(client, guild.id, { photon: { ...photon, channelId: channel.id } });
  return channel;
}

function showOnlineStatus(client, online) {
  client.user.setPresence({
    status: botConfig.presence.status,
    activities: [{ name: `${botConfig.game.name} | ${online} online`, type: ActivityType.Playing }],
  });
}

export async function showPlayerCount(client, guild, result) {
  showOnlineStatus(client, result.online);

  const { photon } = await getGuildConfig(client, guild.id);
  const channel = photon?.channelId && guild.channels.cache.get(photon.channelId);
  if (!channel || channel.name === counterName(result.online)) return;
  if (Date.now() - (lastRename.get(channel.id) || 0) < RENAME_INTERVAL_MS) return;
  lastRename.set(channel.id, Date.now());
  await channel.setName(counterName(result.online));
}

/** Scheduled every two minutes. */
export async function updatePlayerCounts(client) {
  for (const guild of client.guilds.cache.values()) {
    try {
      const result = await getPlayerCount(client, guild.id);
      if (result) await showPlayerCount(client, guild, result);
    } catch (error) {
      logger.warn(`Player count update failed in guild ${guild.id}: ${error.message}`);
      // Do not leave an old number on display.
      client.user.setPresence(botConfig.presence);
    }
  }
}
