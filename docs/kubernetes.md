# Kubernetes: clusters and workloads

Clusters reached over kubeconfig or through the k3s API, workload restarts and scaling, pod logs, clearing out failed pods and old ReplicaSets, and applying an image update to one workload.

[Back to the README](../README.md)

The sidebar puts **Overview** on its own at the top, then **Docker** (Hosts, Stacks, Containers, Networks, Ports), **Clusters** (Clusters, Workloads), **Monitor** (Alerts, Events, Audit) and **Operations** (Catalog, Notes, API & Help). When the sidebar is collapsed, hovering or focusing an icon shows its name and the group headings become dividers. Docker hosts live under Hosts and Kubernetes clusters under Clusters, even though both are added the same way.

Add a cluster in two ways, both from **Add host**:

- **Over SSH (primary):** add the k3s or Kubernetes node as a normal host. Container Manager finds `kubectl` itself, trying `kubectl`, `k3s kubectl` and their `sudo -n` variants in that order (k3s keeps its kubeconfig readable by root only, so the SSH user needs passwordless sudo or a readable kubeconfig). It then reads the cluster with `kubectl get --raw`. No kubeconfig is stored; the detected `kubectl` command and the polled snapshot (nodes, workloads, pods) are.
- **By kubeconfig (when there is no SSH):** choose *A Kubernetes cluster by kubeconfig*, then paste or upload a kubeconfig. It is stored encrypted and used to call the Kubernetes API directly over HTTPS. Certificates must be embedded (export with `kubectl config view --raw --minify --flatten`). Login plugins (EKS, GKE and similar) are not supported, use a service-account token or a client certificate.

What you get: the **Clusters** page lists every cluster at a glance (version, nodes, workloads, pods, CPU, memory) and opens a cluster's own page, and the **Workloads** page shows every cluster's namespaces as cards, like Stacks does for compose projects. Each card lists Deployments, StatefulSets and DaemonSets with ready counts and status, expands to the pods, and opens pod logs (last 100 to 2000 lines, per container). Filter by host, host tag, workload tag, namespace, or problems only. Workloads have a **Tags** button next to **Notes**; see [Tags](tags.md). A cluster's own page also shows its nodes.

- **Cluster-changing actions:** **Restart** (a rollout restart), **Scale** (Deployments and StatefulSets), **Delete pod**, and **Update** for a workload image (below: it restarts when the tag is re-pulled or pins the new digest in the pod template). Delete pod removes one pod so its Deployment, StatefulSet, DaemonSet or Job creates a fresh one, which starts with a restart count of 0, handy for clearing a pod's restart history. A pod with no controller is refused because nothing would recreate it. There is no general YAML editing and no deleting of workloads. If a workload is managed by KEDA or an autoscaler, it will override a manual scale.
- **Alerts** use the same incidents, mutes and Slack messages as Docker hosts, and can be switched off under Settings, Alert types, *Kubernetes workloads and nodes*:
  - a workload that is down or degraded (fewer ready replicas than wanted) for 3 minutes, so rolling updates do not page you;
  - a pod outside any workload (for example a Job) that is crash looping or cannot pull its image for 3 minutes;
  - a node that is not Ready, or reports memory, disk or PID pressure, for 3 minutes;
  - the cluster being unreachable (the same three failed polls rule as Docker hosts).
- Workloads scaled to 0 (for example by KEDA scale-to-zero) are treated as healthy and never alert. Completed Job pods are ignored.
- A kubeconfig role that only reads is enough for everything except Restart, Scale and Update (patch rights on the workload) and Delete pod (delete rights on pods).
- Clusters are polled every 30 seconds or the configured interval, whichever is longer. If the cluster runs metrics-server (k3s does by default), the Overview shows cluster CPU and memory use and the cluster page has the same history charts as Docker hosts. Per-pod usage is not collected yet.
- The Overview has a Kubernetes stat card (workloads healthy, scaled to 0, link to Workloads) and shows pod counts for each cluster.

## Cleaning up a cluster

The trash button on a cluster (Clusters page and the cluster page) opens **Clean up**, the same window as for Docker hosts, with groups for Kubernetes:

| Group | What it is | Frees disk | Pre-ticked |
|---|---|---|---|
| Untagged node images | Images on the node that no pod, workload, CronJob or container refers to | yes | yes |
| Unused node images | Tagged images nothing refers to | yes | no |
| Failed pods | Failed or evicted pods, and finished pods without an owner (pods of a Job go with the Job) | almost none | if older than 24 hours |
| Finished jobs | Complete or failed Jobs with no TTL and no owner | almost none | if older than 24 hours. Jobs created by a CronJob are listed unticked |
| Old ReplicaSets | Old Deployment revisions kept for rollback | almost none | never. The newest revision of a Deployment is never offered |

Works with any cluster for the object groups (they use the Kubernetes API, so the login needs permission to delete pods, jobs and ReplicaSets; a refusal is reported per item). **Node images need SSH access to a node with `crictl`**: k3s ships it, other distributions may not, and clusters connected by kubeconfig only never show the image groups (the window says why). Only the node you connect to is inspected.

Safety rules: an image counts as in use when any pod, Deployment, StatefulSet, DaemonSet, ReplicaSet, Job or CronJob refers to it, or any container on the node uses it, so the images of workloads scaled to zero (for example by KEDA) are never offered, and pinned images and the pause image are skipped. Nothing in `kube-system`, `kube-public` or `kube-node-lease` is touched, nor Jobs owned by something other than a CronJob. The server re-scans right before removing and deletes an object only if it still has the same identity (uid) the scan saw. PVCs, PVs, ConfigMaps and Secrets are never touched.

## Updating a Kubernetes workload

A workload whose images have a newer registry digest shows **Update** next to *Restart* on the Workloads page and on the cluster page. It runs as a background job with the same progress window as the Docker updates:

1. Reads the live pod template (`kubectl` or the API) and the registry answer already stored for its images.
2. Chooses how the new image actually lands:
   - **restart** when the tag is re-pulled anyway - the image has no digest and the pull policy is `Always` (the default for `:latest`). The pods are replaced by a `restartedAt` annotation, exactly like *Restart*.
   - **pin** otherwise, including a workload scaled to 0. A restart would keep the node's cached layers for that tag, so the new digest is written into the template as `repo:tag@sha256:…`. The tag stays readable, any pull policy works, and the reference still follows its tag for later checks.
3. Waits for the controller to finish (2 minutes for Deployments and DaemonSets, 7 for StatefulSets, which replace one pod at a time) and reports the rollout as it goes.
4. Re-polls the cluster and re-runs the image check, so the badge clears only when the node really serves the new digest. If it does not, the job says so instead of claiming success.

Nothing is rolled back automatically: the previous image stays in the workload's history (`kubectl rollout history` for a Deployment) and in the event log. A rollout that does not finish in time leaves the old pods serving and the job reports the timeout with the last ready count.

Related: [Image update checks](updates.md), [Image update checks for workloads](updates.md#the-registry-check).
