import {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    Client,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    MessageFlags,
    REST,
    Routes,
    SlashCommandBuilder
} from "discord.js"

import fs from "node:fs"
import util from "node:util"

import app from "./app.js"
import bot from "./bot.js"
import leaderboard from "./leaderboard.js"

var client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages] })
var channel
var moderatorRoleId
var ownerUserId
var leaderboardChannelId
var leaderboardUpdateTimeout = null

const queuePageSize = 15

function initialize(credentials) {
    moderatorRoleId = credentials.moderatorRoleId
    ownerUserId = credentials.ownerUserId
    leaderboardChannelId = credentials.leaderboardChannelId

    return new Promise((resolve) => {
        client.login(credentials.token)

        client.once(Events.ClientReady, async () => {
            await deployCommands(credentials.token)

            console.log(`Logged into Discord as "${client.user.tag}" (${client.user.id})`)
            channel = client.channels.cache.find(channel => channel.id == credentials.channelId)

            await updateLeaderboardMessage()
    
            resolve()
        })

        client.on(Events.InteractionCreate, async (interaction) => {
            if (!interaction.isChatInputCommand() || !interactionFilter(interaction)) {
                return
            }
            
            let queue = app.getQueue()

            switch (interaction.commandName) {
                case "ping":
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                    await interaction.editReply("Pong!")
                    break
                case "bio":
                    if (interaction.user.id != ownerUserId) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                        await interaction.editReply("You are not authorized to use this command.")
                        return
                    }

                    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                    await bot.updateBio()
                    await interaction.editReply("Refreshed bio!")

                    break
                case "post":
                    if (interaction.user.id != ownerUserId) {
                        await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                        await interaction.editReply("You are not authorized to use this command.")
                        return
                    }

                    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                    await interaction.editReply("Posting plate...")

                    if (queue.length == 0) {
                        await interaction.editReply("There is no plate to post - please review some plates first.")
                        return
                    }

                    await bot.post(queue.pop())
                    fs.writeFileSync("./data/queue.json", JSON.stringify(queue))

                    updateStatus(queue.length)
                    await notifyQueueAmount(queue.length)

                    await interaction.editReply("Posted plate!")

                    break
                case "review":
                    await startReviewProcessForUser(interaction)

                    break
                case "queue":
                    await showQueue(interaction)

                    break
                case "leaderboard":
                    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
                    await interaction.editReply({ embeds: [ buildLeaderboardEmbed() ] })

                    break
            }
        })
    })
}

async function deployCommands(token) {
    let rest = new REST({ version: "10" }).setToken(token)
    let commands = [
        new SlashCommandBuilder().setName("ping").setDescription("Replies with pong!").toJSON(),
        new SlashCommandBuilder().setName("post").setDescription("Manually posts the next plate in queue").toJSON(),
        new SlashCommandBuilder().setName("bio").setDescription("Updates the bot's bio").toJSON(),
        new SlashCommandBuilder().setName("review").setDescription("Review some plates").toJSON(),
        new SlashCommandBuilder().setName("queue").setDescription("Returns the plates in the queue").toJSON(),
        new SlashCommandBuilder().setName("leaderboard").setDescription("Shows which moderators have approved the most plates").toJSON()
    ]

    await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: commands }
    )
}

async function interactionFilter(interaction) {
    let member = channel.guild.members.cache.get(interaction.user.id)
    
    return !member.bot && member.roles.cache.has(moderatorRoleId)
}

function process() {
    return new Promise(async (resolve) => {
        let buttons = new ActionRowBuilder()
            .addComponents(
                new ButtonBuilder()
                    .setLabel("Let me review some plates")
                    .setStyle(ButtonStyle.Primary)
                    .setCustomId("review")
                    .setDisabled(false)
            )
        
        let message = await channel.send({
            components: [ buttons ],
            content: `<@&${moderatorRoleId}> The queue is empty and new plates need to be reviewed!`
        })

        let opportunist = null
        let collector = message.createMessageComponentCollector({ interactionFilter, time: 60 * 60 * 24 * 1000 })
        collector.on("collect", async (interaction) => {
            if (opportunist !== null) {
                return
            }

            opportunist = channel.guild.members.cache.get(interaction.user.id)
            await message.edit({
                components: [],
                content: `~~${message.content}~~ <@${opportunist.id}> took the opportunity.`
            })

            let plates = await startReviewProcessForUser(interaction)
            resolve(plates)
        })
    })
}

