package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"

	"github.com/bmatcuk/doublestar/v4"
)

func params(p json.RawMessage) map[string]any {
	m := map[string]any{}
	_ = json.Unmarshal(p, &m)
	return m
}

func str(m map[string]any, k string) string {
	v, _ := m[k].(string)
	return v
}

func rootPath(m map[string]any, k string) string {
	p := str(m, k)
	if !filepath.IsAbs(p) {
		p = filepath.Join(defaultCwd(str(m, "cwd")), p)
	}
	p, _ = filepath.Abs(p)
	return filepath.Clean(p)
}

func num(v any, d int) int {
	n, ok := v.(float64)
	if ok {
		return int(n)
	}
	return d
}

var fsLocks sync.Map

func pathLock(path string) *sync.Mutex {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		resolved = filepath.Clean(path)
	}
	value, _ := fsLocks.LoadOrStore(resolved, &sync.Mutex{})
	return value.(*sync.Mutex)
}
func contentHash(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }
func expectedMatches(m map[string]any, b []byte) error {
	if expected := str(m, "expectedSha256"); expected != "" && !strings.EqualFold(expected, contentHash(b)) {
		return fmt.Errorf("sha256 conflict: expected %s, current %s", expected, contentHash(b))
	}
	return nil
}

func filesystem(method string, p json.RawMessage) (any, error) {
	m := params(p)
	path := rootPath(m, "path")
	switch method {
	case "fs.write":
		lock := pathLock(path)
		lock.Lock()
		defer lock.Unlock()
		old, readErr := os.ReadFile(path)
		if readErr != nil && !os.IsNotExist(readErr) {
			return nil, readErr
		}
		if err := expectedMatches(m, old); err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			return nil, err
		}
		f, err := os.CreateTemp(filepath.Dir(path), ".write-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(f.Name())
		n, err := f.WriteString(str(m, "content"))
		if err != nil {
			_ = f.Close()
			return nil, err
		}
		if err = f.Close(); err != nil {
			return nil, err
		}
		if err = os.Rename(f.Name(), path); err != nil {
			return nil, err
		}
		return map[string]any{"path": path, "bytes": n, "sha256": contentHash([]byte(str(m, "content")))}, nil
	case "fs.read", "fs.image":
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if len(b) > 5<<20 {
			return nil, fmt.Errorf("file too large")
		}
		if method == "fs.image" {
			mime := ""
			switch {
			case strings.HasPrefix(string(b), "\x89PNG\r\n\x1a\n"):
				mime = "image/png"
			case strings.HasPrefix(string(b), "GIF8"):
				mime = "image/gif"
			case len(b) >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff:
				mime = "image/jpeg"
			case len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP":
				mime = "image/webp"
			}
			if mime == "" {
				return nil, fmt.Errorf("unsupported image")
			}
			return map[string]any{"path": path, "mimeType": mime, "bytes": len(b),
				"dataBase64": base64.StdEncoding.EncodeToString(b)}, nil
		}
		lines := strings.Split(string(b), "\n")
		off, lim := num(m["offset"], 1), num(m["limit"], 500)
		off = clamp(off, 1, len(lines))
		lim = clamp(lim, 1, 2000)
		end := off + lim - 1
		if end > len(lines) {
			end = len(lines)
		}
		selected := make([]string, 0, end-off+1)
		size := 0
		for index := off - 1; index < end; index++ {
			lineSize := len(lines[index])
			if len(selected) > 0 {
				lineSize++
			}
			if size+lineSize > 50000 {
				if len(selected) == 0 {
					return nil, fmt.Errorf("line %d exceeds 50000 bytes; use exec for byte-range access", off)
				}
				break
			}
			selected = append(selected, lines[index])
			size += lineSize
		}
		end = off + len(selected) - 1
		content := strings.Join(selected, "\n")
		truncated := end < len(lines)
		return map[string]any{"path": path, "content": content, "sha256": contentHash(b), "totalLines": len(lines),
			"fromLine": off, "toLine": end, "truncated": truncated}, nil
	case "fs.edit":
		lock := pathLock(path)
		lock.Lock()
		defer lock.Unlock()
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		var edits []struct {
			Old string `json:"oldText"`
			New string `json:"newText"`
		}
		raw, _ := json.Marshal(m["edits"])
		if err = json.Unmarshal(raw, &edits); err != nil {
			return nil, err
		}
		s := string(b)
		for i, edit := range edits {
			if edit.Old == "" || strings.Count(s, edit.Old) != 1 {
				return nil, fmt.Errorf("oldText must match exactly once")
			}
			for _, later := range edits[i+1:] {
				if strings.Contains(edit.Old, later.Old) || strings.Contains(later.Old, edit.Old) {
					return nil, fmt.Errorf("edits overlap")
				}
			}
			s = strings.Replace(s, edit.Old, edit.New, 1)
		}
		if err := expectedMatches(m, b); err != nil {
			return nil, err
		}
		info, _ := os.Stat(path)
		mode := os.FileMode(0644)
		if info != nil {
			mode = info.Mode().Perm()
		}
		tmp, err := os.CreateTemp(filepath.Dir(path), ".edit-*")
		if err != nil {
			return nil, err
		}
		tmpName := tmp.Name()
		defer os.Remove(tmpName)
		if err = tmp.Chmod(mode); err == nil {
			_, err = tmp.WriteString(s)
		}
		if err == nil {
			err = tmp.Sync()
		}
		if closeErr := tmp.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return nil, err
		}
		if err = os.Rename(tmpName, path); err != nil {
			return nil, err
		}
		return map[string]any{"path": path, "editsApplied": len(edits), "sha256": contentHash([]byte(s))}, nil
	case "fs.grep":
		args := []string{"--no-heading", "--line-number", "--color", "never"}
		if glob := str(m, "glob"); glob != "" {
			args = append(args, "--glob", glob)
		}
		if limit := num(m["limit"], 0); limit > 0 {
			args = append(args, "--max-count", fmt.Sprint(limit))
		}
		args = append(args, "-e", str(m, "pattern"), "--")
		target := str(m, "path")
		if target != "" {
			args = append(args, target)
		}
		cmd := exec.Command("rg", args...)
		cmd.Dir = rootPath(m, "cwd")
		out, err := cmd.Output()
		if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 1 {
			return "", nil
		}
		if err != nil {
			if exit, ok := err.(*exec.ExitError); ok && len(exit.Stderr) > 0 {
				return nil, fmt.Errorf("rg: %s", strings.TrimSpace(string(exit.Stderr)))
			}
			return nil, err
		}
		lines := strings.Split(strings.TrimSuffix(string(out), "\n"), "\n")
		truncated := len(lines) > 100
		if truncated {
			lines = lines[:100]
		}
		for i, line := range lines {
			runes := []rune(line)
			if len(runes) > 300 {
				lines[i] = string(runes[:300]) + "… [line truncated]"
			}
		}
		if truncated {
			lines = append(lines, "[TRUNCATED: more than 100 matching lines; narrow the search]")
		}
		return strings.Join(lines, "\n"), nil
	case "fs.find":
		base := path
		if str(m, "path") == "" {
			base = rootPath(m, "cwd")
		}
		args := []string{"--files", "--glob", "!.git", "--glob", "!.git/**"}
		if m["includeHidden"] == true {
			args = append(args, "--hidden")
		}
		if m["respectGitignore"] == false {
			args = append(args, "--no-ignore")
		}
		cmd := exec.Command("rg", args...)
		cmd.Dir = base
		out, err := cmd.Output()
		if exit, ok := err.(*exec.ExitError); ok && exit.ExitCode() == 1 {
			return "", nil
		}
		if err != nil {
			return nil, err
		}
		glob := str(m, "glob")
		if glob == "" {
			glob = "**"
		}
		if _, err := doublestar.Match(glob, ""); err != nil {
			return nil, err
		}
		var matches []string
		for _, name := range strings.Split(strings.TrimSuffix(string(out), "\n"), "\n") {
			if name == "" {
				continue
			}
			candidate := name
			if !strings.Contains(glob, "/") {
				candidate = filepath.Base(name)
			}
			if ok, _ := doublestar.Match(glob, candidate); ok {
				matches = append(matches, name)
			}
		}
		return strings.Join(matches, "\n"), nil
	case "fs.agents":
		return agents(rootPath(m, "cwd"))
	case "fs.skills":
		return skills(rootPath(m, "cwd"))
	case "fs.skill":
		return skill(m, rootPath(m, "cwd"))
	case "git.worktree":
		return gitWorktree(str(m, "repo"), str(m, "lane"), str(m, "baseRef"), str(m, "action"))
	}
	return nil, fmt.Errorf("unsupported method")
}

