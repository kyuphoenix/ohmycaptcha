# syntax=docker/dockerfile:1
#
# Production image for OhMyCaptcha.
#
# All runtime configuration is injected through environment variables, so the
# same image works for local `docker run`, Docker Compose, Kubernetes, or GHCR
# pulls. See docs/deployment/docker.md for the full variable list.
#
#   docker run -p 8000:8000 \
#     -e CLIENT_KEY=your-client-key \
#     -e CLOUD_BASE_URL=https://your-endpoint/v1 \
#     -e CLOUD_API_KEY=sk-... \
#     ghcr.io/kyuphoenix/ohmycaptcha:latest

# Pinned to Debian 12 (bookworm) on purpose: playwright 1.49.x ships dependency
# lists up to Debian 12. `python:3.11-slim` now resolves to Debian 13 (trixie),
# where `playwright install --with-deps` falls back to the ubuntu20.04 list and
# fails on packages that no longer exist (ttf-unifont, ttf-ubuntu-font-family).
FROM python:3.11-slim-bookworm

# ── Base environment ──────────────────────────────────────────────────────────
# PLAYWRIGHT_BROWSERS_PATH keeps Chromium in a fixed, world-readable location so
# the unprivileged runtime user can use it.
ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# ── Unprivileged runtime user (created early so COPY can chown in one layer) ───
RUN useradd --create-home --uid 10001 app

# ── Python dependencies (cached layer) ────────────────────────────────────────
COPY requirements.txt ./
RUN pip install --no-cache-dir --root-user-action=ignore -r requirements.txt

# ── Playwright Chromium + its system libraries ────────────────────────────────
RUN playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*

# ── Xvfb ─────────────────────────────────────────────────────────────────────
# Only used when BROWSER_HEADLESS=false: headed Chromium needs an X display.
# See docker/entrypoint.sh.
# xauth is required by xvfb-run to create the auth cookie; --no-install-recommends
# would otherwise drop it (the xvfb package only Recommends it).
RUN apt-get update \
    && apt-get install -y --no-install-recommends xvfb xauth \
    && rm -rf /var/lib/apt/lists/*

# ── Entrypoint (adds Xvfb wrapper for headed mode) ────────────────────────────
COPY --chown=app:app docker/entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# ── Application code ──────────────────────────────────────────────────────────
COPY --chown=app:app . .

# ── Default (non-secret) runtime configuration ────────────────────────────────
# Every value below can be overridden at `docker run` / `docker compose` time
# with `-e VAR=value` or `--env-file .env`.
#
# Secrets intentionally have NO default and must be injected at runtime:
#   CLIENT_KEY, CLOUD_API_KEY, CLOUD_BASE_URL, LOCAL_API_KEY (optional)
# (LOCAL_API_KEY is not declared here so the image never carries an API-key
#  shaped ENV; the application defaults it to "EMPTY" on its own.)
ENV SERVER_HOST=0.0.0.0 \
    SERVER_PORT=8000 \
    BROWSER_HEADLESS=true \
    BROWSER_TIMEOUT=30 \
    CAPTCHA_RETRIES=3 \
    CAPTCHA_TIMEOUT=30 \
    CLOUD_MODEL=gpt-5.4 \
    LOCAL_BASE_URL=http://localhost:30000/v1 \
    LOCAL_MODEL=Qwen/Qwen3.5-2B

# ── Unprivileged runtime user ─────────────────────────────────────────────────
USER app

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD python -c "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('SERVER_PORT', '8000') + '/api/v1/health', timeout=4)"

# Set BROWSER_HEADLESS=false to run headed under Xvfb (better Turnstile pass rate).
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["python", "main.py"]
