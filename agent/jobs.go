package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

func jobDir(id string) string { return filepath.Join(jobsDir, id) }

func atomic(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".json-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func readJSON[T any](path string) (T, error) {
	var value T
	data, err := os.ReadFile(path)
	if err == nil {
		err = json.Unmarshal(data, &value)
	}
	return value, err
}

func readMeta(id string) (JobMeta, error) {
	return readJSON[JobMeta](filepath.Join(jobDir(id), "meta.json"))
}

func readExit(id string) (JobExit, error) {
	return readJSON[JobExit](filepath.Join(jobDir(id), "exit.json"))
}

func clamp(value, low, high int) int {
	return max(low, min(high, value))
}

func alive(pgid int) bool { return pgid > 0 && syscall.Kill(-pgid, 0) == nil }

func snapshot(id string, tail int) map[string]any {
	meta, err := readMeta(id)
	if err != nil {
		return map[string]any{"id": id, "status": "failed", "error": err.Error()}
	}
	state, err := readExit(id)
	status := "running"
	var code any
	if err == nil {
		status, code = state.Status, state.ExitCode
	} else if !alive(meta.PGID) {
		status = "failed"
	}
	started := meta.CreatedAt
	if started == 0 {
		started = meta.StartSec * 1000
	}
	end := time.Now().UnixMilli()
	if err == nil && state.FinishedAt > 0 {
		end = state.FinishedAt * 1000
	}
	out := map[string]any{"id": meta.ID, "cwd": meta.Cwd, "startedAt": started,
		"cmd": meta.Cmd, "status": status, "pid": meta.PID, "exitCode": code,
		"reachability": "ok", "elapsedMs": max(0, end-started),
		"worktreeRepo": meta.WorktreeRepo, "worktreeLane": meta.WorktreeLane}
	if tail > 0 {
		data, _ := os.ReadFile(filepath.Join(jobDir(id), "output.log"))
		lines := strings.Split(string(data), "\n")
		if len(lines) > tail {
			lines = lines[len(lines)-tail:]
		}
		out["logTail"], out["logBytes"] = strings.Join(lines, "\n"), len(data)
	}
	return out
}

func jobCall(method string, raw json.RawMessage) (any, error) {
	m := params(raw)
	switch method {
	case "proc.exec":
		return procExec(m)
	case "job.spawn":
		return spawn(m)
	case "job.list":
		return listJobs(m)
	case "job.status":
		return status(m)
	case "job.logs":
		return logs(m)
	case "job.wait":
		return waitJobs(m)
	case "job.cancel":
		return cancel(m)
	default:
		return nil, fmt.Errorf("unsupported job method")
	}
}

func limitOutput(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	head, tail := limit/5, limit*4/5
	for head > 0 && !utf8.RuneStart(text[head]) {
		head--
	}
	start := len(text) - tail
	for start < len(text) && !utf8.RuneStart(text[start]) {
		start++
	}
	return text[:head] + fmt.Sprintf("\n[TRUNCATED: omitted %d bytes]\n", start-head) + text[start:]
}

func procExec(m map[string]any) (any, error) {
	seconds := num(m["timeoutSec"], 18)
	if seconds < 1 || seconds > 18 {
		seconds = 18
	}
	ctx, stop := context.WithTimeout(context.Background(), time.Duration(seconds)*time.Second)
	defer stop()
	start := time.Now()
	base := commandFor(m, str(m, "cmd"))
	cmd := exec.CommandContext(ctx, base.Path, base.Args[1:]...)
	cmd.Dir = defaultCwd(str(m, "cwd"))
	if stdin, ok := m["stdin"].(string); ok {
		cmd.Stdin = strings.NewReader(stdin)
	}
	env, err := jobEnv(m["env"])
	if err != nil {
		return nil, err
	}
	cmd.Env = env
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err = cmd.Run()
	code := 0
	if err != nil {
		code = 1
		if exit, ok := err.(*exec.ExitError); ok {
			code = exit.ExitCode()
		}
	}
	return map[string]any{"exitCode": code, "stdout": limitOutput(stdout.String(), 24576),
		"stderr": limitOutput(stderr.String(), 24576), "timedOut": ctx.Err() != nil,
		"durationMs": time.Since(start).Milliseconds()}, nil
}

func jobIDs() []string {
	entries, _ := os.ReadDir(jobsDir)
	var ids []string
	for _, entry := range entries {
		if entry.IsDir() {
			ids = append(ids, entry.Name())
		}
	}
	return ids
}

var spawnMu sync.Mutex