func agents(cwd string) (any, error) {
	var files []map[string]any
	for d := cwd; ; d = filepath.Dir(d) {
		p := filepath.Join(d, "AGENTS.md")
		if b, err := os.ReadFile(p); err == nil {
			files = append(files, map[string]any{"path": p, "content": string(b)})
		}
		if filepath.Dir(d) == d {
			break
		}
	}
	for left, right := 0, len(files)-1; left < right; left, right = left+1, right-1 {
		files[left], files[right] = files[right], files[left]
	}
	return map[string]any{"target": cwd, "cwd": cwd, "runtime": "vps-mcp",
		"harnessNote": "Rules supplied by the host; local CLI-only instructions may not apply.",
		"files":       files}, nil
}

func skillRoots(cwd string) []string {
	home, _ := os.UserHomeDir()
	return []string{filepath.Join(cwd, ".agents", "skills"), filepath.Join(home, ".agents", "skills")}
}

func frontmatter(s string) (string, string) {
	name, description := "", ""
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "name:") {
			name = strings.TrimSpace(strings.TrimPrefix(line, "name:"))
		}
		if strings.HasPrefix(line, "description:") {
			description = strings.TrimSpace(strings.TrimPrefix(line, "description:"))
		}
	}
	return name, description
}

func skills(cwd string) (any, error) {
	var out []map[string]any
	seen := map[string]bool{}
	for _, base := range skillRoots(cwd) {
		_ = filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() && info.Name() == "SKILL.md" && !seen[p] {
				seen[p] = true
				if b, e := os.ReadFile(p); e == nil {
					name, description := frontmatter(string(b))
					out = append(out, map[string]any{"name": name, "description": description,
						"dir": filepath.Dir(p), "skillFile": p})
				}
			}
			return nil
		})
	}
	return out, nil
}

