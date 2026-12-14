import {
    ActionRowBuilder,
    ActivityType,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    Client,
    ComponentType,
    EmbedBuilder,
    Events,
    GatewayIntentBits,
    InteractionContextType,
    MessageFlags,
    REST,
    Routes,
    SlashCommandBuilder
} from "discord.js"

import util from "node:util"

import app from "./app.js"
import bot from "./bot.js"
import leaderboard from "./leaderboard.js"

var client = new Client({ intents: [GatewayIntentBits.Guilds] })
var channel
var moderatorRoleId
var ownerUserId
var leaderboardChannelId
var leaderboardUpdateTimeout = null
var reviewRequest = null

const queuePageSize = 15

function initialize(credentials) {
    moderatorRoleId = credentials.moderatorRoleId
    ownerUserId = credentials.ownerUserId
    leaderboardChannelId = credentials.leaderboardChannelId

    return new Promise((resolve) => {
        client.once(Events.ClientReady, async () => {
            await deployCommands(credentials.token)

            console.log(`Logged into Discord as "${client.user.tag}" (${client.user.id})`)
            channel = await client.channels.fetch(credentials.channelId)

            await updateLeaderboardMessage()

            resolve()
        })

        client.on(Events.InteractionCreate, async (interaction) => {
            if (!interaction.isChatInputCommand()) {
                return
            }

            try {
                await handleCommand(interaction)
            } catch (e) {
                console.error(`Command "/${interaction.commandName}" failed. Error: ${e.toString()}`)

                let reply = { content: `Something went wrong. Error: \`${e.toString()}\``, components: [], files: [] }
                if (interaction.deferred || interaction.replied) {
                    await interaction.editReply(reply).catch(() => {})
                } else {
                    await interaction.reply({ ...reply, flags: MessageFlags.Ephemeral }).catch(() => {})
                }
            }
        })

        client.on(Events.Error, (error) => {
            console.error(`Discord client error: ${error.toString()}`)
        })

        client.login(credentials.token)
    })
}

async function handleCommand(interaction) {
    if (!isModerator(interaction)) {
        await interaction.reply({ content: "You are not authorized to use this command.", flags: MessageFlags.Ephemeral })
        return
    }

    let ownerOnly = ["bio", "post"]
    if (ownerOnly.includes(interaction.commandName) && interaction.user.id != ownerUserId) {
        await interaction.reply({ content: "You are not authorized to use this command.", flags: MessageFlags.Ephemeral })
        return
    }

    switch (interaction.commandName) {
        case "ping":
            await interaction.reply({ content: "Pong!", flags: MessageFlags.Ephemeral })

            break
        case "bio":
            await interaction.deferReply({ flags: MessageFlags.Ephemeral })
            await bot.updateBio()
            await interaction.editReply("Refreshed bio!")

            break
        case "post":
            await interaction.deferReply({ flags: MessageFlags.Ephemeral })

            if (app.getQueue().length == 0) {
                await interaction.editReply("There is no plate to post - please review some plates first.")
                return
            }

            await interaction.editReply("Posting plate...")
            await app.postNextPlate()
            await interaction.editReply("Posted plate!")

            break
        case "review":
            await startReviewProcessForUser(interaction)

            break
        case "queue":
            await showQueue(interaction)

            break
        case "leaderboard":
            await interaction.reply({ embeds: [ buildLeaderboardEmbed() ], flags: MessageFlags.Ephemeral })

            break
    }
}

async function deployCommands(token) {
    let rest = new REST({ version: "10" }).setToken(token)
    let commands = [
        new SlashCommandBuilder().setName("ping").setDescription("Replies with pong!"),
        new SlashCommandBuilder().setName("post").setDescription("Manually posts the next plate in queue"),
        new SlashCommandBuilder().setName("bio").setDescription("Updates the bot's bio"),
        new SlashCommandBuilder().setName("review").setDescription("Review some plates"),
        new SlashCommandBuilder().setName("queue").setDescription("Returns the plates in the queue"),
        new SlashCommandBuilder().setName("leaderboard").setDescription("Shows which moderators have approved the most plates")
    ]

    await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: commands.map(command => command.setContexts(InteractionContextType.Guild).toJSON()) }
    )
}

function isModerator(interaction) {
    if (!interaction.inGuild() || interaction.user.bot) {
        return false
    }

    // The member is only partially resolved when the guild isn't cached, in which case roles is an array of IDs
    let roles = interaction.member.roles
    return Array.isArray(roles) ? roles.includes(moderatorRoleId) : roles.cache.has(moderatorRoleId)
}

/**
 * Pings moderators to review plates. Only one request is ever open at a time, and the returned promise
 * resolves once someone has reviewed plates (or nobody answered within a day), at which point the caller
 * should check the queue and request again if it's still empty.
 */
function requestReview() {
    if (reviewRequest === null) {
        let request = { taken: false, message: null, collector: null }
        request.promise = new Promise((resolve) => request.resolve = resolve)
        reviewRequest = request

        sendReviewRequest(request).catch((e) => {
            console.error(`Failed to send the review request. Error: ${e.toString()}`)
            setTimeout(() => finishReviewRequest(request), 60 * 1000)
        })
    }

    return reviewRequest.promise
}

