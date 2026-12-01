// RSVP tallying and the two self-updating posts that carry RSVP buttons: the
// RSVP post a few days out, and the summary the day before.
//
// Split out of dmCheck.js: the scanners post these and the RSVP buttons
// re-render them, so they belong to neither exclusively.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { getActivePlayers, getSettings } from './database.js';
import { today } from './config.js';
import { cid } from './customId.js';
import { formatDateBeautiful, mentionFor } from './format.js';

const RSVP_GROUPS = [
  { status: 'going', label: '✅ **In:**' },
  { status: 'tentative', label: '🤔 **Maybe:**' },
  { status: 'out', label: '❌ **Out:**' },
  { status: 'pending', label: '⏳ **No reply yet:**' }
];

// Active rotation members with a linked Discord account — the people the RSVP
// post is really asking. Anyone else in the channel can still click a button
// and shows up in the list once they do.
export function rosterDiscordIdsForRsvp() {
  return getActivePlayers()
    .map(p => p.discord_id)
    .filter(Boolean)
    .map(String);
}

// Discord IDs by answer. The host counts as in unless they said otherwise;
// asking someone to RSVP to their own night reads oddly. Host first, then
// roster order, so lists don't reshuffle on every click. Non-roster people
// who clicked a button go at the end.
export function groupRsvps(rsvps, expectedDiscordIds = [], hostDiscordId = null) {
  const answers = { ...(rsvps || {}) };
  const host = hostDiscordId ? String(hostDiscordId) : null;
  if (host && !(host in answers)) answers[host] = 'going';

  const ids = new Set([host, ...(expectedDiscordIds || []).map(String), ...Object.keys(answers)]);
  const groups = Object.fromEntries(RSVP_GROUPS.map(g => [g.status, []]));
  for (const id of ids) {
    if (!id) continue;
    groups[answers[id] ?? 'pending']?.push(id);
  }
  return groups;
}

// One line per answer, covering the whole rotation, so everyone can see who's
// coming and who still needs a nudge.
export function formatRsvpSummaryText(rsvps, expectedDiscordIds = [], hostDiscordId = null) {
  const groups = groupRsvps(rsvps, expectedDiscordIds, hostDiscordId);
  const lines = RSVP_GROUPS
    .filter(g => groups[g.status].length > 0)
    .map(g => `${g.label} ${groups[g.status].map(id => `<@${id}>`).join(', ')}`);
  return lines.length > 0 ? lines.join('\n') : 'No RSVPs yet.';
}

// "tonight" / "tomorrow" / "on Tue, 12/1". Worked out at render time, so a
// summary someone clicks on the day itself doesn't still say "tomorrow".
function relativeDay(dateStr) {
  if (dateStr === today(0)) return 'tonight';
  if (dateStr === today(1)) return 'tomorrow';
  return `on ${formatDateBeautiful(dateStr)}`;
}

// Shown on RSVP rows and host DMs only once remote access has a panel URL.
export function buildOpenPanelButton() {
  if (!getSettings().panelUrl) return null;
  return new ButtonBuilder()
    .setCustomId(cid('panel', 'open'))
    .setLabel('Open panel')
    .setStyle(ButtonStyle.Secondary);
}

export function buildRsvpButtons(gameId) {
  const buttons = [
    new ButtonBuilder()
      .setCustomId(cid('rsvp', 'going', gameId))
      .setLabel("I'm in")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(cid('rsvp', 'tentative', gameId))
      .setLabel('Maybe')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(cid('rsvp', 'out', gameId))
      .setLabel("I'm out")
      .setStyle(ButtonStyle.Danger)
  ];
  const panelButton = buildOpenPanelButton();
  if (panelButton) buttons.push(panelButton);
  return new ActionRowBuilder().addComponents(buttons);
}

// No timestamp: it changed on every click, so it read as when the post went
// up but was really when it was last edited. Discord shows both already.
export function buildRsvpEmbed(game) {
  const summaryText = formatRsvpSummaryText(game.rsvps, rosterDiscordIdsForRsvp(), game.playerDiscordId);
  return new EmbedBuilder()
    .setTitle(`Game night RSVP · ${formatDateBeautiful(game.game_date)}`)
    .setColor(0x34495E)
    .setDescription(`Host: ${mentionFor(game)}\n\n${summaryText}`);
}

function rsvpPostLink(game) {
  // Only a post made for this date; one from before the night moved would
  // show the wrong day.
  const post = game.rsvp_post;
  return post?.url && post.game_date === game.game_date ? post.url : null;
}

export function buildSummaryEmbed(game) {
  const summaryText = formatRsvpSummaryText(game.rsvps, rosterDiscordIdsForRsvp(), game.playerDiscordId);
  const url = rsvpPostLink(game);
  const link = url ? `\n\n[Original RSVP post](${url})` : '';
  const day = relativeDay(game.game_date);
  const title = day.startsWith('on ') ? 'Game night' : `Game night ${day}`;
  return new EmbedBuilder()
    .setTitle(`${title} · ${formatDateBeautiful(game.game_date)}`)
    .setColor(0x34495E)
    .setDescription(`Hosted by ${mentionFor(game)}.\n\n${summaryText}${link}`);
}

// Plain message text above the summary. Mentions inside an embed never notify
// anyone, so this is the only part that pings: people who haven't answered,
// and the host when nobody else has said they're coming. Empty when there's
// nothing to nudge.
export function buildSummaryNudge(game) {
  const host = game.playerDiscordId ? String(game.playerDiscordId) : null;
  const groups = groupRsvps(game.rsvps, rosterDiscordIdsForRsvp(), host);
  const day = relativeDay(game.game_date);
  const lines = [];

  const waiting = groups.pending.map(id => `<@${id}>`);
  if (waiting.length > 0) {
    lines.push(`${waiting.join(' ')}, are you in ${day}? Tap a button below.`);
  }

  const hostIsIn = !host || groups.going.includes(host);
  const othersIn = groups.going.filter(id => id !== host).length;
  if (hostIsIn && othersIn === 0) {
    lines.push(`Nobody else is in yet. ${mentionFor(game)}, still on for ${day.replace(/^on /, '')}?`);
  }

  return lines.join('\n');
}

// What a click re-renders, by which post was clicked. The RSVP post's text
// (the reminder line) never changes, so it's left alone; the summary's nudge
// is recomputed so it stops naming people who've answered. Edits never ping.
export function buildRsvpPostUpdate(game, kind) {
  const components = [buildRsvpButtons(game.id)];
  if (kind === 'summary') {
    return { content: buildSummaryNudge(game), embeds: [buildSummaryEmbed(game)], components };
  }
  return { embeds: [buildRsvpEmbed(game)], components };
}

// Edit a post saved with setPost. Returns false when it couldn't be reached.
export async function editPost(client, post, payload) {
  const channel = await client.channels.fetch(post.channel_id);
  if (!channel || !channel.isTextBased()) return false;
  const message = await channel.messages.fetch(post.message_id);
  await message.edit(typeof payload === 'function' ? payload(message) : payload);
  return true;
}