async function startReviewProcessForUser(interaction) {
    let approvedPlates = []
    let isReviewing = true
    let tag = interaction.user.tag

    console.log(`"${tag}" started reviewing plates.`)

    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    while (isReviewing) {
        await new Promise(async (resolve) => {
            let plate = await bot.getPlate()
            bot.removePlateFromRecords(plate)

            let buttons = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("Approve")
                        .setStyle(ButtonStyle.Primary)
                        .setCustomId("approve")
                        .setDisabled(false)
                )
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("Disapprove")
                        .setStyle(ButtonStyle.Danger)
                        .setCustomId("disapprove")
                        .setDisabled(false)
                )
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("I'm finished reviewing plates")
                        .setStyle(ButtonStyle.Secondary)
                        .setCustomId("finished")
                        .setDisabled(approvedPlates.length == 0)
                )

            let examplePostText = util.format(bot.formats.post, plate.customerComment, plate.dmvComment, plate.verdict ? "ACCEPTED" : "DENIED")

            let message = await interaction.editReply({
                files: [ new AttachmentBuilder(plate.fileName) ],
                components: [ buttons ],
                content: `Click the appropriate button to approve or disapprove this plate (\`${plate.text}\`). Please refer to the pins for moderation guidelines. This message will time out in **5 minutes**.\n\`\`\`${examplePostText}\`\`\``
            })
    
            let filter = async (response) => {
                let validIds = ["approve", "disapprove", "finished"]
                return response.user.tag == tag && validIds.includes(response.customId)
            }
    
            let collector = message.createMessageComponentCollector({ filter, time: 60 * 5 * 1000 })
            
            collector.on("collect", async (response) => {
                await interaction.editReply({
                    "components": [],
                    "files": []
                })

                switch (response.customId) {
                    case "approve":
                        console.log(`"${tag}" approved plate "${plate.text}".`)
                        plate.approvedBy = interaction.user.id
                        leaderboard.record(interaction.user.id, true)
                        scheduleLeaderboardUpdate()
                        app.addPlatesToQueue([plate])
                        approvedPlates.push(plate)
                        updateStatus(app.getQueue().length)
                        await interaction.editReply(`**Approved \`${plate.text}\`.** Fetching next plate...`)

                        break
                    case "disapprove":
                        console.log(`"${tag}" disapproved plate "${plate.text}".`)
                        leaderboard.record(interaction.user.id, false)
                        scheduleLeaderboardUpdate()
                        bot.removePlate(plate)
                        await interaction.editReply(`**Disapproved \`${plate.text}\`.** Fetching next plate...`)

                        break
                    case "finished":
                        console.log(`"${tag}" stopped reviewing plates.`)
                        isReviewing = false
                        await interaction.editReply(`Stopped reviewing plates. You approved **${approvedPlates.length} plate(s).** You may always enter the command \`/review\` at any time to restart the review process and \`/queue\` to see all plates in queue to be posted.`)

                        break
                }

                response.deferUpdate()
                collector.stop()
                resolve()
            })

            collector.on("end", async (collected) => {
                if (!collected.size) {
                    await interaction.editReply({
                        components: [],
                        files: [],
                        content: `Stopped reviewing plates (timed out). You approved **${approvedPlates.length} plate(s).** You may always enter the command \`/review\` at any time to restart the review process.`
                    })

                    isReviewing = false

                    collector.stop()
                    resolve()
                }
            })
        })
    }

    return approvedPlates
}

