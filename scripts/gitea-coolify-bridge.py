#!/usr/bin/env python3
"""Mirror Coolify deployments into Gitea commit statuses and PR comments.

For every Coolify application this polls the Coolify API and posts two commit
statuses per deployment to the application's Gitea repository:

  coolify/pipeline/<app>  -> the Coolify deployment/log page (pending/success/failure)
  coolify/deployed/<app>  -> the deployed URL (production or PR preview)

For pull request deployments it also maintains one Markdown comment on the PR
with the preview URL and the Coolify pipeline link. Preview URLs follow
{pr}.{project}.preview.olimo.me, where {project} is the subdomain part of the
production URL (for example managr.olimo.me -> 42.managr.preview.olimo.me).

Uses only the Python standard library. Required environment variables:
  COOLIFY_API_TOKEN, GITEA_API_TOKEN
Optional environment variables:
  COOLIFY_API_URL, GITEA_API_URL, COOLIFY_PUBLIC_URL, STATE_FILE,
  PREVIEW_BASE_DOMAIN (default olimo.me)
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
GITEA_API_URL = os.environ.get("GITEA_API_URL", "http://127.0.0.1:3002/api/v1").rstrip("/")
COOLIFY_PUBLIC_URL = os.environ.get("COOLIFY_PUBLIC_URL", "https://coolify.olimo.me").rstrip("/")
PREVIEW_BASE_DOMAIN = os.environ.get("PREVIEW_BASE_DOMAIN", "olimo.me").strip(".")
STATE_FILE = pathlib.Path(
    os.environ.get("STATE_FILE", "/var/lib/gitea-coolify-bridge/state.json")
)
COOLIFY_TOKEN = os.environ.get("COOLIFY_API_TOKEN", "")
GITEA_TOKEN = os.environ.get("GITEA_API_TOKEN", "")
COMMIT_RE = re.compile(r"^[0-9a-fA-F]{7,40}$")


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def http_json(method: str, url: str, token: str, scheme: str, body=None, timeout: int = 25):
    data = json.dumps(body).encode() if body is not None else None
    headers = {
        "Authorization": f"{scheme} {token}",
        "Content-Type": "application/json",
        "Accept": "application/json",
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
        return exc.code, raw


def coolify_get(path: str):
    code, payload = http_json("GET", f"{COOLIFY_API_URL}{path}", COOLIFY_TOKEN, "Bearer")
    if code != 200:
        raise RuntimeError(f"Coolify GET {path} failed ({code}): {str(payload)[:300]}")
    return payload


def gitea_request(method: str, path: str, body=None):
    return http_json(method, f"{GITEA_API_URL}{path}", GITEA_TOKEN, "token", body=body)


def load_state():
    try:
        data = json.loads(STATE_FILE.read_text())
    except FileNotFoundError:
        return {"deployments": {}, "pr_comments": {}}
    if not isinstance(data, dict):
        return {"deployments": {}, "pr_comments": {}}
    data.setdefault("deployments", {})
    data.setdefault("pr_comments", {})
    return data


def save_state(state) -> None:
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


def parse_repo(git_repository: str):
    parsed = urllib.parse.urlparse(git_repository)
    path = parsed.path.strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    parts = [part for part in path.split("/") if part]
    if len(parts) < 2:
        return None
    return parts[0], "/".join(parts[1:])


def first_application_domain(app):
    fqdn = (app.get("fqdn") or "").strip()
    if fqdn:
        return fqdn.split(",")[0].strip()
    raw = app.get("docker_compose_domains")
    if not raw:
        return None
    try:
        domains = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, json.JSONDecodeError):
        return None
    if not isinstance(domains, dict):
        return None
    for entry in domains.values():
        if isinstance(entry, dict):
            value = (entry.get("domain") or "").strip()
        else:
            value = str(entry or "").strip()
        if value:
            return value.split(",")[0].strip()
    return None


def app_context(app):
    repo = parse_repo(app.get("git_repository") or "")
    domain = first_application_domain(app)
    if not repo or not domain:
        return None
    if "://" not in domain:
        domain = "http://" + domain
    parsed = urllib.parse.urlparse(domain)
    host = (parsed.hostname or "").lower()
    if not host or "." not in host:
        return None
    project = host.split(".", 1)[0]
    root_domain = host.split(".", 1)[1]
    path = parsed.path if parsed.path and parsed.path != "/" else ""
    production_url = f"https://{host}{path}"
    return {
        "owner": repo[0],
        "repo": repo[1],
        "host": host,
        "project": project,
        "root_domain": root_domain,
        "path": path,
        "production_url": production_url,
    }


def preview_url(ctx, pr_id: int) -> str:
    return f"https://{pr_id}.{ctx['project']}.preview.{ctx['root_domain'] or PREVIEW_BASE_DOMAIN}{ctx['path']}"


def gitea_state(status: str) -> str:
    value = (status or "").lower()
    if value in {"queued", "in_progress"}:
        return "pending"
    if value == "finished":
        return "success"
    if value.startswith("failed"):
        return "failure"
    if value.startswith("cancelled"):
        return "error"
    return "pending"


def describe_pipeline(app_name: str, deployment: dict, state: str) -> str:
    identifier = deployment.get("id", "?")
    return f"Coolify #{identifier} {app_name}: {deployment.get('status') or state}"


def report_deployment(app: dict, ctx: dict, deployment: dict, state: dict, latest_pr_key: str | None):
    deployment_uuid = deployment.get("deployment_uuid") or ""
    commit = (deployment.get("commit") or "").strip()
    if not deployment_uuid or not COMMIT_RE.match(commit):
        return False
    status = deployment.get("status") or ""
    state_value = gitea_state(status)
    pr_id = int(deployment.get("pull_request_id") or 0)
    is_preview = pr_id > 0
    deployed_url = preview_url(ctx, pr_id) if is_preview else ctx["production_url"]
    deployment_path = deployment.get("deployment_url") or ""
    pipeline_url = f"{COOLIFY_PUBLIC_URL}{deployment_path}" if deployment_path.startswith("/") else COOLIFY_PUBLIC_URL
    app_name = app.get("name") or app.get("uuid") or "app"
    owner, repo = ctx["owner"], ctx["repo"]
    changed = False

    existing = state["deployments"].get(deployment_uuid, {})
    pipeline_context = f"coolify/pipeline/{app_name}"
    deploy_context = f"coolify/deployed/{app_name}"

    def post_status(context: str, key: str, target_url: str, description: str):
        nonlocal changed
        if existing.get(key) == state_value and existing.get(f"{key}_target") == target_url:
            return
        code, payload = gitea_request(
            "POST",
            f"/repos/{owner}/{repo}/statuses/{commit}",
            {
                "state": state_value,
                "target_url": target_url,
                "description": description[:255],
                "context": context,
            },
        )
        if code in (200, 201):
            existing[key] = state_value
            existing[f"{key}_target"] = target_url
            existing[f"{key}_context"] = context
            changed = True
            log(f"status {context} {state_value} {owner}/{repo}@{commit[:7]}")
        else:
            log(f"WARN status {context} failed ({code}): {str(payload)[:200]}")
            # Remember a permanent rejection so a bad commit does not retry forever.
            if code in (404, 422):
                existing[key] = state_value
                existing[f"{key}_target"] = target_url
                changed = True

    post_status(
        pipeline_context,
        "pipeline_state",
        pipeline_url,
        describe_pipeline(app_name, deployment, state_value),
    )
    if state_value == "success":
        deploy_description = (
            f"Preview ready: {deployed_url}" if is_preview else f"Deployed: {deployed_url}"
        )
    elif state_value == "pending":
        deploy_description = (
            f"Preview deploying: {deployed_url}" if is_preview else f"Deploying: {deployed_url}"
        )
    elif state_value == "failure":
        deploy_description = f"Coolify deployment #{deployment.get('id', '?')} failed"
    else:
        deploy_description = f"Coolify deployment #{deployment.get('id', '?')} cancelled"
    post_status(deploy_context, "deploy_state", deployed_url, deploy_description)

    if is_preview and latest_pr_key == deployment_uuid:
        comment_key = f"{app.get('uuid')}:{pr_id}"
        marker = f"<!-- coolify-preview:{comment_key} -->"
        pipeline_markdown = (
            f"[Coolify deployment #{deployment.get('id', '?')}]({pipeline_url})"
            f" — `{state_value}`"
        )
        if state_value == "success":
            preview_line = f"[{deployed_url}]({deployed_url})"
        else:
            preview_line = f"`{deployed_url}` ({state_value})"
        body = "\n".join(
            [
                marker,
                f"### Coolify preview — `{app_name}`",
                "",
                f"- **Preview URL:** {preview_line}",
                f"- **Pipeline:** {pipeline_markdown}",
                f"- **Commit:** `{commit[:7]}`",
                f"- **Status:** `{status or state_value}`",
            ]
        )
        comment_state = state["pr_comments"].get(comment_key, {})
        if comment_state.get("deployment_uuid") != deployment_uuid or comment_state.get("state") != state_value:
            comment_id = comment_state.get("id")
            code = 0
            payload = ""
            if comment_id:
                code, payload = gitea_request(
                    "PATCH",
                    f"/repos/{owner}/{repo}/issues/comments/{comment_id}",
                    {"body": body},
                )
                if code == 404:
                    comment_id = None
            if not comment_id:
                code, payload = gitea_request(
                    "POST",
                    f"/repos/{owner}/{repo}/issues/{pr_id}/comments",
                    {"body": body},
                )
            if code in (200, 201):
                new_id = payload.get("id") if isinstance(payload, dict) else comment_id
                state["pr_comments"][comment_key] = {
                    "id": new_id,
                    "deployment_uuid": deployment_uuid,
                    "state": state_value,
                }
                changed = True
                log(f"comment {owner}/{repo}#{pr_id} {app_name} {state_value}")
            else:
                log(f"WARN comment {owner}/{repo}#{pr_id} failed ({code}): {str(payload)[:200]}")

    state["deployments"][deployment_uuid] = existing
    return changed


def fetch_deployments(app_uuid: str):
    result = []
    skip = 0
    take = 100
    total = None
    while True:
        payload = coolify_get(f"/deployments/applications/{app_uuid}?skip={skip}&take={take}")
        if total is None:
            total = int(payload.get("count") or 0)
        batch = payload.get("deployments") or []
        if not batch:
            break
        result.extend(batch)
        skip += len(batch)
        if total is not None and skip >= total:
            break
        if len(batch) < take:
            break
    return sorted(result, key=lambda d: int(d.get("id") or 0))


def main() -> int:
    if not COOLIFY_TOKEN or not GITEA_TOKEN:
        log("COOLIFY_API_TOKEN and GITEA_API_TOKEN must be set")
        return 1
    state = load_state()
    changed = False
    apps = coolify_get("/applications")
    if not isinstance(apps, list):
        apps = apps.get("applications", []) if isinstance(apps, dict) else []
    for app in apps:
        ctx = app_context(app)
        if not ctx:
            log(f"skip app without Gitea repo/domain: {app.get('name')}")
            continue
        deployments = fetch_deployments(app["uuid"])
        latest_by_pr = {}
        for deployment in deployments:
            pr_id = int(deployment.get("pull_request_id") or 0)
            if pr_id:
                latest_by_pr[pr_id] = deployment.get("deployment_uuid")
        for deployment in deployments:
            pr_id = int(deployment.get("pull_request_id") or 0)
            latest_uuid = latest_by_pr.get(pr_id) if pr_id else None
            try:
                changed = report_deployment(app, ctx, deployment, state, latest_uuid) or changed
            except Exception as exc:  # noqa: BLE001
                log(f"WARN {app.get('name')} {deployment.get('deployment_uuid')}: {exc}")
        # Flush after each app so progress survives failures in later apps.
        if changed:
            save_state(state)
            changed = False
    if changed:
        save_state(state)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001
        log(f"ERROR {exc}")
        raise SystemExit(1)
