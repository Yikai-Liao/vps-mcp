package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func call(t *testing.T, c net.Conn, id uint64, method string, p any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": p})
	_, _ = c.Write(append(b, '\n'))
	s := bufio.NewScanner(c)
	if !s.Scan() {
		t.Fatal("socket closed")
	}
	var r map[string]json.RawMessage
	if e := json.Unmarshal(s.Bytes(), &r); e != nil {
		t.Fatal(e)
	}
	if _, ok := r["error"]; ok {
		t.Fatalf("%s: %s", method, string(r["error"]))
	}
	var out map[string]any
	if e := json.Unmarshal(r["result"], &out); e != nil {
		t.Fatal(e)
	}
	return out
}
func agentConn(t *testing.T) net.Conn {
	d := t.TempDir()
	sock := filepath.Join(d, "agent.sock")
	jobs := filepath.Join(d, "jobs")
	x := exec.Command(os.Args[0], "-test.run=TestAgentChild", "--")
	x.Env = append(os.Environ(), "AGENT_SOCKET="+sock, "AGENT_JOBS="+jobs,
		"TMPDIR=/root/code/vps-mcp-next-tmp")
	if e := x.Start(); e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { _ = x.Process.Kill(); _ = x.Wait() })
	for i := 0; i < 100; i++ {
		if c, e := net.Dial("unix", sock); e == nil {
			return c
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("agent socket unavailable")
	return nil
}
func TestAgentChild(t *testing.T) {
	if os.Getenv("AGENT_SOCKET") == "" {
		return
	}
	jobsDir = os.Getenv("AGENT_JOBS")
	_ = os.Remove(os.Getenv("AGENT_SOCKET"))
	l, e := net.Listen("unix", os.Getenv("AGENT_SOCKET"))
	if e != nil {
		os.Exit(2)
	}
	defer l.Close()
	c, e := l.Accept()
	if e != nil {
		os.Exit(2)
	}
	serve(c)
}
func TestListJobsLimitsBeforeReturning(t *testing.T) {
	oldJobsDir := jobsDir
	jobsDir = t.TempDir()
	t.Cleanup(func() { jobsDir = oldJobsDir })
	for i := 0; i < 25; i++ {
		id := fmt.Sprintf("%04d", i)
		if err := os.MkdirAll(jobDir(id), 0755); err != nil {
			t.Fatal(err)
		}
		if err := atomic(filepath.Join(jobDir(id), "meta.json"), JobMeta{ID: id, CreatedAt: int64(i + 1), Cmd: strings.Repeat("x", 200)}); err != nil {
			t.Fatal(err)
		}
		if err := atomic(filepath.Join(jobDir(id), "exit.json"), JobExit{Status: "succeeded"}); err != nil {
			t.Fatal(err)
		}
	}
	value, err := listJobs(map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	rows := value.([]any)
	if len(rows) != 20 || rows[0].(map[string]any)["id"] != "0024" {
		t.Fatalf("unexpected jobs: %v", rows)
	}
	if len(rows[0].(map[string]any)["cmd"].(string)) >= 200 {
		t.Fatal("command was not summarized")
	}
}

func TestSocketDispatchConcurrent(t *testing.T) {
	server, client := net.Pipe()
	defer client.Close()
	go serve(server)
	if err := client.SetDeadline(time.Now().Add(4 * time.Second)); err != nil {
		t.Fatal(err)
	}
	requests := []map[string]any{
		{"jsonrpc": "2.0", "id": 1, "method": "proc.exec", "params": map[string]any{"cmd": "sleep 1"}},
		{"jsonrpc": "2.0", "id": 2, "method": "sys.probe", "params": map[string]any{}},
	}
	for _, request := range requests {
		data, err := json.Marshal(request)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := client.Write(append(data, '\n')); err != nil {
			t.Fatal(err)
		}
	}
	scanner := bufio.NewScanner(client)
	for _, expectedID := range []uint64{2, 1} {
		if !scanner.Scan() {
			t.Fatalf("missing response: %v", scanner.Err())
		}
		var response RpcFrame
		if err := json.Unmarshal(scanner.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if response.ID != expectedID || response.Error != nil {
			t.Fatalf("unexpected response: %+v, want id %d", response, expectedID)
		}
	}
}

func TestEdgeAsyncDispatchDoesNotBlockPong(t *testing.T) {
	jobsDir = t.TempDir()
	responses := make(chan RpcFrame, 2)
	pingResult := make(chan error, 1)
	ctx, cancel := context.WithCancel(context.Background())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		rctx := r.Context()
		readDone := make(chan struct{})
		go func() {
			defer close(readDone)
			for i := 0; i < 2; i++ {
				_, data, readErr := conn.Read(rctx)
				if readErr != nil {
					return
				}
				var frame RpcFrame
				if json.Unmarshal(data, &frame) == nil {
					responses <- frame
				}
			}
		}()
		_ = conn.Write(rctx, websocket.MessageText, []byte(`{"jsonrpc":"2.0","id":1,"method":"proc.exec","params":{"cwd":"/","cmd":"sleep 1.2"}}`))
		time.Sleep(100 * time.Millisecond)
		pctx, pcancel := context.WithTimeout(rctx, 5*time.Second)
		pingResult <- conn.Ping(pctx)
		pcancel()
		_ = conn.Write(rctx, websocket.MessageText, []byte(`{"jsonrpc":"2.0","id":2,"method":"sys.probe"}`))
		<-readDone
	}))
	defer server.Close()
	laneDone := make(chan struct{})
	go func() {
		defer close(laneDone)
		edgeLane(ctx, uplink{lane: "test", ws: "ws" + strings.TrimPrefix(server.URL, "http")}, "node", "token")
	}()
	select {
	case err := <-pingResult:
		if err != nil {
			t.Fatalf("ping failed during slow dispatch: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("pong not received during slow dispatch")
	}
	first := <-responses
	second := <-responses
	if first.ID != 2 || second.ID != 1 {
		t.Fatalf("response order = %d, %d, want 2, 1", first.ID, second.ID)
	}
	cancel()
	select {
	case <-laneDone:
	case <-time.After(2 * time.Second):
		t.Fatal("edgeLane did not stop after cancellation")
	}
}

func TestEdgeMultiLaneSurvivesDrop(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	laneAConnections := make(chan struct{}, 4)
	laneA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		laneAConnections <- struct{}{}
		_ = conn.CloseNow()
	}))
	defer laneA.Close()
	requests := make(chan *websocket.Conn, 1)
	laneB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		select {
		case requests <- conn:
		case <-r.Context().Done():
		}
		<-r.Context().Done()
	}))
	defer laneB.Close()
	laneDone := make(chan struct{}, 2)
	go func() {
		edgeLane(ctx, uplink{lane: "a", ws: "ws" + strings.TrimPrefix(laneA.URL, "http")}, "node", "token")
		laneDone <- struct{}{}
	}()
	go func() {
		edgeLane(ctx, uplink{lane: "b", ws: "ws" + strings.TrimPrefix(laneB.URL, "http")}, "node", "token")
		laneDone <- struct{}{}
	}()
	var conn *websocket.Conn
	select {
	case conn = <-requests:
	case <-time.After(3 * time.Second):
		t.Fatal("lane b did not connect")
	}
	_ = conn.Write(context.Background(), websocket.MessageText, []byte(`{"jsonrpc":"2.0","id":9,"method":"sys.probe"}`))
	readCtx, readCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer readCancel()
	_, data, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("lane b RPC failed after lane a drop: %v", err)
	}
	var response RpcFrame
	if err := json.Unmarshal(data, &response); err != nil || response.ID != 9 {
		t.Fatalf("lane b response = %s, err=%v", data, err)
	}
	for i := 0; i < 2; i++ {
		select {
		case <-laneAConnections:
		case <-time.After(4 * time.Second):
			t.Fatal("lane a did not reconnect")
		}
	}
	cancel()
	for i := 0; i < 2; i++ {
		select {
		case <-laneDone:
		case <-time.After(2 * time.Second):
			t.Fatal("uplink did not stop after cancellation")
		}
	}
}

