# Docker Image (GHCR)

This repository ships a production-ready `Dockerfile` and a manual GitHub Actions
workflow that builds the image and publishes it to the **GitHub Container
Registry (GHCR)**.

The image contains **no configuration**: every secret, endpoint, and tuning knob
is injected through **environment variables at container start**.

## 1. Build and publish

1. Open the **Actions** tab of the repository.
2. Select **Docker Image** in the left sidebar.
3. Click **Run workflow** and choose:

| Input | Default | Description |
|-------|---------|-------------|
| `tag` | *(empty)* | Extra image tag. Empty → short commit SHA (`sha-abc1234`). |
| `push_latest` | `true` | Also tag the image as `latest`. |
| `platforms` | `linux/amd64` | `linux/amd64` or `linux/amd64,linux/arm64`. |
| `smoke_test` | `true` | Pull the pushed image, start it, and check `/api/v1/health`. |

The workflow logs in with the built-in `GITHUB_TOKEN` (`packages: write`) and
pushes:

```
ghcr.io/kyuphoenix/ohmycaptcha:sha-abc1234
ghcr.io/kyuphoenix/ohmycaptcha:latest        # if enabled
ghcr.io/kyuphoenix/ohmycaptcha:<your-tag>    # if provided
```

If your organization restricts package creation, allow the repository under
**Settings → Actions → General → Workflow permissions**, or grant the package
write access in the package settings after the first push.

## 2. Pull the image

Public packages:

```bash
docker pull ghcr.io/kyuphoenix/ohmycaptcha:latest
```

Private packages require a PAT with `read:packages`:

```bash
echo "$GHCR_PAT" | docker login ghcr.io -u <your-user> --password-stdin
docker pull ghcr.io/kyuphoenix/ohmycaptcha:latest
```

## 3. Run with environment variables

```bash
docker run -d --name ohmycaptcha \
  -p 8000:8000 \
  -e CLIENT_KEY=your-client-key \
  -e CLOUD_BASE_URL=https://your-openai-compatible-endpoint/v1 \
  -e CLOUD_API_KEY=sk-... \
  -e CLOUD_MODEL=gpt-5.4 \
  -e LOCAL_BASE_URL=http://localhost:30000/v1 \
  -e LOCAL_MODEL=Qwen/Qwen3.5-2B \
  --restart unless-stopped \
  ghcr.io/kyuphoenix/ohmycaptcha:latest
```

Or keep everything in an env file (see the repository's `.env.example`):

```bash
cp .env.example .env   # edit values
docker run -d --name ohmycaptcha -p 8000:8000 --env-file .env \
  ghcr.io/kyuphoenix/ohmycaptcha:latest
```

Docker Compose — the repository ships a ready-made `docker-compose.yml`:

```bash
cp .env.example .env    # fill in CLIENT_KEY / CLOUD_* / LOCAL_*
docker compose up -d
```

It reads all values from `.env`, mounts a larger `/dev/shm` (Chromium is happier),
and reuses the image's health check.

## 4. Environment variables

### Server

| Variable | Description | Image default |
|----------|-------------|---------------|
| `SERVER_HOST` | Bind host | `0.0.0.0` |
| `SERVER_PORT` | Bind port (also honours `PORT`) | `8000` |

### Auth

| Variable | Description | Image default |
|----------|-------------|---------------|
| `CLIENT_KEY` | YesCaptcha-style `clientKey` expected from clients. Empty → auth disabled | *(unset)* |

### Cloud model

| Variable | Description | Image default |
|----------|-------------|---------------|
| `CLOUD_BASE_URL` | Remote OpenAI-compatible endpoint | *(unset)* |
| `CLOUD_API_KEY` | Cloud API key | *(unset)* |
| `CLOUD_MODEL` | Cloud model name | `gpt-5.4` |

### Local model

| Variable | Description | Image default |
|----------|-------------|---------------|
| `LOCAL_BASE_URL` | Self-hosted SGLang / vLLM endpoint | `http://localhost:30000/v1` |
| `LOCAL_API_KEY` | Local server API key | `EMPTY` |
| `LOCAL_MODEL` | Local model name | `Qwen/Qwen3.5-2B` |

### Behaviour

| Variable | Description | Image default |
|----------|-------------|---------------|
| `CAPTCHA_RETRIES` | Retry count | `3` |
| `CAPTCHA_TIMEOUT` | Model timeout (seconds) | `30` |
| `BROWSER_HEADLESS` | Run Chromium headless | `true` |
| `BROWSER_TIMEOUT` | Page load timeout (seconds) | `30` |
| `XVFB_SCREEN` | Virtual screen for headed mode | `1920x1080x24` |

Legacy names (`CAPTCHA_BASE_URL`, `CAPTCHA_API_KEY`, `CAPTCHA_MODEL`,
`CAPTCHA_MULTIMODAL_MODEL`) are still accepted as fallbacks.

## 5. Headed mode (better Turnstile pass rate)

`BROWSER_HEADLESS=true` is the default and the lightest option. Switching to
headed mode usually raises the pass rate on Cloudflare **managed / interactive**
challenges, because a real window avoids the artifacts headless Chromium leaks.

The container has no display, so the image ships `xvfb` and its entrypoint wraps
the process in `xvfb-run` automatically:

```bash
docker run -d --name ohmycaptcha -p 8000:8000   -e BROWSER_HEADLESS=false   --env-file .env   ghcr.io/kyuphoenix/ohmycaptcha:latest
```

With Compose, put `BROWSER_HEADLESS=false` in `.env` (or export it before
`docker compose up`). The virtual screen defaults to `1920x1080x24`; override it
with `XVFB_SCREEN`.

| | headless | headed + Xvfb |
|---|---|---|
| Startup / memory | lighter | ~1 Chromium window per solver, more RAM |
| Non-interactive challenges | usually fine | fine |
| Managed / interactive challenges | often fails | meaningfully better |
| Image size | baseline | +~20 MB (xvfb) |

Headed mode does not fix a bad egress IP — IP reputation still dominates.

## 6. Image details


- Base: `python:3.11-slim-bookworm` (pinned to Debian 12 — playwright 1.49.x has no Debian 13 dependency list)
- Chromium + system libraries installed via `playwright install --with-deps chromium`
- Runs as unprivileged user `app` (UID `10001`)
- Built-in `HEALTHCHECK` against `/api/v1/health`
- Docs tooling, tests, and CI files are excluded via `.dockerignore`

Verify a running container:

```bash
curl http://localhost:8000/api/v1/health
```
