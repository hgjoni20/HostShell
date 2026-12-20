# Deploying Static & Dynamic Services

HostShell deploys services directly from public HTTPS Git repositories by branch, automatically routing traffic through Caddy and cleaning up all associated resources on deletion.

## Static Sites vs. Dynamic Services

| Aspect | Static Service (`type: static`) | Dynamic Web Service (`type: web`) |
| :--- | :--- | :--- |
| **Build Process** | Cloned to `/var/lib/hostshell/builds`; frameworks (Vite, React, etc.) are compiled inside an ephemeral build container that exits after build. | Cloned to `/var/lib/hostshell/builds` and built into a Docker image (`<imagePrefix>/<service>:latest`). |
| **Runtime Footprint** | **Zero runtime container** — built files are written to `/var/lib/hostshell/static/<service>` and served directly by Caddy. | Runs as an isolated Docker container with `--cap-drop=ALL`, attached to `hostshell-net` and a per-service network (`hs-s-<service>`). |
| **Port Allocation** | None required (served directly by Caddy). | Maps the container's configured `internalPort` (e.g., `3000`) to an allocated `host_port` on the host. |
| **Compute Plans** | Static hosting plan (minimal overhead). | Tiered compute plans (`micro`, `standard`, etc.) controlling container resource boundaries. |
| **Readiness Verification** | Verified via Caddy file routing (`HTTP 200`). | Startup HTTP health probe checks container readiness before switching Caddy traffic. |

## Deployment Pipeline

1. **Repository Clone & Validation:** HostShell validates the HTTPS URL, resolves DNS while blocking private/local/CGNAT/metadata IP ranges, pins the resolved IP to prevent DNS rebinding, and clones the requested branch with `--depth 1`.
2. **Build & Storage Wiring:**
   - **Static:** Copies static output (or builds via ephemeral container) into `/var/lib/hostshell/static/<service>`.
   - **Dynamic:** Builds the Docker image, attaches any persistent SQLite `/data` volume (auto-symlinking hardcoded `.db`/`.sqlite` paths if detected), and starts the container on `hostshell-net`.
3. **Health Check & Routing:** Once healthy, HostShell writes `/etc/caddy/conf.d/<service>.conf` and reloads Caddy.

## Environment Variables & Secret Masking

- **Per-Service Variables:** Dynamic services accept key-value environment variables during creation or via service settings. Changes take effect on container restart or redeploy.
- **Secret Masking:** Sensitive environment variable values are masked in the dashboard UI so credentials are not exposed on screen during routine inspection.
- **Explicit Database URLs:** HostShell never mutates a service's environment variables automatically when provisioning a database. Copy the generated `DATABASE_URL` into the service's environment configuration explicitly.

## Custom Domains & Automatic HTTPS

Every service automatically receives a default subdomain under `BASE_DOMAIN`:

```text
<service-name>.<BASE_DOMAIN>
```

To bind a custom domain:
1. Create an `A` (or `CNAME`) DNS record pointing your custom domain to `SERVER_IP`.
2. Assign the custom domain in the service's networking settings.
3. HostShell updates `/etc/caddy/conf.d/<service>.conf` and reloads Caddy, which automatically provisions and renews TLS certificates over ports `80`/`443`.

## Day-2 Service Controls

- **Redeploy:** Pulls the latest commit from the configured Git branch, rebuilds the static bundle or Docker image, verifies health, and replaces the running container.
- **Restart:** Restarts the running container without rebuilding the image.
- **Rename:** Updates the service name while preserving persistent volumes and regenerating the Caddy route.
- **503 Maintenance Mode:** Temporarily switches the service's Caddy route to return `HTTP 503 Service Unavailable` without deleting the container, volumes, or environment variables—useful during manual database migrations or incident response.
- **Live Logs:** Streams real-time build pipeline output and container `stdout`/`stderr` directly to the dashboard.
- **Clean Deletion:** Removing a service deletes its Docker container, image, isolated network (`hs-s-<service>`), Caddy config file, and static site directory.