func TestUnixBehavior(t *testing.T) {
	c := agentConn(t)
	defer c.Close()
	d := t.TempDir()
	call(t, c, 1, "fs.write", map[string]any{"cwd": d, "path": "a.txt", "content": "one\ntwo\n"})
	r := call(t, c, 2, "fs.read", map[string]any{"cwd": d, "path": "a.txt"})
	if !strings.Contains(r["content"].(string), "one") {
		t.Fatal(r)
	}
	call(t, c, 3, "fs.edit", map[string]any{"cwd": d, "path": "a.txt", "edits": []any{
		map[string]any{"oldText": "one", "newText": "ONE"}}})
	r = call(t, c, 4, "fs.agents", map[string]any{"cwd": d})
	if r["runtime"] != "vps-mcp" {
		t.Fatal(r)
	}
	r = call(t, c, 5, "proc.exec", map[string]any{"cwd": d, "cmd": "printf ok; exit 7"})
	if r["exitCode"].(float64) != 7 || r["stdout"] != "ok" {
		t.Fatal(r)
	}
	j := call(t, c, 6, "job.spawn", map[string]any{"cwd": d, "cmd": "echo READY; sleep 10"})
	id := j["id"].(string)
	w := call(t, c, 7, "job.wait", map[string]any{"ids": []any{id},
		"untilPattern": "READY", "timeoutSec": 3})
	if w["matched"] != true {
		t.Fatal(w)
	}
	call(t, c, 8, "job.cancel", map[string]any{"id": id})
}
