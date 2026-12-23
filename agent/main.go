package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

var jobsDir string

func dispatch(method string, p json.RawMessage) (any, error) {
	switch method {
	case "fs.read", "fs.image", "fs.write", "fs.edit", "fs.grep",
		"fs.find", "fs.agents", "fs.skills", "fs.skill", "git.worktree":
		return filesystem(method, p)
	case "proc.exec", "job.spawn", "job.list", "job.status", "job.logs",
		"job.wait", "job.cancel":
		return jobCall(method, p)
	case "sys.probe":
		return map[string]any{"ok": true}, nil
	}
	return nil, fmt.Errorf("method not found")
}

func serve(c net.Conn) {
	defer c.Close()
	s := bufio.NewScanner(c)
	s.Buffer(make([]byte, 4096), 8<<20)
	var writeMu sync.Mutex
	for s.Scan() {
		var req RpcFrame
		if json.Unmarshal(s.Bytes(), &req) != nil {
			continue
		}
		go func(req RpcFrame) {
			v, err := dispatch(req.Method, req.Params)
			res := RpcFrame{JSONRPC: "2.0", ID: req.ID}
			if err != nil {
				res.Error = &RpcError{Code: -32000, Message: err.Error()}
			} else {
				res.Result, _ = json.Marshal(v)
			}
			b, _ := json.Marshal(res)
			writeMu.Lock()
			defer writeMu.Unlock()
			_, _ = c.Write(append(b, '\n'))
		}(req)
	}
}

func keepalive(ctx context.Context, c *websocket.Conn) {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			err := c.Ping(pctx)
			cancel()
			if err != nil {
				_ = c.CloseNow()
				return
			}
		}
	}
}

type uplink struct{ lane, proxy, ws string }

func parseUplinks(raw, hub, proxy string) []uplink {
	var lanes []uplink
	for _, item := range strings.Split(raw, ",") {
		name, value, ok := strings.Cut(strings.TrimSpace(item), "=")
		if !ok || name == "" {
			continue
		}
		proxyURL, wsURL, hasWS := strings.Cut(value, "@")
		if !hasWS {
			wsURL = hub
		}
		lanes = append(lanes, uplink{name, proxyURL, wsURL})
	}
	if len(lanes) == 0 && hub != "" {
		lanes = append(lanes, uplink{"default", proxy, hub})
	}
	return lanes
}

func edgeLane(ctx context.Context, lane uplink, node, token string) {
	proxy := http.ProxyFromEnvironment
	if lane.proxy != "" {
		parsed, err := url.Parse(lane.proxy)
		if err == nil {
			proxy = http.ProxyURL(parsed)
		}
	}
	tr := &http.Transport{Proxy: proxy, ForceAttemptHTTP2: false}
	tr.TLSNextProto = make(map[string]func(string, *tls.Conn) http.RoundTripper)
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr}
	backoff := time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		h := http.Header{
			"Authorization": {"Bearer " + token},
			"X-Fleet-Node":  {node},
			"X-Fleet-Lane":  {lane.lane},
		}
		dctx, dcancel := context.WithTimeout(ctx, 15*time.Second)
		c, _, err := websocket.Dial(dctx, lane.ws, &websocket.DialOptions{
			HTTPHeader: h, HTTPClient: client,
		})
		dcancel()
		if err != nil {
			fmt.Fprintln(os.Stderr, "ws dial error:", err)
			if !waitContext(ctx, backoff) {
				return
			}
			backoff *= 2
			if backoff > 15*time.Second {
				backoff = 15 * time.Second
			}
			continue
		}
		backoff = time.Second
		c.SetReadLimit(16 << 20)
		rctx, rcancel := context.WithCancel(ctx)
		go keepalive(rctx, c)
		var writeMu sync.Mutex
		var calls sync.WaitGroup
		for {
			_, b, e := c.Read(rctx)
			if e != nil {
				break
			}
			var req RpcFrame
			if json.Unmarshal(b, &req) != nil {
				continue
			}
			calls.Add(1)
			go func(req RpcFrame) {
				defer calls.Done()
				v, err := dispatch(req.Method, req.Params)
				out := RpcFrame{JSONRPC: "2.0", ID: req.ID}
				if err != nil {
					out.Error = &RpcError{Code: -32000, Message: err.Error()}
				} else {
					out.Result, _ = json.Marshal(v)
				}
				raw, _ := json.Marshal(out)
				writeMu.Lock()
				defer writeMu.Unlock()
				_ = c.Write(rctx, websocket.MessageText, raw)
			}(req)
		}
		rcancel()
		_ = c.CloseNow()
		calls.Wait()
		if !waitContext(ctx, backoff) {
			return
		}
		backoff *= 2
		if backoff > 15*time.Second {
			backoff = 15 * time.Second
		}
	}
}

