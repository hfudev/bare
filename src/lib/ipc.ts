import { invoke, isTauri } from "@tauri-apps/api/core";

export interface ServerStatus {
  version: string;
  pid: number;
  uptime_ms: number;
  socket_path: string;
  project_count: number;
  terminal_count: number;
}

export interface PingResponse {
  ok: boolean;
  latency_ms: number;
}

export function inTauriRuntime(): boolean {
  return isTauri();
}

export function ensureServer(): Promise<ServerStatus> {
  return invoke<ServerStatus>("ensure_server");
}

export function fetchServerStatus(): Promise<ServerStatus> {
  return invoke<ServerStatus>("server_status");
}

export function pingServer(): Promise<PingResponse> {
  return invoke<PingResponse>("ping_server");
}

export function formatUptime(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}
