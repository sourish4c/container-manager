# Hosts: adding a machine, editing it, cleaning it up

How Container Manager gets onto a machine that has no Docker yet, and how to take the junk off one again.

[Back to the README](../README.md)

## Adding a host that has no Docker

When **Test connection** shows that Docker is missing (or the SSH user cannot use it, or Compose is missing), the Add host dialog offers a fix. Container Manager checks the host first (OS, architecture, and whether it has root or passwordless sudo):

- **Root or passwordless sudo available:** **Install Docker and Compose and add host** shows you exactly what will run (with the full script) and asks to confirm. It then installs Docker Engine, the Compose plugin and containerd from Docker's official apt repository, enables the service, adds the SSH user to the `docker` group, verifies Docker works over a fresh SSH session, and adds the host. Progress streams live in the dialog.
- **No root or sudo:** **Prepare add-host.sh and add host** writes `add-host.sh` into the SSH user's home folder and adds the host straight away. Log in to the host and run `sudo ~/add-host.sh` once. It installs what is missing, starts Docker, and tells Container Manager when it is done, so the host turns online by itself (usually within a minute; otherwise the next poll finds it). The host shows "waiting for setup" until then. The script is safe to run more than once, and `CM_DRY_RUN=1 sudo -E ./add-host.sh` prints the commands without running anything.

Limits and safety:

- Debian and Ubuntu (apt) on amd64, arm64 and armhf only. Other systems are refused with an explanation, install Docker by hand there.
- Installing Docker on a **Proxmox hypervisor** is refused. Use a VM or LXC container.
- Sudo must be passwordless (`sudo -n`). Checking for it can leave a "not in sudoers" line in the host's auth log if the user has no sudo rights.
- Members of the `docker` group are effectively root on that host.
- The add-host callback uses a one-time token embedded in the script and the app URL as the browser saw it (set `CM_PUBLIC_URL` if you reach the app through a proxy or another name). If the callback cannot reach the app, nothing breaks, the next poll finds the host.

## Cleaning up Docker hosts

The trash button on a Docker host (in the Hosts table and on the host page, with a size badge when Docker reports more than 100 MB reclaimable) opens **Clean up**. It scans the host read-only and lists what nothing uses, in groups:

| Group | What it is | Pre-ticked |
|---|---|---|
| Dangling images | Untagged images no container uses | yes |
| Build cache | Layers cached by `docker build` | yes |
| Stopped containers | Exited, created or dead | only if stopped for 7+ days, outside a compose stack, and without a restart policy |
| Unused images | Tagged images no container uses (they must be pulled again if needed) | no |
| Unused volumes | Volumes no container, running or stopped, refers to. This is data | never. A typed `delete` is required to remove any |

You tick what you want, review a summary and confirm. The removal runs as a background job with the progress window and ends with the real change in disk use.

Safety rules: an image or volume used by any container, even a stopped one, is never offered, so a stopped stack is untouched. The server re-scans right before removing and only removes items that are still junk, whatever the browser sent. Nothing is forced (`docker rm`, `rmi` and `volume rm` without `-f`), so Docker itself refuses anything that became busy. Containers are removed without `-v`, so their anonymous volumes appear as volumes on the next scan instead of vanishing. Kubernetes nodes are not included. Image sizes are what Docker reports; images share layers, so the space actually freed can be lower. In a real run on a homelab host the window showed up to 15.4 GB for the pre-ticked items and the host's disk use dropped by 6.4 GB (59% to 46%): the result always reports the measured change, not the estimate.

Related: [Tags](tags.md), [Requirements](../README.md#requirements), [Adding your first host](../README.md#add-your-first-host).

The host page also breaks down what Docker itself uses - images, containers, volumes and build cache - and
what of that is reclaimable, read from `docker system df` every 10 minutes. Nothing is removed automatically:
the clean-up below is the only thing that deletes anything.
