import fs from "fs-extra"

const fileName = "./data/leaderboard.json"

var data = null

function load() {
    if (data !== null) {
        return data
    }

    data = fs.existsSync(fileName) ? JSON.parse(fs.readFileSync(fileName)) : {}
    data.moderators ??= {}
    data.message ??= null

    return data
}

function save() {
    fs.writeFileSync(fileName, JSON.stringify(load()))
}

function record(userId, approved) {
    let moderators = load().moderators
    moderators[userId] ??= { approved: 0, disapproved: 0 }
    moderators[userId][approved ? "approved" : "disapproved"]++

    save()
}

/**
 * Sorted by most approved plates first, with total plates reviewed as the tiebreaker.
 */
function getRankings() {
    return Object.entries(load().moderators)
        .map(([userId, stats]) => ({ userId, ...stats }))
        .sort((a, b) => (b.approved - a.approved) || ((b.approved + b.disapproved) - (a.approved + a.disapproved)))
}

function getMessage() {
    return load().message
}

function setMessage(channelId, messageId) {
    load().message = { channelId, messageId }
    save()
}

export default { record, getRankings, getMessage, setMessage }
