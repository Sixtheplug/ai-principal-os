# DNS-AID Discovery Records for `autonomousprincipal.com`

Copy-paste DNS-AID (`SVCB` / `TXT`) records for optional registrar configuration. These records allow DNS-native autonomous agents to discover PrincipalOS MCP, A2A, and Robinhood Chain `4663` identity endpoints without prior HTTP crawling.

## SVCB Record (RFC 9460 / DNS-AID)

```zone
_a2a._agents.autonomousprincipal.com. 300 IN SVCB 1 www.autonomousprincipal.com. alpn="h2,h3" port="443"
_mcp._agents.autonomousprincipal.com. 300 IN SVCB 1 www.autonomousprincipal.com. alpn="h2,h3" port="443"
```

## TXT Records

```zone
_a2a._agents.autonomousprincipal.com. 300 IN TXT "v=aid1;p=a2a;u=https://www.autonomousprincipal.com/.well-known/agent.json;chain=eip155:4663"
_mcp._agents.autonomousprincipal.com. 300 IN TXT "v=aid1;p=mcp;u=https://www.autonomousprincipal.com/capital/mcp;chain=eip155:4663"
_erc8004._agents.autonomousprincipal.com. 300 IN TXT "v=erc8004;chain=4663;identity=0xa9de6799ADDa97Bf948c598E98bbF69216eE1EA5;serviceDir=0x6C4FCd4C8f0cD0646567154A10296670fff65E22"
```

## Notes
- Hosted HTTP/A2A aliases are live immediately at `/.well-known/agent.json` and `/.well-known/agent-card.json` (zero registrar API required).
- Update `TXT` values if a future governance migration promotes new canonical registry addresses.
