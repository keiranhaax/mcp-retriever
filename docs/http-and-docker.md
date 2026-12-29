# Running over HTTP or Docker

The core server runs over stdio:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run build
node dist/index.js
```

Two optional paths put it on the network.

## Hardened MCP HTTP deployment

This fork includes a production deployment path:

```text
client -> HTTP guard -> mcp-proxy@6.7.3 -> stdio server
```

It supports modern MCP `2026-07-28` and stateless legacy MCP
`2025-11-25` on `POST /mcp`. It has two unauthenticated health routes:
`GET /ping` answers `pong` from the proxy alone, and `GET /ready`
answers 200 only when the proxy can ping the stdio server, so probe
`/ready`. The legacy `/sse` route is intentionally retired.

The reliability candidate checks the API key in constant time in the
guard **before body intake**, and checks it again in the proxy.
Connection, concurrent-request, and global request-rate bounds are
configurable. The pinned transport patches are applied through
`pnpm-workspace.yaml` and `pnpm-lock.yaml`, not manual dependency
edits. See:

- [Production deployment](deployment.md)
- [MCP 2026-07-28 architecture decision](architecture-decision-mcp-2026-07-28.md)
- [Provider synchronization matrix](provider-synchronization.md)

The checked-in production runbook documents this fork's deployed
topology. Adapt hosts, ports, process management, and credentials for
your own environment.

## Docker and OpenAPI

The Docker image uses MCPO to expose the stdio server as HTTP/OpenAPI
for clients such as OpenWebUI:

```bash
git clone https://github.com/keiranhaax/mcp-retriever.git
cd mcp-retriever
cp .env.example .env 2>/dev/null || touch .env
# Set a non-blank MCP_API_KEY and only the provider keys you need
docker compose up -d --build
```

The default container port is `8000`, and the generated MCPO route is
`/retriever`. This Docker/MCPO path is separate from the hardened
native `/mcp` deployment described above. Compose injects `.env`,
requires `MCP_API_KEY`, and publishes only on `127.0.0.1` by default.
MCPO requires the configured key in its Bearer authentication header,
including for documentation routes (`strict_auth`). `MCPO_BIND_HOST`
changes the host publication address; `PORT` changes both ports. Do
not expose it publicly without a separately reviewed ingress policy.
MCPO and its Python dependencies are pinned and installed at image
build time. No runtime package download or shell-based credential
substitution is used. The temporary JSON configuration is private; the
inbound API key is neither in that file nor the command line.
