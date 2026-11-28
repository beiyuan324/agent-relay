export type Json = Record<string, any>;
export type CollaborationMode = "default" | "plan";
export interface ComposerModelChoice { model: string; effort: string }
export interface MessageOptions extends ComposerModelChoice {
  collaborationMode?: CollaborationMode;
  serviceTier?: string;
}
export interface Identity { id: string; name: string; platform: string }
export interface Device {
  id: string; peer: Identity | null; mode: "lan" | "relay"; endpoint: string;
  state: string; approved: boolean; peerApproved: boolean; peerSharing: boolean; error: string | null;
}
export interface Settings {
  identity: Identity; codexPath: string; relayUrl: string; listenPort: number;
  sharing: boolean; theme: "system" | "light" | "dark"; devices: Json[];
}
interface DiagnosticSnapshot {
  diagnostics: string[];
  diagnosticsRevision: number;
}
export interface Snapshot extends DiagnosticSnapshot {
  settings: Settings; devices: Device[]; addresses: { name: string; url: string }[];
  listenerError: string | null;
  capabilities: { localExecution: boolean; hostSharing: boolean; backgroundConnection: boolean };
}
export type RelayEvent =
  | { type: "device"; device: Device }
  | { type: "deviceRemoved"; id: string }
  | { type: "codex"; device: string; message: Json }
  | ({ type: "diagnostic"; device?: string; message: string } & DiagnosticSnapshot);
