---
'@etherkit/burner-wallet': patch
---

Until its node has answered `eth_chainId`, the burner no longer makes every request wait for its first ask. 0.2.3 remembered the first ask itself, so a first ask that was held or lost (a chain still booting answers its first reads late) held every later `eth_chainId` with it, until connect's 5 s timeout. Now only an answer is remembered: until there is one, each request asks the node again and takes whichever ask answers first. Once answered, `eth_chainId` is answered from memory as in 0.2.3.
