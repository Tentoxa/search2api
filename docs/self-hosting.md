# Self-hosted build

This branch (`self-hosted`) is [sasharun/search2api](https://github.com/sasharun/search2api) with a few
additions. `main` stays an unchanged copy of upstream.

| Addition | Where |
|---|---|
| English dashboard, messages and logs | `locales/en.json`, applied to the build by `scripts/localize.mjs` |
| Region for Parallel, e.g. the EU endpoint | `PARALLEL_BASE_URL` |
| Search token without access to the dashboard | `SEARCH2API_CLIENT_TOKEN` |
| Choice of the MCP tools | `SEARCH2API_MCP_TOOLS` |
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

## Update from upstream

```bash
git fetch upstream && git push origin upstream/main:main
git merge upstream/main
pnpm install && pnpm build:en   # lists how many texts have no translation
node scripts/localize.mjs --missing
```

Add the missing texts to `locales/en.json`, then push. The image build fails while a translation is missing.
