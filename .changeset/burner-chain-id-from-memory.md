---
'@etherkit/burner-wallet': patch
---

The burner answers `eth_chainId` from memory. It asks its node once, at creation, and answers every later `eth_chainId`, and the chain check in `wallet_switchEthereumChain` and `wallet_addEthereumChain`, from that answer. It is bound to one node, so the chain id cannot change under it. Forwarding each `eth_chainId` made it wait behind whatever the node was doing: a local dev chain serves one request at a time, so during a heavy `eth_call` the answer took several seconds and `@etherplay/connect` (which gives it 5 s) failed to connect with "Promise timed out after 5000ms". A failed ask is forgotten rather than cached, so a node that was not up yet is asked again by the next request.

With `impersonateAddresses`, the one-time impersonation that the first account request used to make (and wait for) now runs at load, once the node has answered the chain id ask, so a connect does not wait behind a busy node for `eth_accounts` either.