function buildQueuePage(queue, page) {
    // Plates are popped off the end of the queue, so the last one is posted next
    let upcoming = [ ...queue ].reverse()
    let pageCount = Math.max(1, Math.ceil(upcoming.length / queuePageSize))
    page = Math.min(Math.max(page, 0), pageCount - 1)

    let nextPost = new Date()
    nextPost.setHours(nextPost.getHours() + 1, 0, 0, 0)
    let nextPostTime = Math.floor(nextPost.getTime() / 1000)

    let lines = upcoming.slice(page * queuePageSize, (page + 1) * queuePageSize).map((plate, i) => {
        let position = (page * queuePageSize) + i
        let line = `**${position + 1}.** \`${plate.text}\` - posts <t:${nextPostTime + (position * 60 * 60)}:R>`

        if (plate.approvedBy) {
            line += `, approved by <@${plate.approvedBy}>`
        }

        return line
    })

    let embed = new EmbedBuilder()
        .setTitle("Plate queue")
        .setColor(0x1F2A64)
        .setDescription(lines.length ? lines.join("\n") : "There are no plates in the queue. Use `/review` to review some plates.")
        .setFooter({ text: `Page ${page + 1} of ${pageCount} • ${upcoming.length} plate(s) left to be posted` })

    let buttons = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setLabel("Previous")
                .setStyle(ButtonStyle.Secondary)
                .setCustomId("queuePrevious")
                .setDisabled(page == 0)
        )
        .addComponents(
            new ButtonBuilder()
                .setLabel("Next")
                .setStyle(ButtonStyle.Secondary)
                .setCustomId("queueNext")
                .setDisabled(page >= pageCount - 1)
        )

    return { page, embeds: [ embed ], components: pageCount > 1 ? [ buttons ] : [] }
}

async function showQueue(interaction) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    let { page, ...reply } = buildQueuePage(app.getQueue(), 0)
    let message = await interaction.editReply(reply)

    let filter = (response) => response.user.id == interaction.user.id && ["queuePrevious", "queueNext"].includes(response.customId)
    let collector = message.createMessageComponentCollector({ filter, time: 60 * 10 * 1000 })

    collector.on("collect", async (response) => {
        let { page: newPage, ...update } = buildQueuePage(app.getQueue(), page + (response.customId == "queueNext" ? 1 : -1))
        page = newPage

        await response.update(update)
    })

    collector.on("end", async () => {
        await interaction.editReply({ components: [] }).catch(() => {})
    })
}

async function notify(plate) {
    return await channel.send(`Posting plate \`${plate.text}\`...`)
}

async function updateNotification(notification, plate, urls, finished) {
    let body = `Posting plate \`${plate.text}\`...${finished ? " finished!" : ""}\n`

    for (let [service, url] of Object.entries(urls)) {
        body += `**${service}:** <${url}>\n`
    }

    await notification.edit(body)
}

async function notifyQueueAmount(queueAmount) {
    await channel.send(`There are **${queueAmount}** plate(s) left in the queue.`)

    if (queueAmount == 0) {
        await process()
    }
}

function buildLeaderboardEmbed() {
    let rankings = leaderboard.getRankings()
    let totalApproved = rankings.reduce((total, entry) => total + entry.approved, 0)
    let lines = rankings.slice(0, 25).map((entry, i) => `**${i + 1}.** <@${entry.userId}> - **${entry.approved}** approved, ${entry.disapproved} disapproved`)

    return new EmbedBuilder()
        .setTitle("Moderation leaderboard")
        .setColor(0x1F2A64)
        .setDescription(lines.length ? lines.join("\n") : "Nobody has reviewed any plates yet.")
        .setFooter({ text: `${totalApproved} plate(s) approved in total` })
        .setTimestamp()
}

async function updateLeaderboardMessage() {
    if (!leaderboardChannelId) {
        return
    }

    try {
        let leaderboardChannel = await client.channels.fetch(leaderboardChannelId)
        let embeds = [ buildLeaderboardEmbed() ]
        let existing = leaderboard.getMessage()

        if (existing && existing.channelId == leaderboardChannelId) {
            try {
                let message = await leaderboardChannel.messages.fetch(existing.messageId)
                await message.edit({ embeds })

                return
            } catch {
                // The message was deleted, so post a new one
            }
        }

        let message = await leaderboardChannel.send({ embeds })
        leaderboard.setMessage(leaderboardChannelId, message.id)
    } catch (e) {
        console.error(`Failed to update the leaderboard message. Error: ${e.toString()}`)
    }
}

// Batches leaderboard edits so a fast reviewer doesn't hit Discord's rate limits
function scheduleLeaderboardUpdate() {
    if (leaderboardUpdateTimeout !== null) {
        return
    }

    leaderboardUpdateTimeout = setTimeout(async () => {
        leaderboardUpdateTimeout = null
        await updateLeaderboardMessage()
    }, 30 * 1000)
}

function updateStatus(queueAmount) {
    client.user.setPresence({ activities: [{ name: `${queueAmount} plate(s) left to be posted` }] });
}

export default { initialize, process, notify, updateNotification, notifyQueueAmount, updateStatus }