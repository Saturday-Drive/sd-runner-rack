# @sdrr/mirrors

The warm-start layers of docs/CACHING.md, as code the agent (M4) runs:

- **Image flavors** (`flavors.ts`): reads and validates `images/flavors.json`, the contract the agent follows when it starts a job container from a flavor (writable mounts, the config files it must write, labels).
- **Cache mirrors** (`catalog.ts`): npm (Verdaccio, on by default with its quota enforced by the agent's watchdog, `AGENT_ENFORCED_QUOTAS`; runs once its digest is pinned), PyPI (proxpi), the rack DNS cache (Unbound), apt (apt-cacher-ng, off: jobs have no root) and the GitHub cache mirror (off until its spike). `jobEnvOverrides()` sends jobs to the public upstream for any mirror that is off. Each has a pinned image, fixed upstreams (C3), a data volume and a quota.
- **Network plan** (`network.ts`): the sdrr-svc subnet and each mirror's fixed address and name.
- **Configs** (`configs.ts`): each mirror's generated config file.
- **Container args** (`container.ts`): the hardened `docker run` arguments (C7). Plain runc is refused.
- **Cache purge** (`purge.ts`): the plan behind `sdrr cache purge`.
- **GitHub cache mirror** (`cache-mirror.ts`): the layer-4 logic, flagged off. `cache-mirror-server.ts` is its process (config check, listen on its sdrr-svc address only, job-subnet clients only, upstream URL guard, streaming disk store), shipped in `images/mirrors/cache-mirror.Dockerfile`; its digest stays null until a person pins it.

Every rule here is tested in `test/`. Run: `npm test -w @sdrr/mirrors`.
