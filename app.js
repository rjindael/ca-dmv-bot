import fs from "node:fs"
import schedule from "node-schedule"

import bot from "./bot.js"
import moderation from "./moderation.js"

var queue = []
var isRunning = false

async function run() {
    // Waiting on moderators can take longer than an hour, so don't let scheduled runs pile up
    if (isRunning) {
        return
    }

    isRunning = true

    try {
        while (queue.length == 0) {
            await moderation.requestReview()
        }

        await postNextPlate()
    } catch (e) {
        console.error(`Failed to post plate. Error: ${e.toString()}`)
    } finally {
        isRunning = false
    }
}

async function postNextPlate() {
    let plate = queue.pop()
    saveQueue()

    await bot.post(plate)

    moderation.updateStatus(queue.length)
    await moderation.notifyQueueAmount(queue.length)
}

async function initialize() {
    if (fs.existsSync("./.env")) {
        process.loadEnvFile("./.env")
    }

    await moderation.initialize({
        token: process.env.DISCORD_TOKEN,
        channelId: process.env.DISCORD_CHANNEL_ID,
        moderatorRoleId: process.env.DISCORD_MODERATOR_ROLE_ID,
        ownerUserId: process.env.DISCORD_OWNER_USER_ID,
        leaderboardChannelId: process.env.DISCORD_LEADERBOARD_CHANNEL_ID
    })

    await bot.initialize({
//      twitter: {
//          appKey: process.env.TWITTER_CONSUMER_KEY,
//          appSecret: process.env.TWITTER_CONSUMER_SECRET,
//          accessToken: process.env.TWITTER_ACCESS_TOKEN,
//          accessSecret: process.env.TWITTER_ACCESS_TOKEN_SECRET
//      },

//      mastodon: {
//          url: process.env.MASTODON_URL,
//          accessToken: process.env.MASTODON_ACCESS_TOKEN
//      },

        tumblr: {
            consumerKey: process.env.TUMBLR_CONSUMER_KEY,
            consumerSecret: process.env.TUMBLR_CONSUMER_SECRET,
            accessToken: process.env.TUMBLR_TOKEN,
            accessTokenSecret: process.env.TUMBLR_TOKEN_SECRET
        },

        bluesky: {
            service: process.env.BLUESKY_SERVICE,
            identifier: process.env.BLUESKY_IDENTIFIER,
            password: process.env.BLUESKY_PASSWORD
        }
    })

    queue = JSON.parse(fs.readFileSync("./data/queue.json"))

    // Hourly
    schedule.scheduleJob("0 * * * *", async () => {
        await run()
    })

    // Daily (at 0:00)
    schedule.scheduleJob("0 0 * * *", async () => {
        await bot.updateBio()
    })

    moderation.updateStatus(queue.length)
    await bot.updateBio()
}

function getQueue() {
    return queue
}

function addPlatesToQueue(plates) {
    queue = [ ...plates ].reverse().concat(queue)
    saveQueue()
}

function saveQueue() {
    fs.writeFileSync("./data/queue.json", JSON.stringify(queue))
}

initialize()

export default { getQueue, addPlatesToQueue, postNextPlate }