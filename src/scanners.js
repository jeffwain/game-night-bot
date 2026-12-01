// The background scans. Each runs on a timer (see index.js and
// reminderScheduler.js) and is also invocable on demand via /admin scan.
//
// Every runner returns { scannedAt, foundCount, results } so /admin scan can
// report what it did without knowing anything about the individual scan.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import * as db from './database.js';
import { today } from './config.js';
import { formatDateBeautiful, buildPostponeEmbed } from './format.js';
import { announceToPublicChannel } from './announce.js';
import { cid } from './customId.js';
import {
  buildOpenPanelButton,
  buildRsvpButtons,
  buildRsvpEmbed,
  buildSummaryEmbed,
  buildSummaryNudge,
  editPost
} from './rsvp.js';
import { CLAIM_DEADLINE_DAYS_BEFORE, closeClaimCall } from './hostCalls.js';

// Read by /admin status. `export let` is a live binding, so importers see each
// update rather than the value at import time.
export let lastDmCheckTime = null;

// 1. DM CHECK-IN RUNNER (POST-GAME NIGHT STATUS CHECKS)
export async function runDmCheck(client) {
  lastDmCheckTime = new Date();
  const todayStr = today();
  const pendingGames = db.getPendingUnnotifiedPastGames(todayStr);
  const results = [];

  for (const game of pendingGames) {
    const gameId = game.id;
    const playerName = game.playerName;
    const discordId = game.playerDiscordId;
    const gameDate = game.game_date;

    if (!discordId) {
      console.log(`Game ID ${gameId} for ${playerName} has no linked Discord account. Skipping DM.`);
      let announced = false;
      const channelId = db.getSettings().announcementsChannel;
      if (channelId) {
        try {
          const channel = await client.channels.fetch(channelId);
          if (channel && channel.isTextBased()) {
            const embed = new EmbedBuilder()
              .setTitle('Game Night Review Required')
              .setColor(0xF39C12)
              .setDescription(`**${playerName}**'s game night on **${formatDateBeautiful(gameDate)}** passed with no Discord link. Mark it with \`/update done player: ${playerName}\`.`)
              .setTimestamp();
            await channel.send({ embeds: [embed] });
            announced = true;
          }
        } catch (err) {
          console.error(`Failed to post public fallback notification for ${playerName}:`, err.message);
        }
      }

      db.markGameAsNotified(gameId);
      results.push({
        playerName,
        gameDate,
        status: 'unlinked',
        detail: announced ? 'Public channel reminder posted' : 'No channel set for fallback alert'
      });
      continue;
    }

    try {
      const user = await client.users.fetch(discordId);
      if (!user) {
        console.warn(`Could not find Discord user with ID ${discordId} for player ${playerName}`);
        results.push({
          playerName,
          gameDate,
          status: 'error',
          detail: `Discord account not found`
        });
        continue;
      }

      const embed = new EmbedBuilder()
        .setTitle('Host Check-in')
        .setColor(0x34495E)
        .setDescription(`Did you host game night on **${formatDateBeautiful(gameDate)}**?`)
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId(cid('checkin', 'yes', gameId))
          .setLabel('Yes, I hosted')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(cid('checkin', 'skip', gameId))
          .setLabel('Skipped / Rescheduled')
          .setStyle(ButtonStyle.Danger)
      );

      await user.send({ embeds: [embed], components: [row] });
      console.log(`Successfully sent host check-in DM to ${playerName} (${user.tag}) for game date ${gameDate}`);

      db.markGameAsNotified(gameId);
      results.push({
        playerName,
        gameDate,
        status: 'dm_sent',
        detail: `DM sent to ${user.username}`
      });
    } catch (err) {
      console.error(`Failed to send DM to ${playerName} (ID: ${discordId}):`, err.message);
      let fallbackPosted = false;

      const channelId = db.getSettings().announcementsChannel;
      if (channelId) {
        try {
          const channel = await client.channels.fetch(channelId);
          if (channel && channel.isTextBased()) {
            const embed = new EmbedBuilder()
              .setTitle('Game Night Review Required')
              .setColor(0xF39C12)
              .setDescription(`Couldn't DM <@${discordId}> about **${formatDateBeautiful(gameDate)}**. Mark it with \`/update done player: ${playerName}\`.`)
              .setTimestamp();
            await channel.send({ embeds: [embed] });
            fallbackPosted = true;
          }
        } catch (postErr) {
          console.error(`Failed to post public fallback notification for blocked DM:`, postErr.message);
        }
      }
      db.markGameAsNotified(gameId);
      results.push({
        playerName,
        gameDate,
        status: 'dm_failed',
        detail: `DM blocked. ${fallbackPosted ? 'Public alert posted.' : 'No public channel configured.'}`
      });
    }
  }

  return {
    scannedAt: lastDmCheckTime,
    foundCount: pendingGames.length,
    results
  };
}

