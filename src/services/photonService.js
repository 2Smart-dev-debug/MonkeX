// Reads how many people are playing MonkeX from Photon Cloud.
//
// The bot stays connected to the same "virtual app" as the game (App ID + app version + region) and
// listens to the player totals and room list Photon sends. This uses one of the plan's player slots.

import Photon from 'photon-realtime';
import { ActivityType, ChannelType, PermissionFlagsBits } from 'discord.js';
import { botConfig } from '../config/bot.js';
import { logger, startupLog } from '../utils/logger.js';
import { getGuildConfig, updateGuildConfig } from './config/guildConfig.js';

const { LoadBalancingClient } = Photon.LoadBalancing;

// The library throws from inside its network callbacks, for example if a connection closes while a
// message is being sent. Uncaught, that would shut down the whole bot. The timeout below still
// reports the failed read.
Photon.Logger.setExceptionHandler((code, message) => {
  logger.debug(`Photon library error ${code}: ${message}`);
  return true;
});

const OPEN_TIMEOUT_MS = 20_000;
const MIN_RETRY_MS = 30_000;
const MAX_RETRY_MS = 10 * 60_000;
const QUIET_LIMIT_MS = 10 * 60_000;
// Discord allows two channel renames per ten minutes.
const RENAME_INTERVAL_MS = 5.5 * 60_000;

const watchers = new Map();
const lastRename = new Map();

/**
 * PUN 2.56 sends the App Version from PhotonServerSettings as it is, even when it is empty. Settings
 * saved before this was fixed have the PUN version added ("_2.56"), so that part is removed.
 */
const toSentVersion = (appVersion = '') => appVersion.replace(/_2\.\d+$/, '');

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

/** One long-lived connection to one Photon region. It never joins a room, so players do not see it. */
class PhotonRegion {
  constructor({ appId, appVersion, region, createClient }) {
    Object.assign(this, { appId, appVersion, region, createClient });
    this.retryMs = MIN_RETRY_MS;
    this.stopped = false;
    this.lastError = null;
    this.waiters = new Set();
    this.open();
  }

  open() {
    this.stats = null;
    this.hasRoomList = false;
    this.ready = false;
    this.lastMessageAt = Date.now();

    const client = this.createClient
      ? this.createClient(this.appId, this.appVersion)
      : new LoadBalancingClient(Photon.ConnectionProtocol.Wss, this.appId, this.appVersion);
    this.client = client;
    client.setLogLevel(Photon.LogLevel.OFF);

    // Events from a connection that was already replaced are ignored.
    const live = (handler) => (...args) => {
      if (this.client === client && !this.stopped) handler(...args);
    };
    client.onError = live((code, message) => this.fail(code, message));
    client.onAppStats = live((code, message, stats) => {
      if (code) return;
      this.stats = stats;
      const summary = `${stats.peerCount} in rooms, ${stats.masterPeerCount} connected, ${stats.gameCount} rooms`;
      if (summary !== this.lastSummary) startupLog(`Photon ${this.region}: ${summary}`);
      this.lastSummary = summary;
      this.received();
    });
    client.onRoomList = live(() => { this.hasRoomList = true; this.received(); });
    client.onRoomListUpdate = live(() => this.received());

    clearTimeout(this.openTimer);
    this.openTimer = setTimeout(live(() => {
      if (this.stats || this.hasRoomList) this.markReady();
      else this.fail('timeout', LoadBalancingClient.StateToName(client.state()));
    }), OPEN_TIMEOUT_MS);
    this.openTimer.unref?.();

    if (!client.connectToRegionMaster(this.region)) this.fail('connect', 'could not start connecting');
  }

  received() {
    this.lastMessageAt = Date.now();
    this.lastError = null;
    this.retryMs = MIN_RETRY_MS;
    if (this.stats && this.hasRoomList) this.markReady();
  }

  markReady() {
    this.ready = true;
    clearTimeout(this.openTimer);
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters.clear();
  }

  fail(code, message) {
    const error = new Error(`Photon error ${code}: ${message}`);
    error.userMessage = explainError(code, message);
    this.lastError = error;
    this.ready = false;
    this.close();
    for (const waiter of this.waiters) waiter.reject(error);
    this.waiters.clear();

    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), this.retryMs);
    this.retryTimer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  close() {
    clearTimeout(this.openTimer);
    const old = this.client;
    this.client = null;
    // Let the library finish its own handler before closing the connection.
    if (old) setImmediate(() => { try { old.disconnect(); } catch { /* already closed */ } });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.close();
  }

  whenReady() {
    if (this.ready) return Promise.resolve();
    if (this.lastError) return Promise.reject(this.lastError);
    return new Promise((resolve, reject) => this.waiters.add({ resolve, reject }));
  }

  /** Reconnects if Photon has gone quiet, in case the connection died without saying so. */
  checkAlive() {
    if (this.ready && Date.now() - this.lastMessageAt > QUIET_LIMIT_MS) {
      this.close();
      this.open();
    }
  }

  count() {
    // Totals cover everyone but arrive about once a minute, and the first one can be empty.
    // The room list is live but leaves out hidden rooms and players in menus. Use whichever saw more.
    const rooms = (this.client?.availableRooms?.() || []).filter((room) => !room.removed && room.playerCount > 0);
    const listed = rooms.reduce((sum, room) => sum + room.playerCount, 0);
    const inRooms = Math.max(Number(this.stats?.peerCount) || 0, listed);
    const inMenus = Math.max(0, (Number(this.stats?.masterPeerCount) || 0) - 1); // minus the bot
    return {
      online: inRooms + inMenus,
      inRooms,
      rooms: Math.max(Number(this.stats?.gameCount) || 0, rooms.length),
    };
  }
}

const watcherKey = ({ appId, appVersion, regions }) => JSON.stringify([appId, toSentVersion(appVersion), regions]);

export class PhotonWatcher {
  constructor({ appId, appVersion: savedVersion, regions, createClient }) {
    const appVersion = toSentVersion(savedVersion);
    this.key = watcherKey({ appId, appVersion, regions });
    this.regions = regions.map((region) => new PhotonRegion({ appId, appVersion, region, createClient }));
  }

  async read() {
    await Promise.all(this.regions.map((region) => region.whenReady()));
    const total = { online: 0, inRooms: 0, rooms: 0, at: Date.now() };
    for (const region of this.regions) {
      const count = region.count();
      total.online += count.online;
      total.inRooms += count.inRooms;
      total.rooms += count.rooms;
    }
    return total;
  }

  checkAlive() { this.regions.forEach((region) => region.checkAlive()); }

  stop() { this.regions.forEach((region) => region.stop()); }
}

/** Tries new settings. Throws an error with a userMessage if they do not work. */
export async function connectPhoton(photon) {
  const watcher = new PhotonWatcher(photon);
  try {
    return { watcher, result: await watcher.read() };
  } catch (error) {
    watcher.stop();
    throw error;
  }
}

/** Keeps a tested connection as the one used for this server. */
export function usePhotonWatcher(guildId, watcher) {
  watchers.get(guildId)?.stop();
  watchers.set(guildId, watcher);
}

/** Player count for a server, or null if Photon is not set up there. */
export async function getPlayerCount(client, guildId) {
  const { photon } = await getGuildConfig(client, guildId);
  if (!photon?.appId) return null;

  let watcher = watchers.get(guildId);
  if (!watcher || watcher.key !== watcherKey(photon)) {
    watcher = new PhotonWatcher(photon);
    usePhotonWatcher(guildId, watcher);
  }
  watcher.checkAlive();
  return watcher.read();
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

/** Scheduled every minute. */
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
