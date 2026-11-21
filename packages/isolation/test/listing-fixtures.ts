// A real `nft list` of generateRuleset(spec()), captured from a throwaway
// netns (inet: re-captured 2026-11-21 for the S4 address-only drops, kernel
// 6.18; bridge: WSL2 has no bridge family, so its marker line was updated by
// hand to "sdrr v2"), so the parser tests also run where namespaces aren't
// available (CI).
export const FIXTURE_INET = `table inet sdrr {
	comment "sdrr v2"
	set blocked4 {
		type ipv4_addr
		flags interval
		elements = { 0.0.0.0/8, 10.0.0.0/8,
			     100.64.0.0/10, 127.0.0.0/8,
			     169.254.0.0/16, 172.16.0.0/12,
			     192.0.0.0/24, 192.168.0.0/16,
			     198.18.0.0/15, 224.0.0.0/4,
			     240.0.0.0/4 }
	}

	set resolvers4 {
		type ipv4_addr
		elements = { 1.1.1.2, 9.9.9.9 }
	}

	set svc_allow {
		type ipv4_addr . inet_proto . inet_service
		elements = { 10.214.0.10 . tcp . 4873,
			     10.214.0.53 . tcp . 53,
			     10.214.0.53 . udp . 53,
			     10.214.0.11 . tcp . 3142,
			     10.214.0.12 . tcp . 5000 }
	}

	set svc_dns {
		type ipv4_addr . inet_proto . inet_service
		elements = { 10.214.0.53 . tcp . 53,
			     10.214.0.53 . udp . 53 }
	}

	set svc_ips {
		type ipv4_addr
		elements = { 10.214.0.10, 10.214.0.11,
			     10.214.0.12, 10.214.0.53 }
	}

	set wan4 {
		type ipv4_addr
		flags interval
		elements = { 203.0.113.99 }
	}

	chain forward {
		type filter hook forward priority filter - 10; policy accept;
		iifname != { "sdrr0", "sdrr-svc" } oifname != { "sdrr0", "sdrr-svc" } counter packets 0 bytes 0 drop
		iifname "sdrr0" oifname "sdrr0" counter packets 0 bytes 0 drop
		iifname "sdrr0" meta nfproto ipv6 counter packets 0 bytes 0 drop
		oifname "sdrr0" meta nfproto ipv6 counter packets 0 bytes 0 drop
		iifname "sdrr0" ip daddr @blocked4 ip daddr != @svc_ips counter packets 0 bytes 0 drop
		iifname "sdrr0" ip daddr @svc_ips meta l4proto != { tcp, udp } counter packets 0 bytes 0 drop
		iifname "sdrr0" ip daddr @blocked4 ip daddr . meta l4proto . th dport != @svc_allow counter packets 0 bytes 0 drop
		iifname "sdrr0" meta l4proto { tcp, udp } th dport { 53, 853 } ip daddr . meta l4proto . th dport != @svc_dns counter packets 0 bytes 0 drop
		iifname "sdrr0" ip daddr @wan4 counter packets 0 bytes 0 drop
		oifname "sdrr0" ip saddr @blocked4 ip saddr != @svc_ips counter packets 0 bytes 0 drop
		oifname "sdrr0" ip saddr @svc_ips meta l4proto != { tcp, udp } counter packets 0 bytes 0 drop
		oifname "sdrr0" ip saddr @blocked4 ip saddr . meta l4proto . th sport != @svc_allow counter packets 0 bytes 0 drop
		iifname "sdrr-svc" oifname "sdrr0" ct state != { established, related } counter packets 0 bytes 0 drop
		iifname "sdrr-svc" meta nfproto ipv6 counter packets 0 bytes 0 drop
		oifname "sdrr-svc" meta nfproto ipv6 counter packets 0 bytes 0 drop
		iifname "sdrr-svc" oifname "sdrr-svc" counter packets 0 bytes 0 drop
		iifname "sdrr-svc" oifname != { "sdrr0", "sdrr-svc" } ip daddr @blocked4 counter packets 0 bytes 0 drop
		iifname "sdrr-svc" oifname != { "sdrr0", "sdrr-svc" } meta l4proto { tcp, udp } th dport { 53, 853 } ip daddr != @resolvers4 counter packets 0 bytes 0 drop
		iifname "sdrr-svc" ip daddr @wan4 counter packets 0 bytes 0 drop
		oifname "sdrr-svc" iifname != { "sdrr0", "sdrr-svc" } ip saddr @blocked4 counter packets 0 bytes 0 drop
	}

	chain input {
		type filter hook input priority filter - 10; policy accept;
		iifname "sdrr0" counter packets 0 bytes 0 drop
		iifname "sdrr-svc" counter packets 0 bytes 0 drop
	}

	chain postrouting {
		type nat hook postrouting priority srcnat; policy accept;
		iifname "sdrr0" oifname != { "sdrr0", "sdrr-svc" } counter packets 0 bytes 0 masquerade
		iifname "sdrr-svc" oifname != { "sdrr0", "sdrr-svc" } counter packets 0 bytes 0 masquerade
	}
}
`;

export const FIXTURE_BRIDGE = `table bridge sdrr {
	comment "sdrr v2"
	chain forward {
		type filter hook forward priority filter; policy accept;
		meta ibrname "sdrr0" counter packets 0 bytes 0 drop
		meta ibrname "sdrr-svc" counter packets 0 bytes 0 drop
	}
}
`;
