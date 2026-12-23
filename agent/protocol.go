package main

import "encoding/json"

// RpcFrame is the symmetric JSON-RPC 2.0 envelope over Unix socket and WebSocket.
type RpcFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      uint64          `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RpcError       `json:"error,omitempty"`
}

// RpcError carries structured JSON-RPC error codes and messages.
type RpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// JobMeta persists detached job identity in <jobsDir>/<jobId>/meta.json.
type JobMeta struct {
	ID           string `json:"id"`
	Key          string `json:"key,omitempty"`
	Cwd          string `json:"cwd"`
	Cmd          string `json:"cmd"`
	PID          int    `json:"pid"`
	PGID         int    `json:"pgid"`
	StartSec     int64  `json:"startSec"`
	WorktreeRepo string `json:"worktreeRepo,omitempty"`
	WorktreeLane string `json:"worktreeLane,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
}

// JobExit persists terminal state in <jobsDir>/<jobId>/exit.json.
type JobExit struct {
	ExitCode   int    `json:"exitCode"`
	Status     string `json:"status"`
	FinishedAt int64  `json:"finishedAt"`
	Error      string `json:"error,omitempty"`
}
