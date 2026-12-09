// ============================================================
//  CTXE - Minecraft SMP Discord Bot
//  Moderation (ban/kick/timeout), channel lock, giveaways, MC status
// ============================================================
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// ------------------------------------------------------------
//  SETTINGS
//  Best: set these as environment variables on your host, or in a
//  ".env" file on the host. If you type them here instead, your
//  GitHub repo MUST be private (Discord resets leaked tokens).
// ------------------------------------------------------------
const CONFIG = {
  TOKEN: '',
  CLIENT_ID: '',
  GUILD_ID: '', // optional, your server ID (makes commands show up instantly)
  MC_IP: '', // optional, e.g. play.yourserver.com
  MC_NAME: 'Minecraft SMP',
};

// Tiny built-in .env reader (no extra packages needed)
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
    }
  }
} catch {
  /* ignore */
}

// Auto-install discord.js if the host didn't do it already
try {
  require.resolve('discord.js');
} catch {
  console.log('discord.js not found, installing it now (this takes a minute)...');
  execSync('npm install discord.js@14 --no-audit --no-fund', { cwd: __dirname, stdio: 'inherit' });
}

const {
  Client,
  Events,
  GatewayIntentBits,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
  REST,
  Routes,
  MessageFlags,
} = require('discord.js');

const TOKEN = process.env.TOKEN || CONFIG.TOKEN;
const CLIENT_ID = process.env.CLIENT_ID || CONFIG.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID || CONFIG.GUILD_ID || null;
const MC_IP = process.env.MC_IP || CONFIG.MC_IP || null;
const MC_NAME = process.env.MC_NAME || CONFIG.MC_NAME || 'Minecraft SMP';

if (!TOKEN || !CLIENT_ID) {
  console.error('Missing TOKEN or CLIENT_ID. Set them in your environment variables or .env file.');
  process.exit(1);
}

const COLOR = 0x57f287;
const COLOR_RED = 0xed4245;
const COLOR_GREY = 0x95a5a6;
const EPHEMERAL = MessageFlags.Ephemeral;

// ------------------------------------------------------------
//  Tiny JSON "database" (giveaways + staff role per server)
// ------------------------------------------------------------
const DATA_FILE = path.join(__dirname, 'data.json');
let data = { staffRoles: {}, giveaways: {} };

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      data = { staffRoles: {}, giveaways: {}, ...JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) };
    }
  } catch (err) {
    console.error('Could not read data.json, starting fresh:', err.message);
  }
}
function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error('Could not save data.json:', err.message);
  }
}
loadData();

// ------------------------------------------------------------
//  Helpers
// ------------------------------------------------------------
function parseDuration(str) {
  const m = /^(\d+)\s*(s|m|h|d|w)$/i.exec((str || '').trim());
  if (!m) return null;
  const mult = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
  return Number(m[1]) * mult[m[2].toLowerCase()];
}
const DURATION_HELP = 'Use formats like `30s`, `10m`, `2h`, `1d`, `1w`.';

function fmt(n) {
  return Number(n).toLocaleString('en-US');
}
function ts(ms) {
  return Math.floor(ms / 1000);
}
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function embed(description, color = COLOR) {
  return new EmbedBuilder().setColor(color).setDescription(description);
}
function reply(interaction, description, color = COLOR, ephemeral = false) {
  const payload = { embeds: [embed(description, color)] };
  if (ephemeral) payload.flags = EPHEMERAL;
  return interaction.reply(payload);
}
function getStaffRoleId(guildId) {
  return data.staffRoles[guildId] || null;
}

// Returns an error string if the moderator can't act on the target, otherwise null
function hierarchyError(interaction, target) {
  const guild = interaction.guild;
  if (target.id === interaction.user.id) return "You can't do that to yourself.";
  if (target.id === guild.ownerId) return "You can't do that to the server owner.";
  if (target.id === interaction.client.user.id) return "Nice try.";
  const me = guild.members.me;
  if (target.roles.highest.position >= me.roles.highest.position) {
    return "My role isn't high enough to do that. Move the CTXE role above the target's highest role.";
  }
  if (interaction.user.id !== guild.ownerId && target.roles.highest.position >= interaction.member.roles.highest.position) {
    return 'Their highest role is equal to or higher than yours.';
  }
  return null;
}

