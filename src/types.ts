export type TrustTier = "trusted" | "shared";
export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type LaneStrategy = "url-test" | "fallback" | "select" | "load-balance";
export type RuleType =
  | "DOMAIN" | "DOMAIN-SUFFIX" | "DOMAIN-KEYWORD" | "IP-CIDR"
  | "GEOSITE" | "GEOIP" | "PROCESS-NAME";
export interface NodeManifest {
  readonly nodeId: string; readonly hostname: string;
  readonly os: "linux" | "darwin"; readonly arch: "amd64" | "arm64";
  readonly tier: TrustTier; readonly noTun: boolean;
  readonly driveMode: string; readonly initKind: string;
  readonly meshIpv4: string; readonly defaultCwd: string;
  readonly heavyBuildCmd: string | null; readonly tokenSha256: string;
  readonly gatewayKeySha256: string; readonly easyTierCredId: string | null;
  readonly paseoEndpoint?: string | null; readonly paseoPassword?: string | null;
  readonly paseoServerId: string | null; readonly paseoHostRegId: string | null;
  readonly cliproxyKey: string; readonly enrolledAt: string;
  readonly rpcEndpoints?: readonly string[];
}
export interface TargetProbe {
  readonly name: string; readonly kind: "local" | "edge"; readonly online: boolean;
  readonly tier: TrustTier | "hub"; readonly defaultCwd: string; readonly maxJobs: number;
  readonly hostname?: string; readonly loadAvg?: string; readonly error?: string;
}
export interface ImageResult {
  readonly path: string; readonly mimeType: ImageMimeType;
  readonly bytes: number; readonly dataBase64: string;
}
export interface RpcRequest {
  readonly jsonrpc: "2.0"; readonly id: number; readonly method: string; readonly params?: unknown;
}
export interface RpcResponse {
  readonly jsonrpc: "2.0"; readonly id: number; readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}
export interface EgressLane {
  readonly id: string; readonly strategy: LaneStrategy;
  readonly filter?: string; readonly excludeFilter?: string;
  readonly intervalSec?: number; readonly localPort?: number; readonly tunnelTarget?: string;
}
export interface EgressRule {
  readonly type: RuleType; readonly match: string; readonly target: string;
  readonly noResolve?: boolean; readonly comment?: string;
}
export interface EgressPolicy {
  readonly version: 1; readonly updatedAt: string;
  readonly mixedPort: number; readonly allowLanMixed: boolean; readonly defaultTarget: string;
  readonly lanes: readonly EgressLane[]; readonly rules: readonly EgressRule[];
}
export interface PiAgentSummary {
  id: string; shortId: string; title: string | null; provider: string;
  model: string | null; thinking: string | null; status: string; cwd: string;
  workspaceId: string | null; labels: Record<string, string>;
  autoApprove: boolean; background: boolean; pendingPermissions: Record<string, any>[];
  usage: unknown; lastError: string | null;
  createdAt: string | null; updatedAt: string | null; archivedAt: string | null;
}
export interface PiAgentStatus {
  id: string; shortId: string; status: string; agent: PiAgentSummary;
  activity: {
    epoch: string; nextCursor: unknown; runningTools: Record<string, any>[];
    latestThinking: string | null; latestAssistantText: string | null; items: Record<string, any>[];
  };
  queue: { held: boolean; count: number; items: Record<string, any>[] } | null;
  subagents: Record<string, any>[];
}