async function sendReviewRequest(request) {
    let buttons = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setLabel("Let me review some plates")
                .setStyle(ButtonStyle.Primary)
                .setCustomId("review")
        )

    let content = `<@&${moderatorRoleId}> The queue is empty and new plates need to be reviewed!`
    request.message = await channel.send({ components: [ buttons ], content })

    let collector = request.message.createMessageComponentCollector({ componentType: ComponentType.Button, time: 60 * 60 * 24 * 1000 })
    request.collector = collector

    collector.on("collect", async (interaction) => {
        if (!isModerator(interaction)) {
            await interaction.reply({ content: "You are not authorized to review plates.", flags: MessageFlags.Ephemeral }).catch(() => {})
            return
        }

        request.taken = true
        collector.stop("taken")

        try {
            await request.message.edit({ components: [], content: `~~${content}~~ <@${interaction.user.id}> took the opportunity.` })
            await startReviewProcessForUser(interaction)
        } catch (e) {
            console.error(`Review session failed. Error: ${e.toString()}`)
        } finally {
            finishReviewRequest(request)
        }
    })

    collector.on("end", async (_, reason) => {
        if (reason == "taken") {
            return
        }

        if (reason == "time") {
            await request.message.edit({ components: [], content: `~~${content}~~ Nobody reviewed any plates in time.` }).catch(() => {})
        }

        finishReviewRequest(request)
    })
}

function finishReviewRequest(request) {
    if (reviewRequest === request) {
        reviewRequest = null
    }

    request.collector?.stop("finished")
    request.resolve()
}

async function startReviewProcessForUser(interaction) {
    let userId = interaction.user.id
    let tag = interaction.user.tag
    let approvedCount = 0
    let plate = null

    // Interaction tokens expire after 15 minutes, so every button press becomes the interaction used to edit the message
    let reply = interaction

    console.log(`"${tag}" started reviewing plates.`)

    await interaction.deferReply({ flags: MessageFlags.Ephemeral })

    try {
        while (true) {
            plate = await bot.getPlate()

            if (plate === null) {
                await reply.editReply({ components: [], files: [], content: `There are no plates left to review! You approved **${approvedCount} plate(s).**` })
                break
            }

            let buttons = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("Approve")
                        .setStyle(ButtonStyle.Primary)
                        .setCustomId("approve")
                )
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("Disapprove")
                        .setStyle(ButtonStyle.Danger)
                        .setCustomId("disapprove")
                )
                .addComponents(
                    new ButtonBuilder()
                        .setLabel("I'm finished reviewing plates")
                        .setStyle(ButtonStyle.Secondary)
                        .setCustomId("finished")
                        .setDisabled(app.getQueue().length == 0)
                )

            let examplePostText = util.format(bot.formats.post, plate.customerComment, plate.dmvComment, plate.verdict ? "ACCEPTED" : "DENIED")

            let message = await reply.editReply({
                files: [ new AttachmentBuilder(plate.fileName) ],
                components: [ buttons ],
                content: `Click the appropriate button to approve or disapprove this plate (\`${plate.text}\`). Please refer to the pins for moderation guidelines. This message will time out in **5 minutes**.\n\`\`\`${examplePostText}\`\`\``
            })

            let response
            try {
                response = await message.awaitMessageComponent({
                    componentType: ComponentType.Button,
                    filter: (response) => response.user.id == userId,
                    time: 60 * 5 * 1000
                })
            } catch {
                console.log(`"${tag}" stopped reviewing plates (timed out).`)
                await reply.editReply({
                    components: [],
                    files: [],
                    content: `Stopped reviewing plates (timed out). You approved **${approvedCount} plate(s).** You may always enter the command \`/review\` at any time to restart the review process.`
                })

                break
            }

            await response.deferUpdate()
            reply = response

            if (response.customId == "finished") {
                console.log(`"${tag}" stopped reviewing plates.`)
                await reply.editReply({
                    components: [],
                    files: [],
                    content: `Stopped reviewing plates. You approved **${approvedCount} plate(s).** You may always enter the command \`/review\` at any time to restart the review process and \`/queue\` to see all plates in queue to be posted.`
                })

                break
            }

            if (response.customId == "approve") {
                console.log(`"${tag}" approved plate "${plate.text}".`)
                plate.approvedBy = userId
                leaderboard.record(userId, true)
                app.addPlatesToQueue([plate])
                approvedCount++
                updateStatus(app.getQueue().length)
            } else {
                console.log(`"${tag}" disapproved plate "${plate.text}".`)
                leaderboard.record(userId, false)
                bot.discardPlate(plate)
            }

            scheduleLeaderboardUpdate()

            let verb = response.customId == "approve" ? "Approved" : "Disapproved"
            let text = plate.text
            plate = null

            await reply.editReply({ components: [], files: [], content: `**${verb} \`${text}\`.** Fetching next plate...` })
        }
    } finally {
        // Whatever plate was on screen without a decision goes back into the pool
        if (plate !== null) {
            bot.returnPlate(plate)
        }
    }

    if (reviewRequest !== null && !reviewRequest.taken && app.getQueue().length > 0) {
        let request = reviewRequest

        if (request.message !== null) {
            await request.message.edit({ components: [], content: `~~${request.message.content}~~ <@${userId}> reviewed some plates.` }).catch(() => {})
        }

        finishReviewRequest(request)
    }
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

async function updateNotification(notification, plate, results, finished) {
    let body = `Posting plate \`${plate.text}\`...${finished ? " finished!" : ""}\n`

    for (let [service, result] of Object.entries(results)) {
        body += `**${service}:** ${result.url ? `<${result.url}>` : `Service had an error. Error: \`${result.error}\``}\n`
    }

    await notification.edit(body)
}

async function notifyQueueAmount(queueAmount) {
    await channel.send(`There are **${queueAmount}** plate(s) left in the queue.`)

    if (queueAmount == 0) {
        requestReview()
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
    client.user.setPresence({ activities: [{ type: ActivityType.Custom, name: "Custom Status", state: `${queueAmount} plate(s) left to be posted` }] })
}

export default { initialize, requestReview, notify, updateNotification, notifyQueueAmount, updateStatus }