// 2. UPCOMING GAME NIGHT REMINDER SCANNER
// Checks for scheduled pending game nights exactly 3 days in the future, posts public RSVPs, DMs host
export async function runUpcomingReminderCheck(client) {
  // Close out posts for nights that moved before a new RSVP post for the same
  // night replaces the saved one and the old post can no longer be found.
  await runRsvpPostSweep(client);

  const targetDate = today(3);
  const upcomingGames = db.getPendingUnremindedGamesForDate(targetDate);
  const results = [];

  for (const game of upcomingGames) {
    const gameId = game.id;
    const playerName = game.playerName;
    const discordId = game.playerDiscordId;
    const gameDate = game.game_date;

    const channelId = db.getSettings().announcementsChannel;
    const notificationsChannelId = db.getSettings().notificationsChannel || channelId;
    let announced = false;

    const hostMention = discordId ? `<@${discordId}>` : `**${playerName}**`;
    const reminderLine = `🎲 **Game night reminder!** ${hostMention} is hosting on **${formatDateBeautiful(gameDate)}**.`;
    // One post when both settings point at the same channel; two back-to-back
    // posts about the same night just repeated each other.
    const combined = notificationsChannelId === channelId;

    // 0. Post plain-text notification to the notifications channel
    if (notificationsChannelId && !combined) {
      try {
        const notifChannel = await client.channels.fetch(notificationsChannelId);
        if (notifChannel && notifChannel.isTextBased()) {
          await notifChannel.send(reminderLine);
        }
      } catch (err) {
        console.error(`Failed to post plain-text upcoming reminder:`, err.message);
      }
    }

    // 1. Post the public self-updating RSVP embed to the announcements channel
    if (channelId) {
      try {
        const channel = await client.channels.fetch(channelId);
        if (channel && channel.isTextBased()) {
          const rsvpMessage = await channel.send({
            content: combined ? reminderLine : undefined,
            embeds: [buildRsvpEmbed(game)],
            components: [buildRsvpButtons(gameId)]
          });
          db.setPost(gameId, 'rsvp', rsvpMessage);
          announced = true;
        }
      } catch (err) {
        console.error(`Failed to post public upcoming RSVP reminder for ${playerName}:`, err.message);
      }
    }

    // 2. DM the host with scheduling adjustment controls
    if (discordId) {
      try {
        const user = await client.users.fetch(discordId);
        if (user) {
          const hostEmbed = new EmbedBuilder()
            .setTitle('Hosting Notice')
            .setColor(0x34495E)
            .setDescription(
              `You're up for game night on **${formatDateBeautiful(gameDate)}** (3 days out).\n\n` +
              `Drop what you're playing — and any teach videos — in the channel when you get a chance.\n\n` +
              `Can't make it?\n` +
              `• **Swap with…** — trade dates with another upcoming host. Only you two move.\n` +
              `• **I'm out** — ask the channel to cover. Unclaimed by the day before, the night is off ` +
              `and the schedule moves back a week with you still up first.\n` +
              `• **Remove me** — leave the rotation for good; everyone after moves up a week.`
            )
            .setTimestamp();

          const hostButtons = [
            new ButtonBuilder()
              .setCustomId(cid('host', 'swap', gameId))
              .setLabel('Swap with...')
              .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
              .setCustomId(cid('host', 'out', gameId))
              .setLabel("I'm out")
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder()
              .setCustomId(cid('host', 'remove', gameId))
              .setLabel('Remove me')
              .setStyle(ButtonStyle.Danger)
          ];
          const panelButton = buildOpenPanelButton();
          if (panelButton) hostButtons.push(panelButton);
          const hostRow = new ActionRowBuilder().addComponents(hostButtons);

          await user.send({ embeds: [hostEmbed], components: [hostRow] });
          console.log(`Sent personal host options DM to ${playerName}`);
        }
      } catch (err) {
        console.error(`Failed to send personal host options DM to ${playerName}:`, err.message);
      }
    }

    db.markGameAsReminded(gameId);
    results.push({
      playerName,
      gameDate,
      status: announced ? 'reminded' : 'skipped_no_channel',
      detail: announced ? `Announced in public channel & DM sent` : `No public channel configured`
    });
  }

  return {
    scannedAt: new Date(),
    foundCount: upcomingGames.length,
    results
  };
}

