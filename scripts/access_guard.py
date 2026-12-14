#!/usr/bin/env python3
"""Guard for the hostnames that reach the www Worker.

    access_guard.py live    request each hostname with no credentials

benjaminchait.net is the only hostname meant to serve the site. The Worker's workers.dev URL and its
branch and commit preview URLs are behind a Cloudflare Access policy, so an unauthenticated request
must be sent to the Access login or refused. Access is configured in the Cloudflare dashboard and no
commit shows it changing, so this runs on a schedule. It only alerts (a red run); it never changes
anything. Standard library only.
"""
import http.client
import sys
import time
import urllib.parse

PUBLIC_HOST = "benjaminchait.net"
WORKERS_DEV = "benjaminchait.workers.dev"  # the account's workers.dev subdomain
ACCESS_LOGIN_SUFFIX = ".cloudflareaccess.com"

# Hostnames that must not serve the site to someone who isn't signed in:
#   the Worker's own workers.dev URL, and a preview-shaped URL (<alias>-www.<account>.workers.dev).
# The preview alias below doesn't exist, so it checks that the whole preview pattern is closed, not one
# real preview. A real branch preview isn't known here.
SIDE_DOORS = [
    f"www.{WORKERS_DEV}",
    f"guard-check-www.{WORKERS_DEV}",
]


def fetch(host, path="/"):
    """One GET with no credentials and no redirect following: (status, Location or None)."""
    conn = http.client.HTTPSConnection(host, timeout=15)
    try:
        conn.request("GET", path, headers={"User-Agent": "www-guard"})
        resp = conn.getresponse()
        resp.read()
        return resp.status, resp.getheader("Location")
    finally:
        conn.close()


def check_public(host, get=fetch):
    """The real site must stay open: Access covering the whole Worker would take it offline."""
    for path, expected in (("/", 200), ("/guard-check", 404)):
        status, _ = get(host, path)
        if status != expected:
            return f"{host}{path}: answered {status}, expected {expected}", None
    return None, f"{host}: public (200 on the home page, 404 on unknown paths)"


def check_side_door(host, get=fetch):
    """A side door is fine if it sends you to the Access login, refuses you, or isn't there at all."""
    try:
        status, location = get(host)
    except OSError:
        return None, f"{host}: unreachable (closed)"
    if status in (301, 302, 303, 307, 308):
        login = urllib.parse.urlparse(location or "").hostname or ""
        if login.endswith(ACCESS_LOGIN_SUFFIX):
            return None, f"{host}: {status} to the Access login"
        return f"{host}: redirected ({status}) to {location}, not to the Access login", None
    if status < 300:
        return f"{host}: answered {status} without a login (expected the Access login, a refusal, or nothing)", None
    if status >= 500:
        return f"{host}: answered {status}", None
    return None, f"{host}: {status}" + (" (Access refusal)" if status == 403 else " (closed)")


def with_retries(fn, *args, attempts=4, delay=8):
    """A transient network error shouldn't turn the run red, so retry before failing."""
    error = None
    for i in range(attempts):
        try:
            error, ok = fn(*args)
        except OSError as e:
            error, ok = f"network error: {e}", None
        if not error:
            return None, ok
        if i < attempts - 1:
            time.sleep(delay)
    return error, None


def live():
    problems = []
    checks = [(check_public, PUBLIC_HOST)] + [(check_side_door, host) for host in SIDE_DOORS]
    for fn, host in checks:
        error, ok = with_retries(fn, host)
        if error:
            problems.append(error)
            print(f"FAIL  {error}")
        else:
            print(f"ok    {ok}")
    if problems:
        sys.exit(1)
    print(f"ok    {len(checks)} hostname(s) behave as intended")


if __name__ == "__main__":
    if sys.argv[1:] == ["live"]:
        live()
    else:
        sys.exit(__doc__)
