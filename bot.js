import { createCanvas, GlobalFonts, loadImage } from "@napi-rs/canvas"
import crypto from "node:crypto"
import csv from "csv-parser"
import fs from "node:fs"
import path from "node:path"
import util from "node:util"

import moderation from "./moderation.js"
import twitter from "./networks/twitter.js"
import mastodon from "./networks/mastodon.js"
import tumblr from "./networks/tumblr.js"
import bluesky from "./networks/bluesky.js"

const __dirname = path.resolve()
const services = {
//  "twitter": twitter,
//  "mastodon": mastodon,
    "tumblr": tumblr,
    "bluesky": bluesky
}

GlobalFonts.registerFromPath(path.join(__dirname, "resources", "fonts", "licenseplate.ttf"), "License Plate")
GlobalFonts.registerFromPath(path.join(__dirname, "resources", "fonts", "cascadiacode.ttf"), "Cascadia Code")

const repositoryURL = "https://github.com/rjindael/ca-dmv-bot"
const symbols = { "#": "hand", "$": "heart", "+": "plus", "&": "star", "/": "" }
const formats = {
    altText: "California license plate with text \"%s\".",
    bio: "Real personalized license plate applications that the California DMV received from 2015-2017. Posts hourly. Not the CA DMV. (%d% complete)",
    post: "Customer: %s\nDMV: %s\n\nVerdict: %s"
}

var records = []
var totalSourceRecords = 0

async function initialize(credentials) {
//  await services.twitter.authenticate(credentials.twitter)
//  await services.mastodon.authenticate(credentials.mastodon)
    await services.tumblr.authenticate(credentials.tumblr)
    await services.bluesky.authenticate(credentials.bluesky)

    if (!fs.existsSync("./resources")) {
        throw "Bad install"
    }

    let sourceRecords = []
    for (let file of fs.readdirSync("./resources/workbooks")) {
        if (file.split(".").pop() == "csv") {
            await new Promise((resolve) => {
                fs.createReadStream(`./resources/workbooks/${file}`).pipe(csv()).on("data", record => sourceRecords.push(record)).on("end", resolve)
            })
        }
    }

    totalSourceRecords = sourceRecords.length

    if (!fs.existsSync("./data") || !fs.existsSync("./data/records.json")) {
        fs.mkdirSync("./data/tmp", { recursive: true })
        fs.writeFileSync("./data/queue.json", "[]")
        fs.writeFileSync("./data/posted.json", "[]")

        /**
         * plate, review_reason_code, customer_meaning, reviewer_comments, status
         * text,                      customer,         dmv,               verdict
         */
        
        let parsedSourceRecords = []

        for (let i = 0; i < sourceRecords.length; i++) {
            // hack
            if (sourceRecords[i].plate === undefined) {
                sourceRecords[i].plate = Object.values(sourceRecords[i])[0]
            }

            if (!sourceRecords[i].plate.length || (sourceRecords[i].status != "N" && sourceRecords[i].status != "Y")) {
                continue
            }

            parsedSourceRecords.push({
                "text": sourceRecords[i].plate.toUpperCase(),
                "customerComment": correctClericalErrors(sourceRecords[i].customer_meaning),
                "dmvComment": correctClericalErrors(sourceRecords[i].reviewer_comments),
                "verdict": sourceRecords[i].status == "Y"
            })
        }

        fs.writeFileSync("./data/records.json", JSON.stringify(parsedSourceRecords))
    }

    records = JSON.parse(fs.readFileSync("./data/records.json"))
}

/**
 * This is a small function to automatically correct clerical errors that exist in the source record data.
 * Many entries have columns that are like "NO MEANING REG 17", "NO MICRO", "NOT ON QUICKWEB YET".
 * 
 * If a comment contains a matching keyword, it modifies it to become a meaningless "(not on record)"
 * so that the plate may still be posted while preserving clarity.
 * 
 * This also strips enclosing quotation marks and duplicate quotation marks.
 */
