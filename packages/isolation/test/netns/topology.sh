#!/usr/bin/env bash
# Packet-level test of the inet sdrr rules, with no root on the real machine.
#
# Run as:  unshare -rn bash topology.sh <rules.nft|none> <probe.ts> <node>
#
# `unshare -rn` gives us a throwaway user + network namespace where we are
# root. That namespace plays the rack HOST (it routes, NATs and filters);
# four more namespaces hang off it with veth pairs:
#
#   J  job      10.213.0.2/24   on bridge sdrr0    (gw 10.213.0.1 = host)
#   M  mirrors  10.214.0.10 + 10.214.0.53 (DNS cache)  on bridge sdrr-svc
#   L  home LAN 192.168.77.20/24 via lan0 (host 192.168.77.1)
#   P  internet 203.0.113.20, 203.0.113.99 (the home's "public IP"),
#               9.9.9.9 and 8.8.8.8 (resolvers), via wan0 (host 203.0.113.1)
#
# With "none" no rules load: every probe should get through (the control,
# proving the path exists). With the rules file, the expected outcome of
# each probe is checked by the node test that runs this script. Prints one
# "<case> <result>" line per probe. Everything disappears when it exits.
set -euo pipefail
RULES="$1"; PROBE="$2"; NODE="$3"
PIDS=()
cleanup() { for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

# A new network namespace kept alive by a sleeping process; prints its pid.
mkns() {
  unshare -n sleep 120 >/dev/null 2>&1 &
  local pid=$!
  # Wait until the child is really in its own netns.
  for _ in $(seq 50); do
    [ "$(readlink /proc/$pid/ns/net 2>/dev/null)" != "$(readlink /proc/self/ns/net)" ] && break
    sleep 0.02
  done
  echo "$pid"
}
nsx() { local pid=$1; shift; nsenter -t "$pid" -n "$@"; }

ip link set lo up
sysctl -qw net.ipv4.ip_forward=1

J=$(mkns); PIDS+=("$J")
M=$(mkns); PIDS+=("$M")
L=$(mkns); PIDS+=("$L")
P=$(mkns); PIDS+=("$P")

# Bridges on the host, as the rack Docker Engine creates them.
for br in sdrr0:10.213.0.1/24 sdrr-svc:10.214.0.1/24; do
  ip link add "${br%%:*}" type bridge
  ip addr add "${br#*:}" dev "${br%%:*}"
  ip link set "${br%%:*}" up
done

# veth from the host into a namespace: plug(<pid> <host-end> <bridge|-> <ns addrs...>)
plug() {
  local pid=$1 hostend=$2 br=$3; shift 3
  ip link add "$hostend" type veth peer name eth0 netns "$pid"
  [ "$br" != "-" ] && ip link set "$hostend" master "$br"
  ip link set "$hostend" up
  nsx "$pid" ip link set lo up
  for a in "$@"; do nsx "$pid" ip addr add "$a" dev eth0; done
  nsx "$pid" ip link set eth0 up
}
plug "$J" vj sdrr0 10.213.0.2/24
nsx "$J" ip route add default via 10.213.0.1
plug "$M" vm sdrr-svc 10.214.0.10/24 10.214.0.53/24
nsx "$M" ip route add default via 10.214.0.1
plug "$L" lan0 - 192.168.77.20/24
ip addr add 192.168.77.1/24 dev lan0
nsx "$L" ip route add default via 192.168.77.1
plug "$P" wan0 - 203.0.113.20/24 203.0.113.99/24
ip addr add 203.0.113.1/24 dev wan0
nsx "$P" ip addr add 9.9.9.9/32 dev lo
nsx "$P" ip addr add 8.8.8.8/32 dev lo
nsx "$P" ip route add default via 203.0.113.1
ip route add default via 203.0.113.20   # the host's "internet"

if [ "$RULES" != none ]; then nft -f "$RULES"; fi

# Listeners (each answers with the address it saw the client as).
listen() { local pid=$1; shift; nsx "$pid" "$NODE" "$PROBE" listen "$@" >/dev/null 2>&1 & PIDS+=("$!"); }
listen "$L" 192.168.77.20:80
listen "$P" 203.0.113.20:80 203.0.113.20:443 203.0.113.99:80 9.9.9.9:53 9.9.9.9:443 8.8.8.8:53
listen "$M" 10.214.0.10:4873 10.214.0.10:22 10.214.0.53:53
listen "$J" 10.213.0.2:8000
"$NODE" "$PROBE" listen 0.0.0.0:2222 >/dev/null 2>&1 & PIDS+=("$!")   # a service on the host itself
sleep 1

probe() { local name=$1 pid=$2 ip=$3 port=$4; echo "$name $(nsx "$pid" "$NODE" "$PROBE" connect "$ip" "$port" 1500)"; }
probe job_to_lan            "$J" 192.168.77.20 80
probe job_to_internet       "$J" 203.0.113.20 80
probe job_to_home_public_ip "$J" 203.0.113.99 80
probe job_to_mirror_port    "$J" 10.214.0.10 4873
probe job_to_mirror_other   "$J" 10.214.0.10 22
probe job_to_dns_cache      "$J" 10.214.0.53 53
probe job_to_public_dns     "$J" 9.9.9.9 53
probe job_to_public_https   "$J" 9.9.9.9 443
probe job_to_host           "$J" 10.213.0.1 2222
probe job_to_host_lan_ip    "$J" 192.168.77.1 2222
probe lan_to_job            "$L" 10.213.0.2 8000
probe mirror_to_job         "$M" 10.213.0.2 8000
probe mirror_to_lan         "$M" 192.168.77.20 80
probe mirror_to_resolver    "$M" 9.9.9.9 53
probe mirror_to_other_dns   "$M" 8.8.8.8 53
probe mirror_to_internet    "$M" 203.0.113.20 443
probe mirror_to_host        "$M" 10.214.0.1 2222
probe lan_to_internet       "$L" 203.0.113.20 80     # the host must not route for anyone else (S5)
