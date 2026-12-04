export interface User {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  enabled: boolean;
  mustChangePassword: boolean;
}

export interface Device {
  id: string;
  name: string;
  expiresAt: number;
}

export type TunnelKind = "http" | "tcp" | "udp";
export type TunnelStatus = "active" | "pending" | "provisioning" | "error" | "disabled";

export interface Tunnel {
  id: string;
  kind: TunnelKind;
  proxyName: string;
  localIP: string;
  localPort: number;
  displayName: string;
  preset: string;
  enabled: boolean;
  createdAt: number;
  remotePort: number | null;
  domain: string;
  status: TunnelStatus;
  publicAddress: string;
  publicHost: string;
  publicPort: number;
  certState: string;
  certExpires: string;
  dns: string;
  client: string;
  proxyActive: boolean;
  error: string;
  trafficIn: number;
  trafficOut: number;
}

export interface LoginResult {
  user: User;
  device: Device;
  serverUrl: string;
  settings: Settings;
}

export interface RestoreResult {
  loggedIn: boolean;
  user?: User;
  device?: Device;
  serverUrl?: string;
  settings: Settings;
}

export interface TunnelList {
  tunnels: Tunnel[];
  tunnelLimit: number;
}

export interface CreateTunnelResult {
  tunnel: Tunnel;
  config: string;
}

export interface ConfigResult {
  content: string;
  tunnelCount: number;
}

export interface FrpcStatus {
  running: boolean;
  pid: number | null;
  startedAt: number | null;
  lastError: string;
  logs: string[];
}

export interface Settings {
  serverUrl: string;
  autoStart: boolean;
  autoConnect: boolean;
  minimizeToTray: boolean;
  deviceId: string;
}

export interface CreateTunnelPayload {
  kind: TunnelKind;
  preset: string;
  displayName: string;
  localIP: string;
  localPort: number;
  prefix?: string;
  base?: string;
  proxyName?: string;
  remotePort?: number;
  allowIps?: string[];
}

export interface Preset {
  id: string;
  name: string;
  desc: string;
  kind: TunnelKind;
  port: number;
  category: string;
  risk: "green" | "amber" | "red";
  icon: string;
  note?: string;
}
