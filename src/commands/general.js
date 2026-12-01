// Public, ungated commands: /schedule, /panel, and /help.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from 'discord.js';
import * as db from '../database.js';
import { formatDateBeautiful, chunkToFields, mentionFor } from '../format.js';
import {
  checkPanelAccess,
  createMemberLookup,
  mintLinkToken
} from '../web/auth.js';

export async function cmdSchedule(interaction) {
  const allSchedule = db.getSchedule();

  const pending = allSchedule
    .filter(s => s.status === 'pending')
    .sort((a, b) => a.game_date.localeCompare(b.game_date));

  const embed = new EmbedBuilder()
    .setTitle('Hosting Schedule')
    .setColor(0x34495E)
    .setTimestamp();

  if (pending.length === 0) {
    embed.setDescription('No upcoming game nights scheduled. Use `/update new` to start a rotation.');
  } else {
    const upcomingLines = pending.map((s, index) => {
      const prefix = index === 0 ? '➡️ ' : '• ';
      return `${prefix}**${formatDateBeautiful(s.game_date)}** — Host: ${mentionFor(s)}`;
    });
    embed.addFields(...chunkToFields(`${pending.length} upcoming`, upcomingLines));
  }

  return interaction.reply({ embeds: [embed] });
}

// Shared handler for both `/panel` and the "Open panel" button on RSVP posts
// and host DMs. In a guild channel the reply is ephemeral; in DMs it is a
// normal reply (already private).
export async function handlePanelRequest(interaction, { lookupMember, mintToken = mintLinkToken } = {}) {
  const inGuild = Boolean(interaction.inGuild?.() ?? interaction.guildId);
  const replyFlags = inGuild ? { flags: MessageFlags.Ephemeral } : {};
  const settings = db.getSettings();

  if (!settings.panelUrl) {
    return interaction.reply({
      content: "Remote access isn't set up yet. Set a panel address under **Settings → Remote access** from the home network first.",
      ...replyFlags
    });
  }

  if (!settings.announcementsChannel) {
    return interaction.reply({
      content: "Remote access isn't ready yet — no announcements channel is set, so I don't know which server to check. Run `/admin config` or set one under Settings.",
      ...replyFlags
    });
  }

  const accessMode = settings.panelAccess || 'everyone';
  if (accessMode === 'off') {
    return interaction.reply({
      content: 'Remote access to the panel is currently turned off.',
      ...replyFlags
    });
  }
  if (accessMode === 'role' && !settings.panelRoleId) {
    return interaction.reply({
      content: "Remote access is restricted to a role, but no role is selected yet. Pick one under **Settings → Remote access** from the home network.",
      ...replyFlags
    });
  }

  await interaction.deferReply(replyFlags);

  const result = await checkPanelAccess({
    userId: interaction.user.id,
    settings,
    lookupMember: lookupMember || createMemberLookup(interaction.client),
    bypassCache: true
  });

  if (!result.allowed) {
    let content;
    if (result.reason === 'discord_error') {
      content = "Couldn't reach Discord right now to check your access. Try again in a moment.";
    } else if (result.reason === 'off') {
      content = 'Remote access to the panel is currently turned off.';
    } else if (result.reason === 'role_missing') {
      content = "Remote access is set to a role that no longer exists. Pick a role under **Settings → Remote access** from the home network.";
    } else if (result.reason === 'missing_role') {
      content = result.roleName
        ? `You don't have access to the panel — you need the **${result.roleName}** role.`
        : "You don't have access to the panel.";
    } else if (result.reason === 'not_member') {
      content = result.guildName
        ? `You don't have access to the panel — you need to be a member of **${result.guildName}**.`
        : "You don't have access to the panel.";
    } else {
      content = "Remote access isn't available right now. Check that the announcements channel is configured.";
    }
    return interaction.editReply({ content });
  }

  const token = mintToken(interaction.user.id);
  const linkUrl = `${settings.panelUrl}/login?t=${encodeURIComponent(token)}`;
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel('Open panel ↗')
      .setStyle(ButtonStyle.Link)
      .setURL(linkUrl)
  );

  return interaction.editReply({
    content: 'Tap below to open the control panel. This link works once and expires in 10 minutes.',
    components: [row]
  });
}

export async function cmdPanel(interaction) {
  return handlePanelRequest(interaction);
}

export async function cmdHelp(interaction) {
  const embed = new EmbedBuilder()
    .setTitle('Bot Guide & Commands')
    .setColor(0x34495E)
    .setDescription(
      'A utility bot to schedule and coordinate host rotations for board game nights.'
    )
    .addFields(
      {
        name: 'Everyone',
        value: '• `/schedule` — See who is hosting and when.\n' +
          '• `/games name: <name>` — Search the library. Owned only, expansions hidden, unless you say otherwise.\n' +
          '• `/panel` — Get a one-time sign-in link to the web control panel.\n' +
          '• `/player list` — View the roster.\n' +
          '• `/help` — This guide.'
      },
      {
        name: 'Roster — needs Manage Server',
        value: '• `/player add name: <name> user: <@user>` — Add a player.\n' +
          '• `/player link name: <name> user: <@user>` — Link or unlink a Discord account.\n' +
          '• `/player toggle name: <name>` — Active/inactive (inactive players are skipped when randomizing).\n' +
          '• `/player remove name: <name>` — Remove a player and clear their slots.'
      },
      {
        name: 'Rotation — needs Manage Server',
        value: '• `/update new start_date: <date>` — **Replaces** the pending schedule with a fresh shuffle.\n' +
          '• `/update add` — Appends another shuffled rotation to the end.\n' +
          '• `/update done player: <name> status: <completed|skipped>` — Mark a night.\n' +
          '• `/update swap player1: <name> player2: <name>` — Trade two dates.\n' +
          '• `/update edit` — Step through entries to change dates/hosts or delete.\n' +
          '• `/update clear` — Drop all pending games (roster and history are kept).'
      },
      {
        name: 'Admin — needs Administrator',
        value: '• `/admin config` — Set the announcement/notification channels, daily `reminder_time` (HH:MM), and `timezone`.\n' +
          '• `/admin status` — Diagnostics and database status.\n' +
          '• `/admin scan type: <checkin|reminders|claims|all>` — Run the background scanners now.'
      },
      {
        name: '\u200b',
        value: '**The bot also messages you. Here is what each button does.**'
      },
      {
        name: 'Hosting notice — DM, 3 days before your night',
        value: '• **Swap with…** to trade dates.\n' +
          '• **I\'m out** to request a swap from the group. If no one swaps night is canceled and ' +
          'and the schedule shifts.\n' +
          '• **Remove me** to leave the rotation. Use `/player toggle` to come back.'
      },
      {
        name: 'Host needed — channel post, after someone uses “I\'m out”',
        value: '• **I\'ll host it** to swap with your next night. ' +
          'A straight trade: no other dates move. You have to be on the roster to claim.'
      },
      {
        name: 'RSVP post — channel, 3 days before each night',
        value: '• **I\'m in** / **Maybe** / **I\'m out**. Change your answer any time by clicking again.'
      },
      {
        name: 'Host check-in — DM, the morning after your night',
        value: '• **Yes, I hosted** asks you to log your plays and is posted to BGG from the admin\'s account\n' +
          '• **Skipped / Rescheduled** keeps your turn for the next week.'
      },
      {
        name: 'Tip',
        value: 'Player names and dates autocomplete.'
      }
    )
    .setFooter({ text: 'Board Game Rotation Bot' })
    .setTimestamp();

  return interaction.reply({ embeds: [embed] });
}