// 2b. UNCLAIMED OPEN NIGHT SWEEP
// Must run BEFORE the attendance summary: a night that times out here is
// cancelled, and the summary must not go on to advertise a host who bowed out.
export async function runUnclaimedGameCheck(client) {
  const cutoff = today(CLAIM_DEADLINE_DAYS_BEFORE);
  const due = db.getUnclaimedGamesDueBy(cutoff);
  const results = [];

  for (const game of due) {
    // Read the claim post's location before postponing -- postponeGameAndShift
    // clears those fields off the entry.
    const claimChannelId = game.claim_channel_id;
    const claimMessageId = game.claim_message_id;

    let result;
    try {
      result = db.postponeGameAndShift(game.id);
    } catch (err) {
      console.error(`Failed to postpone unclaimed game ${game.id}:`, err.message);
      results.push({
        playerName: game.playerName,
        gameDate: game.game_date,
        status: 'error',
        detail: err.message
      });
      continue;
    }

    const embed = buildPostponeEmbed(
      result,
      `Nobody could take **${formatDateBeautiful(result.skipped.game_date)}**, so there's no game night that week.`
    );

    await closeClaimCall(client, claimChannelId, claimMessageId, embed);
    await announceToPublicChannel(client, embed);

    results.push({
      playerName: result.skipped.playerName,
      gameDate: result.skipped.game_date,
      status: 'postponed',
      detail: `Unclaimed — rotation moved back to ${formatDateBeautiful(result.rescheduled.game_date)}`
    });
  }

  return {
    scannedAt: new Date(),
    foundCount: due.length,
    results
  };
}

// 3. ATTENDANCE SUMMARY REMINDER (1 DAY BEFORE GAME NIGHT)
export async function runAttendanceSummaryCheck(client) {
  const tomorrowStr = today(1);
  const tomorrowGames = db.getPendingGamesForDate(tomorrowStr);
  const results = [];

  for (const game of tomorrowGames) {
    if (game.summary_sent) continue;

    const gameId = game.id;
    const playerName = game.playerName;
    const gameDate = game.game_date;

    const channelId = db.getSettings().announcementsChannel;
    let announced = false;

    if (channelId) {
      try {
        const channel = await client.channels.fetch(channelId);
        if (channel && channel.isTextBased()) {
          const summaryMessage = await channel.send({
            content: buildSummaryNudge(game) || undefined,
            embeds: [buildSummaryEmbed(game)],
            components: [buildRsvpButtons(gameId)]
          });
          db.setPost(gameId, 'summary', summaryMessage);
          announced = true;
        }
      } catch (err) {
        console.error(`Failed to post attendance summary for ${playerName}:`, err.message);
      }
    }

    db.markSummarySent(gameId);
    results.push({
      playerName,
      gameDate,
      status: announced ? 'summary_posted' : 'skipped_no_channel',
      detail: announced ? 'Tomorrow summary posted' : 'No public channel configured'
    });
  }

  return {
    scannedAt: new Date(),
    foundCount: results.length,
    results
  };
}

// 4. CLOSE OLD RSVP POSTS
// Strips the buttons off RSVP and summary posts once their night is over,
// called off, or moved, so nobody answers a post that no longer means
// anything. Edits only, never a new post or a ping.
const POST_KINDS = ['rsvp', 'summary'];
// Unknown channel, unknown message, missing access: the post is gone or out
// of reach for good, so stop trying. Anything else is retried next scan.
const GONE_FOR_GOOD = new Set([10003, 10008, 50001]);

function closingNote(game, post, todayStr) {
  if (game.status === 'skipped') return 'This night was called off.';
  if (post.game_date !== game.game_date) return `This night moved to ${formatDateBeautiful(game.game_date)}.`;
  if (game.status !== 'pending' || game.game_date < todayStr) return 'This night has passed. RSVPs are closed.';
  return null;
}

export async function runRsvpPostSweep(client) {
  const todayStr = today();
  const results = [];

  for (const game of db.getSchedule()) {
    for (const kind of POST_KINDS) {
      const post = game[`${kind}_post`];
      if (!post) continue;
      const note = closingNote(game, post, todayStr);
      if (!note) continue;

      let detail;
      try {
        await editPost(client, post, (message) => ({
          // The summary's text pings people to answer; that's done with.
          ...(kind === 'summary' ? { content: '' } : {}),
          embeds: message.embeds.slice(0, 1).map(e => EmbedBuilder.from(e).setFooter({ text: note })),
          components: []
        }));
        detail = `Closed the ${kind} post: ${note}`;
      } catch (err) {
        if (!GONE_FOR_GOOD.has(err.code)) {
          console.error(`Failed to close ${kind} post for game ${game.id}:`, err.message);
          continue;
        }
        detail = `The ${kind} post is gone; forgot it`;
      }

      db.clearPost(game.id, kind);
      results.push({ playerName: game.playerName, gameDate: post.game_date, status: 'closed', detail });
    }
  }

  return {
    scannedAt: new Date(),
    foundCount: results.length,
    results
  };
}
