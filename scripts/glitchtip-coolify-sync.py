#!/usr/bin/env python3
"""Assign real Coolify applications to GlitchTip projects automatically.

The service lists Coolify applications, skips documentation/marketing/demo
sites (Docusaurus, Storybook, static landing pages, demo-compose), ensures a
GlitchTip project exists for every remaining application, and injects the
project DSN and metadata into the Coolify application environment for both
production and preview deployments:

  GLITCHTIP_DSN          https://<public-key>@glitchtip.intern.olimo.me/<id>
  SENTRY_DSN             same DSN (compatibility alias for Sentry SDKs)
  GLITCHTIP_ENVIRONMENT  production / preview
  GLITCHTIP_PROJECT      GlitchTip project slug

Uses only the Python standard library. Required environment variables:
  COOLIFY_API_TOKEN          Coolify API token with read, write, delete
  GLITCHTIP_API_TOKEN        GlitchTip API token with org/team/project scopes
Optional:
  COOLIFY_API_URL            default http://127.0.0.1:8001/api/v1
  GLITCHTIP_API_URL          default https://glitchtip.intern.olimo.me
  GLITCHTIP_ORG_NAME         default Infrastructure
  GLITCHTIP_ORG_SLUG         default infrastructure
  GLITCHTIP_TEAM_SLUG        default default
  GLITCHTIP_SYNC_EXCLUDE     comma-separated app names/UUIDs to always skip
  GLITCHTIP_SYNC_INCLUDE     comma-separated app names/UUIDs to force include
  STATE_FILE                 default /var/lib/glitchtip-coolify-sync/state.json
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request

COOLIFY_API_URL = os.environ.get("COOLIFY_API_URL", "http://127.0.0.1:8001/api/v1").rstrip("/")
GLITCHTIP_API_URL = os.environ.get("GLITCHTIP_API_URL", "https://glitchtip.intern.olimo.me").rstrip("/")
COOLIFY_TOKEN = os.environ.get("COOLIFY_API_TOKEN", "").strip()
GLITCHTIP_TOKEN = os.environ.get("GLITCHTIP_API_TOKEN", "").strip()
GLITCHTIP_ORG_NAME = os.environ.get("GLITCHTIP_ORG_NAME", "Infrastructure").strip() or "Infrastructure"
GLITCHTIP_ORG_SLUG = os.environ.get("GLITCHTIP_ORG_SLUG", "infrastructure").strip() or "infrastructure"
GLITCHTIP_TEAM_SLUG = os.environ.get("GLITCHTIP_TEAM_SLUG", "default").strip() or "default"
STATE_FILE = pathlib.Path(
    os.environ.get("STATE_FILE", "/var/lib/glitchtip-coolify-sync/state.json")
)
EXCLUDE_NAMES = {
    item.strip().lower()
    for item in os.environ.get("GLITCHTIP_SYNC_EXCLUDE", "").split(",")
    if item.strip()
}
INCLUDE_NAMES = {
    item.strip().lower()
    for item in os.environ.get("GLITCHTIP_SYNC_INCLUDE", "").split(",")
    if item.strip()
}

DOC_NAME_MARKERS = (
    "docs",
    "documentation",
    "docusaurus",
    "storybook",
    "website",
    "landing",
    "marketing",
    "demo",
)
DOC_PATH_MARKERS = (
    "/website/",
    "/website",
    "docs-site",
    "apps/docs",
    "apps/site",
    ".storybook",
)
DOC_DESCRIPTION_MARKERS = (
    "documentation site",
    "docs site",
    "docs portal",
    "docusaurus",
    "storybook",
)

MANAGED_KEYS = (
    "GLITCHTIP_DSN",
    "SENTRY_DSN",
    "GLITCHTIP_ENVIRONMENT",
    "GLITCHTIP_PROJECT",
)


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def request_json(method: str, url: str, token: str, body=None, timeout: int = 30):
    data = json.dumps(body).encode() if body is not None else None
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "glitchtip-coolify-sync/1",
    }
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            if not raw:
                return response.status, {}
            try:
                return response.status, json.loads(raw)
            except json.JSONDecodeError:
                return response.status, raw.decode(errors="replace")
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode(errors="replace")
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            payload = raw[:500]
        return exc.code, payload


def coolify(method: str, path: str, body=None):
    code, payload = request_json(method, f"{COOLIFY_API_URL}{path}", COOLIFY_TOKEN, body)
    if code not in (200, 201, 204):
        raise RuntimeError(f"Coolify {method} {path} failed ({code}): {str(payload)[:400]}")
    return payload


def glitchtip(method: str, path: str, body=None):
    code, payload = request_json(method, f"{GLITCHTIP_API_URL}{path}", GLITCHTIP_TOKEN, body)
    if code not in (200, 201, 204):
        raise RuntimeError(f"GlitchTip {method} {path} failed ({code}): {str(payload)[:400]}")
    return payload


def as_list(payload):
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in ("data", "results", "items"):
            value = payload.get(key)
            if isinstance(value, list):
                return value
    return []


def quote(value: str) -> str:
    return urllib.parse.quote(value, safe="")


def app_labels(app: dict) -> set[str]:
    labels = set()
    for key in ("name", "uuid"):
        value = app.get(key)
        if isinstance(value, str) and value.strip():
            labels.add(value.strip().lower())
    return labels


def is_real_app(app: dict) -> bool:
    """Return True for runnable applications, False for docs/demo/static sites."""
    labels = app_labels(app)
    if labels & INCLUDE_NAMES:
        return True
    if labels & EXCLUDE_NAMES:
        return False

    name = str(app.get("name") or "").strip().lower()
    if not name:
        return False
    if any(marker in name for marker in DOC_NAME_MARKERS):
        return False
    if name.startswith("demo"):
        return False

    build_pack = str(app.get("build_pack") or "").strip().lower()
    # Static Coolify apps are landing/documentation sites in this fleet.
    if build_pack == "static":
        return False

    dockerfile = str(app.get("dockerfile_location") or "").lower()
    base_dir = str(app.get("base_directory") or "").lower()
    for marker in DOC_PATH_MARKERS:
        if marker in dockerfile or marker in base_dir:
            return False

    description = str(app.get("description") or "").lower()
    if any(marker in description for marker in DOC_DESCRIPTION_MARKERS):
        return False

    repo_path = urllib.parse.urlparse(str(app.get("git_repository") or "")).path.lower()
    if any(marker.strip("/") in repo_path for marker in DOC_PATH_MARKERS if marker.strip("/")):
        return False

    return True


def ensure_organization() -> dict:
    organizations = as_list(glitchtip("GET", "/api/0/organizations/"))
    for org in organizations:
        if org.get("slug") == GLITCHTIP_ORG_SLUG:
            return org
    org = glitchtip("POST", "/api/0/organizations/", {"name": GLITCHTIP_ORG_NAME})
    slug = org.get("slug") or GLITCHTIP_ORG_SLUG
    if slug != GLITCHTIP_ORG_SLUG:
        log(f"created GlitchTip organization {org.get('name')!r} with slug {slug!r}")
    return org


def ensure_team(org_slug: str) -> dict:
    teams = as_list(glitchtip("GET", f"/api/0/organizations/{quote(org_slug)}/teams/"))
    for team in teams:
        if team.get("slug") == GLITCHTIP_TEAM_SLUG:
            return team
    return glitchtip(
        "POST",
        f"/api/0/organizations/{quote(org_slug)}/teams/",
        {"slug": GLITCHTIP_TEAM_SLUG},
    )


def project_slug_for(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return (slug or "project")[:50]


def ensure_project(org_slug: str, team_slug: str, app_name: str) -> dict:
    projects = as_list(
        glitchtip("GET", f"/api/0/organizations/{quote(org_slug)}/projects/")
    )
    wanted_slug = project_slug_for(app_name)
    project = next(
        (
            item
            for item in projects
            if str(item.get("name", "")).lower() == app_name.lower()
            or item.get("slug") == wanted_slug
        ),
        None,
    )
    if project is None:
        project = glitchtip(
            "POST",
            f"/api/0/teams/{quote(org_slug)}/{quote(team_slug)}/projects/",
            {"name": app_name},
        )
        log(f"created GlitchTip project {project.get('slug')} for {app_name}")
    return project


def ensure_dsn(org_slug: str, project_slug: str) -> str:
    keys = as_list(
        glitchtip(
            "GET",
            f"/api/0/projects/{quote(org_slug)}/{quote(project_slug)}/keys/",
        )
    )
    for key in keys:
        if not key.get("is_active", True):
            continue
        dsn = key.get("dsn")
        if isinstance(dsn, dict):
            dsn = dsn.get("public") or dsn.get("secret")
        if isinstance(dsn, str) and dsn:
            return dsn
    created = glitchtip(
        "POST",
        f"/api/0/projects/{quote(org_slug)}/{quote(project_slug)}/keys/",
        {"name": "default"},
    )
    dsn = created.get("dsn")
    if isinstance(dsn, dict):
        dsn = dsn.get("public") or dsn.get("secret")
    if not isinstance(dsn, str) or not dsn:
        raise RuntimeError(f"GlitchTip did not return a DSN for {org_slug}/{project_slug}")
    log(f"created GlitchTip key for {org_slug}/{project_slug}")
    return dsn


def sync_application_envs(app_uuid: str, project: dict, dsn: str, force: bool = False) -> None:
    project_slug = str(project.get("slug") or "")
    envs = as_list(coolify("GET", f"/applications/{quote(app_uuid)}/envs"))
    by_key = {
        (str(env.get("key")), bool(env.get("is_preview"))): env
        for env in envs
    }
    desired_common = {
        "GLITCHTIP_DSN": dsn,
        "SENTRY_DSN": dsn,
        "GLITCHTIP_PROJECT": project_slug,
    }
    for is_preview in (False, True):
        desired = dict(desired_common)
        desired["GLITCHTIP_ENVIRONMENT"] = "preview" if is_preview else "production"
        for key, value in desired.items():
            existing = by_key.get((key, is_preview))
            body = {
                "key": key,
                "value": value,
                "is_preview": is_preview,
                "is_runtime": True,
                "is_buildtime": True,
                "is_literal": False,
                "comment": "Managed by glitchtip-coolify-sync",
            }
            if existing is None:
                code, payload = request_json(
                    "POST", f"{COOLIFY_API_URL}/applications/{quote(app_uuid)}/envs", COOLIFY_TOKEN, body
                )
                if code in (200, 201):
                    log(f"set {key} ({'preview' if is_preview else 'production'}) on {app_uuid}")
                elif code == 409:
                    # Coolify may create the preview counterpart automatically
                    # or a concurrent run added it; update it instead.
                    code, payload = request_json(
                        "PATCH", f"{COOLIFY_API_URL}/applications/{quote(app_uuid)}/envs", COOLIFY_TOKEN, body
                    )
                    if code not in (200, 201):
                        raise RuntimeError(
                            f"Coolify PATCH env {key} on {app_uuid} failed ({code}): {str(payload)[:400]}"
                        )
                    log(f"updated {key} ({'preview' if is_preview else 'production'}) on {app_uuid}")
                else:
                    raise RuntimeError(
                        f"Coolify POST env {key} on {app_uuid} failed ({code}): {str(payload)[:400]}"
                    )
            elif force:
                # GET /envs intentionally hides values; only touch existing
                # variables when the app/project mapping is new or changed.
                code, payload = request_json(
                    "PATCH", f"{COOLIFY_API_URL}/applications/{quote(app_uuid)}/envs", COOLIFY_TOKEN, body
                )
                if code not in (200, 201):
                    raise RuntimeError(
                        f"Coolify PATCH env {key} on {app_uuid} failed ({code}): {str(payload)[:400]}"
                    )
                log(f"updated {key} ({'preview' if is_preview else 'production'}) on {app_uuid}")


def remove_managed_envs(app_uuid: str) -> None:
    envs = as_list(coolify("GET", f"/applications/{quote(app_uuid)}/envs"))
    for env in envs:
        key = str(env.get("key") or "")
        if key not in MANAGED_KEYS:
            continue
        uuid = env.get("uuid")
        if not uuid:
            continue
        code, _ = request_json(
            "DELETE",
            f"{COOLIFY_API_URL}/applications/{quote(app_uuid)}/envs/{quote(str(uuid))}",
            COOLIFY_TOKEN,
        )
        if code in (200, 204):
            log(f"removed managed env {key} from {app_uuid}")


def load_state() -> dict:
    try:
        data = json.loads(STATE_FILE.read_text())
    except FileNotFoundError:
        return {"apps": {}}
    if not isinstance(data, dict):
        return {"apps": {}}
    data.setdefault("apps", {})
    return data


def save_state(state: dict) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    handle, tmp_name = tempfile.mkstemp(prefix=".state-", dir=str(STATE_FILE.parent))
    try:
        with os.fdopen(handle, "w") as tmp:
            json.dump(state, tmp, indent=2, sort_keys=True)
            tmp.write("\n")
        os.replace(tmp_name, STATE_FILE)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)


def main() -> int:
    if not COOLIFY_TOKEN:
        log("COOLIFY_API_TOKEN is missing")
        return 2
    if not GLITCHTIP_TOKEN:
        log("GLITCHTIP_API_TOKEN is missing")
        return 2

    apps = as_list(coolify("GET", "/applications?per_page=100"))
    real_apps = [app for app in apps if is_real_app(app)]
    skipped = [app.get("name") for app in apps if not is_real_app(app)]
    log(f"Coolify applications: {len(apps)} total, {len(real_apps)} real, skipped={skipped}")

    org = ensure_organization()
    org_slug = str(org.get("slug") or GLITCHTIP_ORG_SLUG)
    ensure_team(org_slug)

    previous_state = load_state()
    state = {"org_slug": org_slug, "team_slug": GLITCHTIP_TEAM_SLUG, "apps": {}}
    active_uuids = set()

    for app in real_apps:
        uuid = str(app.get("uuid") or "")
        name = str(app.get("name") or "").strip()
        if not uuid or not name:
            continue
        active_uuids.add(uuid)
        project = ensure_project(org_slug, GLITCHTIP_TEAM_SLUG, name)
        project_slug = str(project.get("slug") or "")
        dsn = ensure_dsn(org_slug, project_slug)
        old = previous_state.get("apps", {}).get(uuid) or {}
        force = (
            old.get("project_slug") != project_slug
            or old.get("dsn") != dsn
            or old.get("name") != name
        )
        sync_application_envs(uuid, project, dsn, force=force)
        state["apps"][uuid] = {
            "name": name,
            "project_id": project.get("id"),
            "project_slug": project_slug,
            "dsn": dsn,
        }
        log(f"assigned {name} ({uuid}) -> GlitchTip project {project_slug}")

    # Remove managed env vars from apps that were previously assigned but are
    # now skipped (e.g. reclassified as documentation) or no longer present.
    for old_uuid in previous_state.get("apps", {}):
        if old_uuid in active_uuids:
            continue
        if any(str(a.get("uuid") or "") == old_uuid for a in apps):
            try:
                remove_managed_envs(old_uuid)
            except Exception as exc:  # keep syncing other apps
                log(f"WARN cleanup failed for {old_uuid}: {exc}")

    save_state(state)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        log(f"ERROR: {exc}")
        sys.exit(1)
