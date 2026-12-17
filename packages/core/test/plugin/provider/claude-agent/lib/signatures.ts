export * as SignatureFixtures from "./signatures"

// Thinking-block signatures laid out like real Claude Opus 5.5 ones: the same plaintext header {1: 20, 3: 2, 7: 1,
// 8: label}, with random bytes where a real signature has its nonces and encrypted thinking. Real signatures are not
// used because their encrypted part is the user's own thinking, and older layouts carry account IDs in the clear.
export const narration =
  "CAQSwwEKEQgUGAI4AUIJbmFycmF0aW9uEgyBupk7hjtwLnJK704aDCmb0N2ljIU+53QQziIwjdL8Hdn7fe7clLx8BLc8Rs+CDJz5Gs3GISWKrZYKnpw5Ncr6kUfjmZGaPFtgbSkFKmA3Zbf3c2VrHqbFu+Y3IPENcoA0FuZ01tpKSjGHUtZkovbo8QzwXRuvtFJ+nRths2KinEWw5fFzJqRSojrCVhEst5Q2fXzjQcIlT159/A7DpAZdm8vnUZ3I/x8mqt9wMtkYAQ=="
export const thinking =
  "CAQSwgEKEAgUGAI4AUIIdGhpbmtpbmcSDOnfaYKVb2zUZuPgTRoMuk6d6Z6ueuWmc4hKIjA4bvwsqm6Dwk/+J/QffylUT4ueT1AIOO3ezgvXwLvtLN2fA45BzBKBzsd1y7xI0BQqYFzN1rHQzVcoCN6QULKMERwAHwAXb75BE3IPoASbM++QiDF6Z0/VG++zRvLcKmiYHxcM6+A7kYH27iToDZaZ/A2kt/g2MhhSjjHat+mTcIbVO2NDhX5kDDjNnWA6mg+wYBgB"
// The same layout with a label that is neither of the known ones ("summary").
export const unknown =
  "CAQSwQEKDwgUGAI4AUIHc3VtbWFyeRIMD4mC2Ff36bzXhYwbGgzt24rYMbQ4nAJ2QTYiMBvYVORH0xxdzZn9aKVXr3Iyy3pGhgm6Fn79lYqZM/RWLNFPzK/A6EBMTRi/+xKN4SpgPeVSeyARMr5ZaXjA9/9vTyIddf57MWMQvO4QpAbzfoFtxvp/+yvHy4f8IrsycPKYuQA4zkXXOwNfbLWzNPAeyiMDyYy7tAv4mOpwkyUAS3Wue/sTJWGqCmCWblMIkeypGAE="