async function dmUser(user, text) {
  try {
    await user.send({ embeds: [embed(text, COLOR_RED)] });
  } catch {
    /* DMs closed, ignore */
  }
}

// ------------------------------------------------------------
//  Slash command definitions
// ------------------------------------------------------------
const commands = [
  new SlashCommandBuilder().setName('help').setDescription('Show everything CTXE can do'),
  new SlashCommandBuilder().setName('ping').setDescription('Check if the bot is alive'),
  new SlashCommandBuilder().setName('ip').setDescription('Show the Minecraft server IP'),
  new SlashCommandBuilder().setName('status').setDescription('Show the Minecraft server status and players online'),
  new SlashCommandBuilder().setName('serverinfo').setDescription('Show info about this Discord server'),
  new SlashCommandBuilder()
    .setName('userinfo')
    .setDescription('Show info about a member')
    .addUserOption((o) => o.setName('user').setDescription('Who? (default: you)')),

  // ---- Moderation ----
  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a user')
    .addUserOption((o) => o.setName('user').setDescription('Who to ban').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason'))
    .addIntegerOption((o) =>
      o.setName('delete_days').setDescription('Delete their messages from the last X days (0-7)').setMinValue(0).setMaxValue(7)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Unban a user by their ID')
    .addStringOption((o) => o.setName('user_id').setDescription('The user ID').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason'))
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),
  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a user')
    .addUserOption((o) => o.setName('user').setDescription('Who to kick').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason'))
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers),
  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Timeout (mute) a user')
    .addUserOption((o) => o.setName('user').setDescription('Who to timeout').setRequired(true))
    .addStringOption((o) => o.setName('duration').setDescription('e.g. 10m, 2h, 1d (max 28d)').setRequired(true))
    .addStringOption((o) => o.setName('reason').setDescription('Reason'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder()
    .setName('untimeout')
    .setDescription('Remove a timeout from a user')
    .addUserOption((o) => o.setName('user').setDescription('Who').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers),
  new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Delete recent messages in this channel')
    .addIntegerOption((o) => o.setName('amount').setDescription('How many (1-100)').setRequired(true).setMinValue(1).setMaxValue(100))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages),
  new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set slowmode for this channel')
    .addIntegerOption((o) => o.setName('seconds').setDescription('0 turns it off (max 21600)').setRequired(true).setMinValue(0).setMaxValue(21600))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),

  // ---- Channel lock ----
  new SlashCommandBuilder()
    .setName('lock')
    .setDescription('Lock a channel so only staff can type')
    .addChannelOption((o) =>
      o.setName('channel').setDescription('Channel to lock (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
    .addStringOption((o) => o.setName('reason').setDescription('Reason'))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder()
    .setName('unlock')
    .setDescription('Unlock a channel so everyone can type again')
    .addChannelOption((o) =>
      o.setName('channel').setDescription('Channel to unlock (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
  new SlashCommandBuilder()
    .setName('setstaffrole')
    .setDescription('Set which role counts as staff (can type in locked channels)')
    .addRoleOption((o) => o.setName('role').setDescription('The staff role').setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  // ---- Giveaways ----
  new SlashCommandBuilder()
    .setName('giveaway')
    .setDescription('Minecraft giveaways')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((s) =>
      s
        .setName('start')
        .setDescription('Start a giveaway')
        .addStringOption((o) => o.setName('prize').setDescription('What they win, e.g. coins, diamonds, $, shards').setRequired(true))
        .addNumberOption((o) => o.setName('amount').setDescription('How much they win, e.g. 1000000').setRequired(true).setMinValue(0))
        .addIntegerOption((o) => o.setName('winners').setDescription('How many winners').setRequired(true).setMinValue(1).setMaxValue(50))
        .addBooleanOption((o) =>
          o.setName('split').setDescription('True = amount is split between winners, False = every winner gets the full amount').setRequired(true)
        )
        .addStringOption((o) => o.setName('duration').setDescription('How long the giveaway runs, e.g. 1h, 1d').setRequired(true))
        .addStringOption((o) => o.setName('claimtime').setDescription('How long winners have to claim, e.g. 30m, 1d').setRequired(true))
        .addChannelOption((o) =>
          o.setName('channel').setDescription('Where to post it (default: this channel)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        )
    )
    .addSubcommand((s) =>
      s
        .setName('end')
        .setDescription('End a giveaway right now')
        .addStringOption((o) => o.setName('message_id').setDescription('ID of the giveaway message').setRequired(true))
    )
    .addSubcommand((s) =>
      s
        .setName('reroll')
        .setDescription('Pick new winners to replace unclaimed ones')
        .addStringOption((o) => o.setName('message_id').setDescription('ID of the giveaway message').setRequired(true))
    )
    .addSubcommand((s) => s.setName('list').setDescription('List active giveaways')),
].map((c) => c.toJSON());

// ------------------------------------------------------------
//  Client
// ------------------------------------------------------------
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// ------------------------------------------------------------
//  Giveaway logic
// ------------------------------------------------------------
function perWinner(g) {
  if (!g.split || g.winnersCount <= 1) return g.amount;
  return Math.floor((g.amount / g.winnersCount) * 100) / 100;
}
function prizeEachText(g) {
  return `${fmt(perWinner(g))} ${g.prize}`;
}
function prizeSummary(g) {
  if (g.winnersCount > 1 && g.split) return `**${fmt(g.amount)} ${g.prize}** total, split between winners (**${prizeEachText(g)}** each)`;
  if (g.winnersCount > 1) return `**${prizeEachText(g)}** each`;
  return `**${prizeEachText(g)}**`;
}

function giveawayEmbed(g) {
  const e = new EmbedBuilder().setTitle(`🎉 ${g.prize.toUpperCase()} GIVEAWAY 🎉`).setFooter({ text: `Hosted by ${g.hostTag}` });
  const base = [
    `**Prize:** ${prizeSummary(g)}`,
    `**Winners:** ${g.winnersCount}`,
    `**Claim time:** ${g.claimText} after winning`,
  ];

  if (!g.ended) {
    e.setColor(COLOR).setDescription(
      [...base, `**Ends:** <t:${ts(g.endsAt)}:R> (<t:${ts(g.endsAt)}:f>)`, `**Entries:** ${g.entries.length}`, '', 'Press the button below to enter!'].join('\n')
    );
    return e;
  }

  if (!g.winners.length) {
    e.setColor(COLOR_GREY).setDescription([...base, '', '**No valid entries, nobody won.**'].join('\n'));
    return e;
  }

  const lines = g.winners.map((id) => {
    const claim = g.claims[id];
    return `<@${id}> ${claim ? `✅ claimed (IGN: \`${claim.ign}\`)` : g.claimExpired ? '❌ not claimed' : '⏳ waiting to claim'}`;
  });
  e.setColor(g.claimExpired ? COLOR_GREY : COLOR).setDescription(
    [
      ...base,
      `**Entries:** ${g.entries.length}`,
      '',
      '**Winners:**',
      ...lines,
      '',
      g.claimExpired ? '**Claim time is over.**' : `**Claim before:** <t:${ts(g.claimDeadline)}:f> (<t:${ts(g.claimDeadline)}:R>)`,
    ].join('\n')
  );
  return e;
}

function giveawayComponents(g) {
  if (!g.ended) {
    return [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('gw_enter').setLabel(`Enter (${g.entries.length})`).setEmoji('🎉').setStyle(ButtonStyle.Primary)
      ),
    ];
  }
  if (!g.winners.length) return [];
  const allClaimed = g.winners.every((id) => g.claims[id]);
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('gw_claim')
        .setLabel('Claim Prize')
        .setEmoji('🏆')
        .setStyle(ButtonStyle.Success)
        .setDisabled(g.claimExpired || allClaimed)
    ),
  ];
}

async function fetchGiveawayMessage(g) {
  const channel = await client.channels.fetch(g.channelId).catch(() => null);
  if (!channel) return { channel: null, msg: null };
  const msg = await channel.messages.fetch(g.messageId).catch(() => null);
  return { channel, msg };
}

async function refreshGiveawayMessage(g) {
  const { msg } = await fetchGiveawayMessage(g);
  if (msg) await msg.edit({ embeds: [giveawayEmbed(g)], components: giveawayComponents(g) }).catch(() => {});
}

async function endGiveaway(g) {
  if (g.ended) return;
  g.ended = true; // set first so the timer can't end it twice
  g.winners = shuffle(g.entries).slice(0, g.winnersCount);
  g.claims = {};
  g.claimExpired = false;
  g.claimDeadline = g.winners.length ? Date.now() + g.claimMs : null;
  saveData();

  const { channel, msg } = await fetchGiveawayMessage(g);
  if (msg) await msg.edit({ embeds: [giveawayEmbed(g)], components: giveawayComponents(g) }).catch(() => {});
  if (!channel) return;

  if (!g.winners.length) {
    await channel.send({ embeds: [embed(`The **${g.prize}** giveaway ended with no entries. 😢`, COLOR_GREY)] }).catch(() => {});
    return;
  }
  await channel
    .send({
      content: g.winners.map((id) => `<@${id}>`).join(' '),
      embeds: [
        embed(
          `🎉 Congratulations! You won **${prizeEachText(g)}**!\n` +
            `Press **Claim Prize** on the [giveaway message](${msg ? msg.url : '#'}) and enter your Minecraft username.\n` +
            `You must claim <t:${ts(g.claimDeadline)}:R>.`
        ),
      ],
      allowedMentions: { users: g.winners },
    })
    .catch(() => {});
}

async function expireClaims(g) {
  g.claimExpired = true;
  saveData();
  await refreshGiveawayMessage(g);
  const unclaimed = g.winners.filter((id) => !g.claims[id]);
  if (!unclaimed.length) return;
  const channel = await client.channels.fetch(g.channelId).catch(() => null);
  if (!channel) return;
  await channel
    .send({
      embeds: [
        embed(
          `⏰ Claim time is over for the **${g.prize}** giveaway.\nUnclaimed: ${unclaimed.map((id) => `<@${id}>`).join(', ')}\n` +
            'Staff can use `/giveaway reroll` to pick new winners.',
          COLOR_RED
        ),
      ],
      allowedMentions: { parse: [] },
    })
    .catch(() => {});
}

// Runs every few seconds: ends giveaways and closes claim windows
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = Date.now();
    for (const g of Object.values(data.giveaways)) {
      if (!g.ended && now >= g.endsAt) await endGiveaway(g);
      else if (g.ended && g.winners.length && !g.claimExpired && now >= g.claimDeadline) await expireClaims(g);

      // clean up old finished giveaways after 14 days
      const finishedAt = g.ended ? g.claimDeadline || g.endsAt : null;
      if (finishedAt && now - finishedAt > 14 * 864e5) {
        delete data.giveaways[g.messageId];
        saveData();
      }
    }
  } catch (err) {
    console.error('Giveaway tick error:', err);
  } finally {
    ticking = false;
  }
}

// ------------------------------------------------------------
//  Ready
// ------------------------------------------------------------
client.once(Events.ClientReady, async (c) => {
  console.log(`CTXE online as ${c.user.tag}`);
  c.user.setActivity(`${MC_NAME} | /help`);

  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
      console.log(`Registered ${commands.length} slash commands to server ${GUILD_ID}`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
      console.log(`Registered ${commands.length} global slash commands (can take up to 1 hour to show up)`);
    }
  } catch (err) {
    console.error('Failed to register slash commands:', err);
  }

  setInterval(tick, 5000);
});

// ------------------------------------------------------------
//  Interactions
// ------------------------------------------------------------
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) return await handleCommand(interaction);
    if (interaction.isButton()) return await handleButton(interaction);
    if (interaction.isModalSubmit()) return await handleModal(interaction);
  } catch (err) {
    console.error('Interaction error:', err);
    const payload = { embeds: [embed('Something went wrong running that. Check my permissions and try again.', COLOR_RED)], flags: EPHEMERAL };
    if (interaction.replied || interaction.deferred) interaction.followUp(payload).catch(() => {});
    else interaction.reply(payload).catch(() => {});
  }
});

async function handleCommand(interaction) {
  const { commandName } = interaction;
  const o = interaction.options;

  if (!interaction.inGuild() && commandName !== 'ping') {
    return reply(interaction, 'This command only works inside a server.', COLOR_RED, true);
  }

  switch (commandName) {
    // ---------------- General ----------------
    case 'ping':
      return reply(interaction, `🏓 Pong! \`${Math.round(client.ws.ping)}ms\``);

    case 'help':
      return interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(COLOR)
            .setTitle('CTXE Commands')
            .addFields(
              { name: 'General', value: '`/ping` `/ip` `/status` `/serverinfo` `/userinfo`' },
              { name: 'Moderation', value: '`/ban` `/unban` `/kick` `/timeout` `/untimeout` `/clear` `/slowmode`' },
              { name: 'Channel lock', value: '`/lock` `/unlock` `/setstaffrole`' },
              { name: 'Giveaways', value: '`/giveaway start` `/giveaway end` `/giveaway reroll` `/giveaway list`' }
            ),
        ],
      });

    case 'ip':
      if (!MC_IP) return reply(interaction, 'The server IP has not been set yet (admin: set `MC_IP`).', COLOR_RED, true);
      return reply(interaction, `**${MC_NAME}** IP: \`${MC_IP}\``);

    case 'status': {
      if (!MC_IP) return reply(interaction, 'The server IP has not been set yet (admin: set `MC_IP`).', COLOR_RED, true);
      await interaction.deferReply();
      try {
        const res = await fetch(`https://api.mcsrvstat.us/3/${encodeURIComponent(MC_IP)}`);
        const s = await res.json();
        if (!s.online) return interaction.editReply({ embeds: [embed(`🔴 **${MC_NAME}** is **offline**.`, COLOR_RED)] });
        const names = (s.players && s.players.list ? s.players.list.map((p) => p.name) : []).slice(0, 30);
        const e = new EmbedBuilder()
          .setColor(COLOR)
          .setTitle(`🟢 ${MC_NAME} is online`)
          .addFields(
            { name: 'IP', value: `\`${MC_IP}\``, inline: true },
            { name: 'Players', value: `${s.players ? s.players.online : 0}/${s.players ? s.players.max : '?'}`, inline: true },
            { name: 'Version', value: s.version || 'Unknown', inline: true }
          );
        if (names.length) e.addFields({ name: 'Online now', value: names.join(', ') });
        return interaction.editReply({ embeds: [e] });
      } catch {
        return interaction.editReply({ embeds: [embed('Could not check the server status right now.', COLOR_RED)] });
      }
    }

    case 'serverinfo': {
      const g = interaction.guild;
      return interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(COLOR)
            .setTitle(g.name)
            .setThumbnail(g.iconURL())
            .addFields(
              { name: 'Members', value: String(g.memberCount), inline: true },
              { name: 'Created', value: `<t:${ts(g.createdTimestamp)}:D>`, inline: true },
              { name: 'Owner', value: `<@${g.ownerId}>`, inline: true }
            ),
        ],
      });
    }

    case 'userinfo': {
      const user = o.getUser('user') || interaction.user;
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      const e = new EmbedBuilder()
        .setColor(COLOR)
        .setTitle(user.tag)
        .setThumbnail(user.displayAvatarURL())
        .addFields(
          { name: 'ID', value: user.id, inline: true },
          { name: 'Account created', value: `<t:${ts(user.createdTimestamp)}:D>`, inline: true }
        );
      if (member) e.addFields({ name: 'Joined server', value: `<t:${ts(member.joinedTimestamp)}:D>`, inline: true });
      return interaction.reply({ embeds: [e] });
    }

    // ---------------- Moderation ----------------
    case 'ban': {
      const user = o.getUser('user');
      const reason = o.getString('reason') || 'No reason provided';
      const days = o.getInteger('delete_days') ?? 0;
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (member) {
        const err = hierarchyError(interaction, member);
        if (err) return reply(interaction, err, COLOR_RED, true);
      }
      await dmUser(user, `You were **banned** from **${interaction.guild.name}**.\nReason: ${reason}`);
      await interaction.guild.members.ban(user.id, { reason: `${interaction.user.tag}: ${reason}`, deleteMessageSeconds: days * 86400 });
      return reply(interaction, `🔨 **${user.tag}** was banned.\nReason: ${reason}`);
    }

    case 'unban': {
      const id = o.getString('user_id').trim();
      const reason = o.getString('reason') || 'No reason provided';
      try {
        await interaction.guild.members.unban(id, `${interaction.user.tag}: ${reason}`);
      } catch {
        return reply(interaction, "Couldn't unban that ID. Is it correct and is the user actually banned?", COLOR_RED, true);
      }
      return reply(interaction, `✅ Unbanned user \`${id}\`.`);
    }

    case 'kick': {
      const user = o.getUser('user');
      const reason = o.getString('reason') || 'No reason provided';
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return reply(interaction, "That user isn't in the server.", COLOR_RED, true);
      const err = hierarchyError(interaction, member);
      if (err) return reply(interaction, err, COLOR_RED, true);
      await dmUser(user, `You were **kicked** from **${interaction.guild.name}**.\nReason: ${reason}`);
      await member.kick(`${interaction.user.tag}: ${reason}`);
      return reply(interaction, `👢 **${user.tag}** was kicked.\nReason: ${reason}`);
    }

    case 'timeout': {
      const user = o.getUser('user');
      const reason = o.getString('reason') || 'No reason provided';
      const ms = parseDuration(o.getString('duration'));
      if (!ms) return reply(interaction, `Invalid duration. ${DURATION_HELP}`, COLOR_RED, true);
      if (ms > 28 * 864e5) return reply(interaction, 'Discord only allows timeouts up to 28 days.', COLOR_RED, true);
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return reply(interaction, "That user isn't in the server.", COLOR_RED, true);
      const err = hierarchyError(interaction, member);
      if (err) return reply(interaction, err, COLOR_RED, true);
      await member.timeout(ms, `${interaction.user.tag}: ${reason}`);
      await dmUser(user, `You were **timed out** in **${interaction.guild.name}** until <t:${ts(Date.now() + ms)}:f>.\nReason: ${reason}`);
      return reply(interaction, `🔇 **${user.tag}** was timed out until <t:${ts(Date.now() + ms)}:f>.\nReason: ${reason}`);
    }

    case 'untimeout': {
      const user = o.getUser('user');
      const member = await interaction.guild.members.fetch(user.id).catch(() => null);
      if (!member) return reply(interaction, "That user isn't in the server.", COLOR_RED, true);
      await member.timeout(null, `Removed by ${interaction.user.tag}`);
      return reply(interaction, `🔊 Timeout removed from **${user.tag}**.`);
    }

    case 'clear': {
      const amount = o.getInteger('amount');
      const deleted = await interaction.channel.bulkDelete(amount, true).catch(() => null);
      if (!deleted) return reply(interaction, "I couldn't delete messages here (they may be older than 14 days, or I lack permission).", COLOR_RED, true);
      return reply(interaction, `🧹 Deleted **${deleted.size}** messages.`, COLOR, true);
    }

    case 'slowmode': {
      const secs = o.getInteger('seconds');
      await interaction.channel.setRateLimitPerUser(secs);
      return reply(interaction, secs === 0 ? '⏱️ Slowmode turned off.' : `⏱️ Slowmode set to **${secs}s**.`);
    }

    // ---------------- Lock ----------------
    case 'setstaffrole': {
      const role = o.getRole('role');
      data.staffRoles[interaction.guildId] = role.id;
      saveData();
      return reply(interaction, `✅ Staff role set to ${role}. They can type in locked channels.`);
    }

    case 'lock': {
      const channel = o.getChannel('channel') || interaction.channel;
      const reason = o.getString('reason') || 'No reason provided';
      const staffRoleId = getStaffRoleId(interaction.guildId);
      const auditReason = `Locked by ${interaction.user.tag}: ${reason}`;
      await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: false, SendMessagesInThreads: false, AddReactions: false, CreatePublicThreads: false }, { reason: auditReason });
      if (staffRoleId) {
        await channel.permissionOverwrites.edit(staffRoleId, { SendMessages: true, SendMessagesInThreads: true, AddReactions: true }, { reason: auditReason });
      }
      const note = staffRoleId ? `Only <@&${staffRoleId}> can type here now.` : 'Only admins can type here now. (Tip: set a staff role with `/setstaffrole`.)';
      await channel.send({ embeds: [embed(`🔒 This channel is **locked**.\n${note}\nReason: ${reason}`, COLOR_RED)], allowedMentions: { parse: [] } }).catch(() => {});
      return reply(interaction, `🔒 Locked ${channel}.`, COLOR, true);
    }

    case 'unlock': {
      const channel = o.getChannel('channel') || interaction.channel;
      const auditReason = `Unlocked by ${interaction.user.tag}`;
      await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: null, SendMessagesInThreads: null, AddReactions: null, CreatePublicThreads: null }, { reason: auditReason });
      await channel.send({ embeds: [embed('🔓 This channel is **unlocked**.')] }).catch(() => {});
      return reply(interaction, `🔓 Unlocked ${channel}.`, COLOR, true);
    }

    // ---------------- Giveaways ----------------
    case 'giveaway':
      return handleGiveaway(interaction);
  }
}