function correctClericalErrors(comment) {
    if (!comment.length) { 
        return "(not on record)"
    }

    let matches = ["no micro", "not on micro", "reg 17", "quickweb", "quick web"]
    for (let i = 0; i < matches.length; i++) {
        if (comment.toLowerCase().includes(matches[i]) || comment.toLowerCase().trim() == matches[i]) {
            return "(not on record)"
        }
    }

    if (comment[0] == "\"" && comment[comment.length - 1] == "\"") {
        comment = comment.slice(1, -1)
    }

    comment = comment.replaceAll("\"\"", "\"")

    return comment
}

async function post(plate) {
    process.stdout.write(`Posting plate "${plate.text}"... `)

    let notification = await moderation.notify(plate)
    let urls = {}

    for (let [_, service] of Object.entries(services)) {
        try {
            urls[service.name] = await service.post(plate)
        } catch (e) {
            urls[service.name] = ` Service had an error. Error: \`${e.toString()}\` `
        }

        await moderation.updateNotification(notification, plate, urls, Object.keys(urls).length == Object.keys(services).length)
    }

    removePlate(plate)

    process.stdout.write("posted!\n")
}

async function getPlate() {
    let fileName = `./data/tmp/${crypto.randomBytes(16).toString("hex")}.png`
    let index = Math.floor(Math.random() * records.length)
    let plate = records[index]

    await drawPlateImage(plate.text, fileName)

    return {
        "index": index,
        "fileName": path.resolve(fileName),
        "text": plate.text,
        "customerComment": plate.customerComment,
        "dmvComment": plate.dmvComment,
        "verdict": plate.verdict
    }
}

function removePlateFromRecords(plate) {
    records.splice(plate.index, 1)
    fs.writeFileSync("./data/records.json", JSON.stringify(records))
}

function removePlate(plate) {
    // fs.unlinkSync(plate.fileName)

    let posted = JSON.parse(fs.readFileSync("./data/posted.json"))
    posted.push(plate)
    fs.writeFileSync("./data/posted.json", JSON.stringify(posted))
}

async function drawPlateImage(text, fileName) {
    let template = await loadImage(path.join(__dirname, "resources", "template.png"))
    let canvas = createCanvas(template.width, template.height)
    let context = canvas.getContext("2d")

    context.drawImage(template, 0, 0)

    // Draw license plate text, with a darker strip along the bottom edge of the characters to look embossed
    context.font = "240px \"License Plate\""
    context.textAlign = "center"
    context.textBaseline = "alphabetic"
    context.fillStyle = "#1F2A64"
    context.fillText(text, 641, 537, 1060)

    context.save()
    context.beginPath()
    context.rect(0, 531, canvas.width, 6)
    context.clip()
    context.fillStyle = "#0E1440"
    context.fillText(text, 641, 537, 1060)
    context.restore()

    // Draw watermark
    context.font = "20.5px \"Cascadia Code\""
    context.textAlign = "right"
    context.textBaseline = "bottom"
    context.fillStyle = "#262626"
    context.fillText(repositoryURL, canvas.width - 25, canvas.height - 21)

    fs.writeFileSync(fileName, await canvas.encode("png"))
}

async function updateBio() {
    let percentage = (((totalSourceRecords - records.length) / totalSourceRecords) * 100).toFixed(2)

    for (let [_, service] of Object.entries(services)) {
        try {
            await service.updateBio(util.format(formats.bio, percentage))
        } catch (e) {
            console.log(`Service "${service.name}" had an error while updating the account bio. Error: ${e.toString}`)
        }
    }
}

function formatAltText(text) {
    let formattedText = ""
    
    for (let i = 0; i < text.length; i++) {
        if (text[i] == "/") {
            formattedText += " "
            continue
        }

        if (symbols[text[i]]) {
            formattedText += ` (${symbols[text[i]]}) `
            continue
        }

        formattedText += text[i]
    }

    formattedText = formattedText.trim()
    return util.format(formats.altText, formattedText)
}

export default { repositoryURL, formats, initialize, post, getPlate, removePlate, removePlateFromRecords, updateBio, formatAltText }