func skill(m map[string]any, cwd string) (any, error) {
	want, rel := str(m, "name"), str(m, "relPath")
	for _, base := range skillRoots(cwd) {
		var found string
		_ = filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
			if err != nil || info.IsDir() {
				return nil
			}
			match := rel != "" && p == filepath.Join(base, rel)
			if rel == "" && info.Name() == "SKILL.md" {
				b, _ := os.ReadFile(p)
				name, _ := frontmatter(string(b))
				match = name == want
			}
			if match {
				found = p
				return filepath.SkipAll
			}
			return nil
		})
		if found != "" {
			b, err := os.ReadFile(found)
			if err != nil {
				return nil, err
			}
			name, _ := frontmatter(string(b))
			if want == "" {
				want = name
			}
			return map[string]any{"target": cwd, "name": want, "dir": filepath.Dir(found),
				"path": found, "content": string(b)}, nil
		}
	}
	return nil, fmt.Errorf("skill not found: %s", want)
}

func gitWorktree(repo, lane, baseRef, op string) (any, error) {
	repo = filepath.Clean(repo)
	if !filepath.IsAbs(repo) {
		repo, _ = filepath.Abs(repo)
	}
	if lane == "" {
		return nil, fmt.Errorf("lane required")
	}
	path := filepath.Join(filepath.Dir(repo), filepath.Base(repo)+"-wt", lane)
	if op == "remove" {
		cmd := exec.Command("git", "-C", repo, "worktree", "remove", "--force", path)
		if out, err := cmd.CombinedOutput(); err != nil {
			if _, statErr := os.Stat(path); os.IsNotExist(statErr) {
				return map[string]any{"removed": false}, nil
			}
			return nil, fmt.Errorf("git worktree remove: %s", strings.TrimSpace(string(out)))
		}
		return map[string]any{"removed": true}, nil
	}
	branch := "lane/" + lane
	if _, err := os.Stat(path); err == nil {
		return map[string]any{"path": path, "branch": branch, "created": false}, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return nil, err
	}
	base := baseRef
	if base == "" {
		base = "HEAD"
	}
	cmd := exec.Command("git", "-C", repo, "worktree", "add", "-b", branch, path, base)
	if out, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("git worktree add: %s", strings.TrimSpace(string(out)))
	}
	return map[string]any{"path": path, "branch": branch, "created": true}, nil
}