func spawn(m map[string]any) (any, error) {
	// Key lookup and job creation must be atomic across concurrent RPCs.
	spawnMu.Lock()
	defer spawnMu.Unlock()
	command, cwd, key := str(m, "cmd"), str(m, "cwd"), str(m, "key")
	if command == "" {
		if argv, ok := stringArgs(m["argv"]); ok && len(argv) > 0 {
			command = strings.Join(argv, " ")
		} else {
			return nil, fmt.Errorf("cmd or argv required")
		}
	}
	worktreeRepo, worktreeLane := "", ""
	if raw, ok := m["worktree"].(map[string]any); ok {
		worktreeRepo, worktreeLane = str(raw, "repo"), str(raw, "lane")
		if worktreeRepo == "" || worktreeLane == "" {
			return nil, fmt.Errorf("worktree repo and lane required")
		}
		result, err := gitWorktree(worktreeRepo, worktreeLane, str(raw, "baseRef"), "ensure")
		if err != nil {
			return nil, err
		}
		cwd = result.(map[string]any)["path"].(string)
	}
	cwd = defaultCwd(cwd)
	if key != "" {
		for _, id := range jobIDs() {
			meta, _ := readMeta(id)
			if meta.Key == key && alive(meta.PGID) {
				result := snapshot(id, 0)
				result["deduplicated"] = true
				return result, nil
			}
		}
	}
	id := fmt.Sprintf("%d-%d", time.Now().UnixNano(), os.Getpid())
	dir := jobDir(id)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}
	log, err := os.OpenFile(filepath.Join(dir, "output.log"),
		os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		return nil, err
	}
	cmd := commandFor(m, command)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Dir, cmd.Stdout, cmd.Stderr = cwd, log, log
	cmd.Env, err = jobEnv(m["env"])
	if stdin, ok := m["stdin"].(string); ok {
		cmd.Stdin = strings.NewReader(stdin)
	}
	if err != nil {
		_ = log.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		_ = log.Close()
		return nil, err
	}
	meta := JobMeta{ID: id, Key: key, Cwd: cwd, Cmd: command, PID: cmd.Process.Pid,
		PGID: cmd.Process.Pid, StartSec: time.Now().Unix(), CreatedAt: time.Now().UnixMilli(),
		WorktreeRepo: worktreeRepo, WorktreeLane: worktreeLane}
	if err = atomic(filepath.Join(dir, "meta.json"), meta); err != nil {
		_ = cmd.Process.Kill()
		_ = log.Close()
		return nil, err
	}
	go func() {
		err := cmd.Wait()
		_ = log.Close()
		code, state := 0, "succeeded"
		if err != nil {
			state = "failed"
			if exit, ok := err.(*exec.ExitError); ok {
				code = exit.ExitCode()
			} else {
				code = 1
			}
		}
		if _, err := os.Stat(filepath.Join(dir, "exit.json")); os.IsNotExist(err) {
			_ = atomic(filepath.Join(dir, "exit.json"), JobExit{
				ExitCode: code, Status: state, FinishedAt: time.Now().Unix()})
		}
	}()
	return snapshot(id, 0), nil
}

func listJobs(m map[string]any) (any, error) {
	ids := jobIDs()
	starts := make(map[string]int64, len(ids))
	validIDs := ids[:0]
	for _, id := range ids {
		meta, err := readMeta(id)
		if err != nil {
			continue
		}
		starts[id] = meta.CreatedAt
		if starts[id] == 0 {
			starts[id] = meta.StartSec * 1000
		}
		validIDs = append(validIDs, id)
	}
	ids = validIDs
	sort.Slice(ids, func(i, j int) bool { return starts[ids[i]] > starts[ids[j]] })
	limit := num(m["limit"], 20)
	if limit < 0 {
		return nil, fmt.Errorf("limit must be non-negative")
	}
	statusFilter := str(m, "status")
	if statusFilter != "" && statusFilter != "all" && statusFilter != "running" {
		return nil, fmt.Errorf("status must be running or all")
	}
	out := make([]any, 0)
	for _, id := range ids {
		if len(out) >= limit {
			break
		}
		row := snapshot(id, num(m["tailLines"], 0))
		if statusFilter == "running" && row["status"] != "running" {
			continue
		}
		if cmd, ok := row["cmd"].(string); ok && len(cmd) > 160 {
			row["cmd"] = string([]rune(cmd)[:min(160, len([]rune(cmd)))]) + "…"
		}
		out = append(out, row)
	}
	return out, nil
}

func status(m map[string]any) (any, error) {
	id := str(m, "id")
	if id == "" {
		return nil, fmt.Errorf("id required")
	}
	return snapshot(id, num(m["tailLines"], 0)), nil
}