func waitContext(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func edge(ctx context.Context, url, node, token string) {
	lanes := parseUplinks(os.Getenv("FLEET_UPLINKS"), url, os.Getenv("HTTP_PROXY"))
	var workers sync.WaitGroup
	for _, lane := range lanes {
		workers.Add(1)
		go func(lane uplink) {
			defer workers.Done()
			edgeLane(ctx, lane, node, token)
		}(lane)
	}
	workers.Wait()
}

func serveSocket(ctx context.Context, path string) error {
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer l.Close()
	_ = os.Chmod(path, 0600)
	go func() { <-ctx.Done(); _ = l.Close() }()
	for {
		c, e := l.Accept()
		if e != nil {
			if ctx.Err() != nil {
				return nil
			}
			continue
		}
		go serve(c)
	}
}

func main() {
	socket := flag.String("socket", "", "")
	hub := flag.String("hub", "", "")
	node := flag.String("node", "", "")
	token := flag.String("token", "", "")
	jobs := flag.String("jobs-dir", "./jobs", "")
	super := flag.Bool("supervise", false, "")
	envFile := flag.String("env-file", "", "")
	flag.Parse()
	jobsDir = *jobs
	if *envFile != "" {
		if jobsDir == "./jobs" {
			jobsDir = filepath.Join(filepath.Dir(*envFile), "jobs")
		}
		if file, err := os.Open(*envFile); err == nil {
			scanner := bufio.NewScanner(file)
			for scanner.Scan() {
				parts := strings.SplitN(scanner.Text(), "=", 2)
				if len(parts) == 2 && os.Getenv(parts[0]) == "" {
					_ = os.Setenv(parts[0], parts[1])
				}
			}
			_ = file.Close()
		}
	}
	if *hub == "" {
		*hub = os.Getenv("FLEET_HUB_WS")
	}
	if *socket == "" {
		*socket = os.Getenv("VPS_AGENT_SOCKET")
	}
	if *node == "" {
		*node = os.Getenv("NODE_ID")
	}
	if *token == "" {
		*token = os.Getenv("NODE_TOKEN")
	}
	if *super {
		exe, _ := os.Executable()
		configDir := filepath.Dir(*envFile)
		if configDir == "." {
			configDir, _ = os.UserConfigDir()
			configDir = filepath.Join(configDir, "vps-fleet")
		}
		_ = os.MkdirAll(configDir, 0700)
		supervise(exe, filepath.Join(configDir, "agent.lock"), append([]string(nil), os.Args[1:]...))
		return
	}
	if *hub == "" && os.Getenv("FLEET_UPLINKS") == "" && *socket == "" {
		fmt.Fprintln(os.Stderr, "--socket or --hub required")
		os.Exit(2)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var workers sync.WaitGroup
	if *socket != "" {
		workers.Add(1)
		go func() {
			defer workers.Done()
			if err := serveSocket(ctx, *socket); err != nil {
				fmt.Fprintln(os.Stderr, err)
			}
		}()
	}
	if *hub != "" || os.Getenv("FLEET_UPLINKS") != "" {
		workers.Add(1)
		go func() { defer workers.Done(); edge(ctx, *hub, *node, *token) }()
	}
	workers.Wait()
}
