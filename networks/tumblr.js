import fs from "node:fs"
import { createClient } from "tumblr.js"

import bot from "../bot.js"

const name = "Tumblr"
const globalTags = [ "bot", "ca-dmv-bot", "california", "dmv", "funny", "government", "lol", "public records" ]

var client
var blogName

// This is designed to work with only *one* blog!

async function authenticate(credentials) {
    client = createClient({
        consumer_key: credentials.consumerKey,
        consumer_secret: credentials.consumerSecret,
        token: credentials.accessToken,
        token_secret: credentials.accessTokenSecret
    })

    try {
        await loadBlog()
    } catch (e) {
        // Retried on the next post
        console.error(`Failed to log into Tumblr. Error: ${e.toString()}`)
    }
}

async function loadBlog() {
    let { user } = await client.userInfo()
    let blog = user.blogs.find(blog => blog.primary) ?? user.blogs[0]

    blogName = blog.name

    console.log(`Logged into Tumblr as "${user.name}" (blog name: "${blogName}", blog title: "${blog.title}")`)
}

/**
 * NPF text block with the speaker (e.g. "Customer:") in bold. Formatting ranges are counted in code points.
 */
function speakerBlock(speaker, text) {
    return {
        type: "text",
        text: `${speaker}: ${text}`,
        formatting: [{ type: "bold", start: 0, end: Array.from(`${speaker}:`).length }]
    }
}

async function post(plate) {
    if (blogName === undefined) {
        await loadBlog()
    }

    let altText = bot.formatAltText(plate.text)
    let verdict = plate.verdict ? "ACCEPTED" : "DENIED"

    let response = await client.createPost(blogName, {
        content: [
            {
                type: "image",
                media: fs.createReadStream(plate.fileName),
                alt_text: altText
            },
            speakerBlock("Customer", plate.customerComment),
            speakerBlock("DMV", plate.dmvComment),
            speakerBlock("Verdict", verdict)
        ],
        tags: [ altText.replaceAll("\"", "").replaceAll(".", "").replaceAll(",", ""), verdict, ...globalTags ],
        source_url: bot.repositoryURL
    })

    return `https://www.tumblr.com/${blogName}/${response.id}`
}

function updateBio() {
    // Tumblr doesn't support updating a blog's description through the API. :-(
}

export default { name, authenticate, post, updateBio }
