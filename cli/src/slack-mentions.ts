import { messageDirection } from './message-direction.js'

const USER_MENTION = /<@([A-Z0-9]+)(?:\|[^>]+)?>/g
const LEADING_MENTION = /^\s*(?:<@[A-Z0-9]+(?:\|[^>]+)?>|<!subteam\^[A-Z0-9]+(?:\|[^>]+)?>)/

export function slackMessageDirection(
  text: string,
  botUserId: string,
  isBotUser: (id: string) => Promise<boolean>,
) {
  const users = new Set([...text.matchAll(USER_MENTION)].map((match) => match[1]!))
  const explicitlyMentionsBot = users.delete(botUserId)
  return messageDirection({
    explicitlyMentionsBot,
    opensWithMention: LEADING_MENTION.test(text),
    repliesToBot: false,
    mentionsOtherBot: [...users].some((id) => id.startsWith('B')),
    lookUpOtherBot: async () => {
      // Check each ID at most once, stopping as soon as direction is settled.
      for (const id of users) {
        if (await isBotUser(id)) return 'mentions another bot'
      }
      return undefined
    },
  })
}

export function stripSlackSelfMentions(text: string, botUserId: string) {
  return text.replace(USER_MENTION, (mention, id: string) => id === botUserId ? '' : mention)
}