func logs(m map[string]any) (any, error) {
	id := str(m, "id")
	data, err := os.ReadFile(filepath.Join(jobDir(id), "output.log"))
	if err != nil {
		return nil, err
	}
	offset, limit := num(m["offset"], 0), num(m["limit"], 65536)
	offset = clamp(offset, 0, len(data))
	limit = clamp(limit, 1, 65536)
	end := offset + limit
	if end > len(data) {
		end = len(data)
	}
	nextOffset := end
	if end == len(data) {
		nextOffset = -1
	}
	return map[string]any{"id": id, "text": string(data[offset:end]),
		"totalBytes": len(data), "nextOffset": nextOffset}, nil
}

func waitJobs(m map[string]any) (any, error) {
	var ids []string
	switch values := m["ids"].(type) {
	case []any:
		for _, value := range values {
			if id, ok := value.(string); ok {
				ids = append(ids, id)
			}
		}
	case string:
		ids = append(ids, values)
	}
	if id := str(m, "id"); id != "" {
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return nil, fmt.Errorf("ids required")
	}
	timeout := num(m["timeoutSec"], 20)
	pattern := str(m, "untilPattern")
	var matcher *regexp.Regexp
	if pattern != "" {
		var err error
		matcher, err = regexp.Compile(pattern)
		if err != nil {
			return nil, err
		}
	}
	mode := str(m, "mode")
	if mode != "all" {
		mode = "any"
	}
	start := time.Now()
	for {
		rows := make([]map[string]any, 0, len(ids))
		doneCount, matchCount := 0, 0
		matchedJob, matchedLine := "", ""
		for _, id := range ids {
			row := snapshot(id, num(m["tailLines"], 0))
			rows = append(rows, row)
			state, _ := row["status"].(string)
			if state == "succeeded" || state == "failed" || state == "cancelled" {
				doneCount++
			}
			found := false
			if matcher != nil {
				data, _ := os.ReadFile(filepath.Join(jobDir(id), "output.log"))
				for _, line := range strings.Split(string(data), "\n") {
					if matcher.MatchString(line) {
						found, matchedJob, matchedLine = true, id, line
						break
					}
				}
			}
			if found {
				matchCount++
			}
		}
		matched := matcher != nil && (matchCount > 0)
		if mode == "all" && matcher != nil {
			matched = matchCount == len(ids)
		}
		terminal := doneCount > 0
		if mode == "all" {
			terminal = doneCount == len(ids)
		}
		done := terminal || matched
		result := map[string]any{"done": done, "waitExpired": false, "matched": matched,
			"matchedJobId": matchedJob, "matchedLine": matchedLine,
			"elapsedMs": time.Since(start).Milliseconds(), "jobs": rows}
		if done {
			return result, nil
		}
		if time.Since(start) >= time.Duration(timeout)*time.Second {
			result["waitExpired"] = true
			return result, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func defaultCwd(cwd string) string {
	if cwd != "" {
		return cwd
	}
	if fallback := os.Getenv("VPS_DEFAULT_CWD"); fallback != "" {
		return fallback
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return home
	}
	return "."
}

var envKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func jobEnv(raw any) ([]string, error) {
	overrides, _ := raw.(map[string]any)
	env := os.Environ()
	for key, value := range overrides {
		if !envKey.MatchString(key) || key == "LD_PRELOAD" || key == "TMPDIR" {
			return nil, fmt.Errorf("unsafe environment key: %s", key)
		}
		env = append(env, key+"="+fmt.Sprint(value))
	}
	return env, nil
}

func stringArgs(raw any) ([]string, bool) {
	values, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(values))
	for _, value := range values {
		s, ok := value.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

func commandFor(m map[string]any, command string) *exec.Cmd {
	if argv, ok := stringArgs(m["argv"]); ok && len(argv) > 0 {
		return exec.Command(argv[0], argv[1:]...)
	}
	args := []string{"-lc", command}
	if m["heavy"] == true {
		if _, err := os.Stat("/usr/local/bin/heavy-build"); err == nil {
			return exec.Command("/usr/local/bin/heavy-build", append([]string{"--", "bash"}, args...)...)
		}
	}
	return exec.Command("bash", args...)
}

func cancel(m map[string]any) (any, error) {
	id := str(m, "id")
	meta, err := readMeta(id)
	if err != nil {
		return nil, err
	}
	if alive(meta.PGID) {
		if err = syscall.Kill(-meta.PGID, syscall.SIGTERM); err != nil {
			return nil, err
		}
		err = atomic(filepath.Join(jobDir(id), "exit.json"), JobExit{
			ExitCode: -15, Status: "cancelled", FinishedAt: time.Now().Unix()})
		if err != nil {
			return nil, err
		}
	}
	if meta.WorktreeRepo != "" && meta.WorktreeLane != "" {
		_, _ = gitWorktree(meta.WorktreeRepo, meta.WorktreeLane, "", "remove")
	}
	return snapshot(id, 0), nil
}
