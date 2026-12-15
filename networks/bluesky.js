import fs from "node:fs"
import { AtpAgent, AtUri, RichText } from "@atproto/api"
import util from "node:util"

import bot from "../bot.js"

const name = "Bluesky"
const maxGraphemes = 300
const maxImageSize = 2000000
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" })

var agent
var credentials

async function authenticate(newCredentials) {
    credentials = newCredentials
    agent = new AtpAgent({ service: credentials.service })

    try {
        await login()
    } catch (e) {
        // Logging in is retried on the next post
        console.error(`Failed to log into Bluesky. Error: ${e.toString()}`)
    }
}

async function login() {
    let response = await agent.login({ identifier: credentials.identifier, password: credentials.password })
    console.log(`Logged into Bluesky as @${response.data.handle}`)
}

/**
 * The agent refreshes the session by itself, but if the refresh token is no longer valid (e.g. the bot was down for a
 * while) the session is dropped and every request fails. When that happens, log in again and retry once.
 */
async function withSession(callback) {
    if (!agent.hasSession) {
        await login()
    }

    try {
        return await callback()
    } catch (e) {
        if (agent.hasSession) {
            throw e
        }

        await login()
        return await callback()
    }
}

function graphemeLength(text) {
    return new RichText({ text }).graphemeLength
}

function truncate(text, length) {
    let graphemes = Array.from(segmenter.segment(text), ({ segment }) => segment)

    if (graphemes.length <= length) {
        return text
    }

    return graphemes.slice(0, Math.max(length - 3, 0)).join("").trimEnd() + "..."
}

/**
 * Splits text into chunks that fit in a post, preferring to break on spaces.
 */
function chunk(text) {
    let chunks = []
    let current = ""

    for (let word of text.split(" ")) {
        let next = current.length ? `${current} ${word}` : word

        if (graphemeLength(next) <= maxGraphemes) {
            current = next
            continue
        }

        if (current.length) {
            chunks.push(current)
        }

        current = word

        while (graphemeLength(current) > maxGraphemes) {
            let graphemes = Array.from(segmenter.segment(current), ({ segment }) => segment)
            chunks.push(graphemes.slice(0, maxGraphemes).join(""))
            current = graphemes.slice(maxGraphemes).join("")
        }
    }

    if (current.length) {
        chunks.push(current)
    }

    return chunks
}

/**
 * Fits the post into Bluesky's character limit by trimming the comments, giving each comment at least half of the
 * remaining space. Any comment that had to be trimmed is posted in full as a reply.
 */
function formatPost(plate) {
    let verdict = plate.verdict ? "ACCEPTED" : "DENIED"
    let text = util.format(bot.formats.post, plate.customerComment, plate.dmvComment, verdict)

    if (graphemeLength(text) <= maxGraphemes) {
        return { text, replies: [] }
    }

    let available = maxGraphemes - graphemeLength(util.format(bot.formats.post, "", "", verdict))
    let customerLength = graphemeLength(plate.customerComment)
    let dmvLength = graphemeLength(plate.dmvComment)
    let half = Math.floor(available / 2)

    let dmvBudget = customerLength <= half ? available - customerLength : Math.max(half, available - customerLength)
    dmvBudget = Math.min(dmvBudget, dmvLength)
    let customerBudget = available - dmvBudget

    let customerComment = truncate(plate.customerComment, customerBudget)
    let dmvComment = truncate(plate.dmvComment, dmvBudget)
    let replies = []

    if (customerComment != plate.customerComment) {
        replies.push(...chunk(`Customer: ${plate.customerComment}`))
    }

    if (dmvComment != plate.dmvComment) {
        replies.push(...chunk(`DMV: ${plate.dmvComment}`))
    }

    return { text: util.format(bot.formats.post, customerComment, dmvComment, verdict), replies }
}

async function post(plate) {
    let image = fs.readFileSync(plate.fileName)

    if (image.length > maxImageSize) {
        throw new Error(`Image is too large (${image.length} bytes, max is ${maxImageSize})`)
    }

    let { text, replies } = formatPost(plate)

    return await withSession(async () => {
        let upload = await agent.uploadBlob(image, { encoding: "image/png" })
        let root = await agent.post({
            text,
            embed: {
                $type: "app.bsky.embed.images",
                images: [{
                    image: upload.data.blob,
                    alt: bot.formatAltText(plate.text),
                    aspectRatio: { width: image.readUInt32BE(16), height: image.readUInt32BE(20) }
                }]
            }
        })

        let parent = root
        for (let reply of replies) {
            parent = await agent.post({
                text: reply,
                reply: {
                    root: { uri: root.uri, cid: root.cid },
                    parent: { uri: parent.uri, cid: parent.cid }
                }
            })
        }

        return `https://bsky.app/profile/${agent.session.handle}/post/${new AtUri(root.uri).rkey}`
    })
}

async function updateBio(text) {
    await withSession(async () => {
        await agent.upsertProfile((existing) => ({ ...existing, description: text }))
    })
}

export default { name, authenticate, post, updateBio }