async function handleGiveaway(interaction) {
  const o = interaction.options;
  const sub = o.getSubcommand();

  if (sub === 'start') {
    const durationText = o.getString('duration');
    const claimText = o.getString('claimtime');
    const duration = parseDuration(durationText);
    const claimMs = parseDuration(claimText);
    if (!duration || !claimMs) return reply(interaction, `Invalid duration or claimtime. ${DURATION_HELP}`, COLOR_RED, true);
    if (duration < 10e3 || duration > 30 * 864e5) return reply(interaction, 'Giveaway duration must be between 10 seconds and 30 days.', COLOR_RED, true);
    if (claimMs < 60e3 || claimMs > 30 * 864e5) return reply(interaction, 'Claim time must be between 1 minute and 30 days.', COLOR_RED, true);

    const channel = o.getChannel('channel') || interaction.channel;
    const g = {
      messageId: null,
      channelId: channel.id,
      guildId: interaction.guildId,
      hostId: interaction.user.id,
      hostTag: interaction.user.tag,
      prize: o.getString('prize'),
      amount: o.getNumber('amount'),
      winnersCount: o.getInteger('winners'),
      split: o.getBoolean('split'),
      endsAt: Date.now() + duration,
      claimMs,
      claimText,
      entries: [],
      ended: false,
      winners: [],
      claims: {},
      claimDeadline: null,
      claimExpired: false,
    };

    const msg = await channel.send({ embeds: [giveawayEmbed(g)], components: giveawayComponents(g) });
    g.messageId = msg.id;
    data.giveaways[msg.id] = g;
    saveData();
    return reply(interaction, `✅ Giveaway started in ${channel}. Message ID: \`${msg.id}\``, COLOR, true);
  }

  if (sub === 'list') {
    const active = Object.values(data.giveaways).filter((g) => g.guildId === interaction.guildId && !g.ended);
    if (!active.length) return reply(interaction, 'No active giveaways.', COLOR_GREY, true);
    const lines = active.map((g) => `• **${fmt(g.amount)} ${g.prize}** (${g.winnersCount} winner${g.winnersCount > 1 ? 's' : ''}) in <#${g.channelId}>, ends <t:${ts(g.endsAt)}:R>, ID \`${g.messageId}\``);
    return reply(interaction, lines.join('\n'), COLOR, true);
  }

  const id = o.getString('message_id').trim();
  const g = data.giveaways[id];
  if (!g || g.guildId !== interaction.guildId) return reply(interaction, "I can't find a giveaway with that message ID.", COLOR_RED, true);

  if (sub === 'end') {
    if (g.ended) return reply(interaction, 'That giveaway already ended. Use `/giveaway reroll` for new winners.', COLOR_RED, true);
    await endGiveaway(g);
    return reply(interaction, '✅ Giveaway ended.', COLOR, true);
  }

  if (sub === 'reroll') {
    if (!g.ended) return reply(interaction, 'That giveaway is still running. End it first with `/giveaway end`.', COLOR_RED, true);
    const kept = g.winners.filter((uid) => g.claims[uid]);
    const need = g.winnersCount - kept.length;
    if (need <= 0) return reply(interaction, 'Everyone already claimed, nothing to reroll.', COLOR_RED, true);
    const pool = g.entries.filter((uid) => !g.winners.includes(uid));
    const fresh = shuffle(pool).slice(0, need);
    if (!fresh.length) return reply(interaction, 'There are no other entrants left to pick from.', COLOR_RED, true);

    g.winners = [...kept, ...fresh];
    g.claimDeadline = Date.now() + g.claimMs;
    g.claimExpired = false;
    saveData();
    await refreshGiveawayMessage(g);

    const { msg } = await fetchGiveawayMessage(g);
    await interaction.channel
      .send({
        content: fresh.map((uid) => `<@${uid}>`).join(' '),
        embeds: [
          embed(
            `🎉 New winner${fresh.length > 1 ? 's' : ''} for **${prizeEachText(g)}**! Press **Claim Prize** on the [giveaway message](${msg ? msg.url : '#'}) <t:${ts(g.claimDeadline)}:R>.`
          ),
        ],
        allowedMentions: { users: fresh },
      })
      .catch(() => {});
    return reply(interaction, '✅ Rerolled.', COLOR, true);
  }
}

