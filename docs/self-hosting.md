# Self-hosted build

This branch (`self-hosted`) is [sasharun/search2api](https://github.com/sasharun/search2api) with a few
additions. `main` stays an unchanged copy of upstream.

| Addition | Where |
|---|---|
| English dashboard, messages and logs | `locales/en.json`, applied to the build by `scripts/localize.mjs` |
| Region for Parallel, e.g. the EU endpoint | `PARALLEL_BASE_URL` |
| Search token without access to the dashboard | `SEARCH2API_CLIENT_TOKEN` |
| Choice of the MCP tools | `SEARCH2API_MCP_TOOLS` |
| Provider requests only through the proxy pool | `SEARCH2API_EGRESS=pool`, see below |
| Docker image, built on every push | `Dockerfile`, `.github/workflows/image.yml` |

The static price comparison page of upstream is removed.

## Run

```yaml
services:
  search2api:
    image: ghcr.io/tentoxa/search2api:sha-<commit>
    command: ["--public-origin", "https://search.example.com"]
    environment:
      SEARCH2API_TOKEN: ${SEARCH2API_TOKEN}                 # dashboard and settings
      SEARCH2API_CLIENT_TOKEN: ${SEARCH2API_CLIENT_TOKEN}   # MCP and search API only
      SEARCH2API_MCP_TOOLS: search_web,fetch_url            # empty = all tools
      PARALLEL_BASE_URL: https://eu.parallel.ai             # empty = default endpoint (US)
    volumes:
      - data:/data
    ports:
      - "6277:6277"
    read_only: true
    tmpfs: [/tmp]
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    restart: unless-stopped
volumes:
  data:
```

`--public-origin` must match the address in the browser; other hosts are refused. Provider keys are added
in the dashboard and stored in `/data/config.json`. With `PARALLEL_BASE_URL` set, Parallel needs a key,
because its keyless server runs only in the US.

## Proxy pool only

With `SEARCH2API_EGRESS=pool` every request to a provider leaves through the pool under **Proxy pools** (HTTP or
SOCKS5):

- Every active key gets its own proxy automatically, so no two keys share a proxy and each request leaves
  through the proxy of the key that sends it. The provider always sees the same address for that key. The
  binding is stored in `/data/egress.json` and survives restarts. It can be changed in **API keys → Edit**.
- Multiple keys per provider are allowed. Each new or re-enabled key gets a free proxy from the pool; when a
  key is turned off or deleted, its proxy is free for another key.
- If a proxy fails twice in a row before a request is sent, the key gets another free proxy and keeps it.
- There is no direct fallback. Without a working proxy the request fails, and code that would connect directly is
  blocked, including keyless access and Steel browser sessions.
- TLS is checked end to end, so a proxy sees the provider's host name but not the key or the query.
- Per-key or per-engine outbound proxy settings do not apply in this mode; every key gets its proxy from the
  pool. A rate limit is never answered by changing the proxy.

## Parallel account access (optional)

**API keys → Parallel → Advanced: account access** takes an Account API client credential from
platform.parallel.ai with exactly **List apps**, **Create API keys** and **Read balance**. With it

- the balance is shown in dollars, refreshed every 10 minutes, and marked below $1;
- a search key is created if there is none. Another one can be added on demand and starts turned off,
  because a fresh key needs about an hour on the EU endpoint.

The credential is stored in `/data/account-parallel.json` (mode 0600), is never sent to the browser and uses
the proxy of the search key in proxy pool mode. The search token cannot reach it.

## Update from upstream

```bash
git fetch upstream && git push origin upstream/main:main
git merge upstream/main
pnpm install && pnpm build:en   # lists how many texts have no translation
node scripts/localize.mjs --missing
```

Add the missing texts to `locales/en.json`, then push. The image build fails while a translation is missing.
