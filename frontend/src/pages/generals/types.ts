export interface GeneralPresetData {
  id: string;
  name: string;
  log_level: "silent" | "warning" | "notify" | "info" | "debug" | "verbose";
  ipv6: boolean;
  http_listen?: string;
  socks5_listen?: string;
  read_etc_hosts?: boolean;
  wifi_assist?: boolean;
  allow_hotspot_access?: boolean;
  allow_wifi_access?: boolean;
  internet_test_url?: string;
  proxy_test_url?: string;
  test_timeout?: number;
  proxy_test_udp?: string;
  udp_policy_not_supported_behaviour?: "DIRECT" | "REJECT";
  geoip_maxmind_url?: string;
  ipv6_vif?: "off" | "auto";
  skip_proxy?: string[];
  exclude_simple_hostnames?: boolean;
  always_real_ip?: string[];
  show_error_page_for_reject?: boolean;
  block_quic?: "per-policy" | "all-proxy" | "all" | "always-allow";
  // Surge iOS 独占的隧道接管范围;与 backend/src/schemas/general-preset.ts 的
  // TUNNEL_SCOPE_DEPENDENTS 保持同步 —— 后三项必须配合 include_all_networks=true,
  // 否则后端 superRefine 会拒绝保存。
  include_all_networks?: boolean;
  include_local_networks?: boolean;
  include_apns?: boolean;
  include_cellular_services?: boolean;
  http_api?: {
    password: string;
    listen: string;
    web_dashboard: boolean;
    tls: boolean;
  };
  hosts?: Record<string, string | string[]>;
  // Surge Subnet Settings(段名 `[SSID Setting]`);与 backend/src/schemas/general-preset.ts
  // 的 ssidRuleSchema 保持同步。match 存完整 subnet 表达式(SSID: / TYPE: / ... 或裸值)
  ssid_rules?: Array<{
    match: string;
    suspend?: boolean;
    cellular_fallback?: "default" | "off" | "wifi-assist" | "hybrid";
    cellular_mode?: boolean;
    tfo_behaviour?: "auto" | "force-enabled" | "force-disabled";
    dns_server?: string[];
    encrypted_dns_server?: string[];
  }>;
  dns?: {
    server?: string[];
    encrypted_server?: string[];
    hijack?: string[];
  };
  mitm?: {
    enable: boolean;
    hostname: string[];
    h2: boolean;
    tcp_connection: boolean;
    skip_server_cert_verify: boolean;
    ca_p12?: string;
    ca_passphrase?: string;
  };
  mtproto?: {
    enable: boolean;
    interface: string;
    port: number;
    secret: string;
    ipv6?: boolean;
    dc_config_url?: string;
  };
  // 与 backend/src/schemas/general-preset.ts 的 ponteSchema 保持同步
  ponte?: {
    server_proxy_name?: string;
    client_proxy_name?: string;
  };
}