async function handleButton(interaction) {
  const g = data.giveaways[interaction.message.id];

  if (interaction.customId === 'gw_enter') {
    if (!g || g.ended) return reply(interaction, 'This giveaway has ended.', COLOR_RED, true);
    const i = g.entries.indexOf(interaction.user.id);
    if (i === -1) g.entries.push(interaction.user.id);
    else g.entries.splice(i, 1); // pressing again leaves the giveaway
    saveData();
    await interaction.update({ embeds: [giveawayEmbed(g)], components: giveawayComponents(g) });
    return interaction.followUp({
      embeds: [embed(i === -1 ? "✅ You're entered! Press the button again to leave." : '👋 You left the giveaway.')],
      flags: EPHEMERAL,
    });
  }

  if (interaction.customId === 'gw_claim') {
    if (!g || !g.ended) return;
    if (!g.winners.includes(interaction.user.id)) return reply(interaction, "You didn't win this giveaway.", COLOR_RED, true);
    if (g.claimExpired) return reply(interaction, 'Claim time is over.', COLOR_RED, true);
    if (g.claims[interaction.user.id]) return reply(interaction, 'You already claimed this prize.', COLOR, true);

    const modal = new ModalBuilder().setCustomId(`gw_claim:${g.messageId}`).setTitle('Claim your prize');
    modal.addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('ign')
          .setLabel('Your Minecraft username')
          .setStyle(TextInputStyle.Short)
          .setMinLength(3)
          .setMaxLength(16)
          .setRequired(true)
      )
    );
    return interaction.showModal(modal);
  }
}

