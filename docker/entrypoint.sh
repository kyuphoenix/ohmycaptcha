#!/bin/sh
# Container entrypoint.
#
# Chromium refuses to start in headed mode without an X display, so when
# BROWSER_HEADLESS is off we wrap the process in xvfb-run (virtual framebuffer).
# Headless stays the default and needs no display at all.
set -e

# Mirror src/core/config.py: "1" / "true" / "yes" (case-insensitive) = headless.
# Anything else = headed, which is the risky direction, so we wrap it.
_hl=$(printf '%s' "${BROWSER_HEADLESS:-true}" | tr '[:upper:]' '[:lower:]')
case "$_hl" in
  1 | true | yes) headless=1 ;;
  *) headless=0 ;;
esac

if [ "$headless" -eq 0 ]; then
  if ! command -v xvfb-run >/dev/null 2>&1; then
    echo "[entrypoint] headed mode needs xvfb-run, which is missing from this image" >&2
    exit 1
  fi
  echo "[entrypoint] headed mode enabled, starting under Xvfb (${XVFB_SCREEN:-1920x1080x24})"
  exec xvfb-run -a --server-args="-screen 0 ${XVFB_SCREEN:-1920x1080x24}" "$@"
fi

exec "$@"
