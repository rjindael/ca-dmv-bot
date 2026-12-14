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
                let mapHeaders = ({ header }) => header.replace(/^\uFEFF/, "").trim()
                fs.createReadStream(`./resources/workbooks/${file}`).pipe(csv({ mapHeaders })).on("data", record => sourceRecords.push(record)).on("end", resolve)
            })
        }
    }

    totalSourceRecords = sourceRecords.length

    fs.mkdirSync("./data/tmp", { recursive: true })

    for (let file of ["queue.json", "posted.json", "disapproved.json"]) {
        if (!fs.existsSync(`./data/${file}`)) {
            fs.writeFileSync(`./data/${file}`, "[]")
        }
    }

    if (!fs.existsSync("./data/records.json")) {

        /**
         * plate, review_reason_code, customer_meaning, reviewer_comments, status
         * text,                      customer,         dmv,               verdict
         */
        
        let parsedSourceRecords = []

        for (let i = 0; i < sourceRecords.length; i++) {
            if (!sourceRecords[i].plate?.length || (sourceRecords[i].status != "N" && sourceRecords[i].status != "Y")) {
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

    // The image may be gone if the bot was moved or data/tmp was cleared, so draw it again
    if (!fs.existsSync(plate.fileName)) {
        await drawPlateImage(plate.text, plate.fileName)
    }

    let notification = await moderation.notify(plate)
    let results = {}

    for (let [_, service] of Object.entries(services)) {
        try {
            results[service.name] = { url: await service.post(plate) }
        } catch (e) {
            console.error(`Service "${service.name}" had an error while posting. Error: ${e.toString()}`)
            results[service.name] = { error: e.toString() }
        }

        await moderation.updateNotification(notification, plate, results, Object.keys(results).length == Object.keys(services).length)
    }

    appendToFile("./data/posted.json", plate)
    fs.rmSync(plate.fileName, { force: true })

    process.stdout.write("posted!\n")
}

/**
 * Takes a random plate out of the records so that nobody else reviewing at the same time can get it.
 * It has to be put back with returnPlate if it ends up not being approved or disapproved.
 */
async function getPlate() {
    if (records.length == 0) {
        return null
    }

    let [ record ] = records.splice(Math.floor(Math.random() * records.length), 1)
    saveRecords()

    let fileName = path.resolve(`./data/tmp/${crypto.randomBytes(16).toString("hex")}.png`)

    try {
        await drawPlateImage(record.text, fileName)
    } catch (e) {
        records.push(record)
        saveRecords()

        throw e
    }

    return { fileName, ...record }
}

function returnPlate(plate) {
    records.push({
        "text": plate.text,
        "customerComment": plate.customerComment,
        "dmvComment": plate.dmvComment,
        "verdict": plate.verdict
    })

    saveRecords()
    fs.rmSync(plate.fileName, { force: true })
}

function discardPlate(plate) {
    appendToFile("./data/disapproved.json", plate)
    fs.rmSync(plate.fileName, { force: true })
}

function saveRecords() {
    fs.writeFileSync("./data/records.json", JSON.stringify(records))
}

function appendToFile(fileName, plate) {
    let plates = JSON.parse(fs.readFileSync(fileName))
    plates.push(plate)
    fs.writeFileSync(fileName, JSON.stringify(plates))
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
            console.log(`Service "${service.name}" had an error while updating the account bio. Error: ${e.toString()}`)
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

export default { repositoryURL, formats, initialize, post, getPlate, returnPlate, discardPlate, updateBio, formatAltText }