async function handleModal(interaction) {
  if (!interaction.customId.startsWith('gw_claim:')) return;
  const g = data.giveaways[interaction.customId.split(':')[1]];
  if (!g || !g.ended) return reply(interaction, 'This giveaway no longer exists.', COLOR_RED, true);
  if (!g.winners.includes(interaction.user.id)) return reply(interaction, "You didn't win this giveaway.", COLOR_RED, true);
  if (g.claimExpired) return reply(interaction, 'Claim time is over.', COLOR_RED, true);
  if (g.claims[interaction.user.id]) return reply(interaction, 'You already claimed this prize.', COLOR, true);

  const ign = interaction.fields.getTextInputValue('ign').trim().replace(/[^A-Za-z0-9_]/g, '');
  if (ign.length < 3) return reply(interaction, 'That does not look like a valid Minecraft username.', COLOR_RED, true);

  g.claims[interaction.user.id] = { ign, at: Date.now() };
  saveData();
  await refreshGiveawayMessage(g);

  await reply(interaction, `✅ Claimed! Staff will send **${prizeEachText(g)}** to \`${ign}\` soon.`, COLOR, true);

  const staffRoleId = getStaffRoleId(g.guildId);
  const channel = await client.channels.fetch(g.channelId).catch(() => null);
  if (channel) {
    await channel
      .send({
        content: staffRoleId ? `<@&${staffRoleId}>` : undefined,
        embeds: [embed(`🏆 <@${interaction.user.id}> claimed **${prizeEachText(g)}**\nMinecraft username: \`${ign}\``)],
        allowedMentions: staffRoleId ? { roles: [staffRoleId] } : { parse: [] },
      })
      .catch(() => {});
  }
}

// ------------------------------------------------------------
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));
client.login(TOKEN);
