package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

func filesystem(method string, p json.RawMessage) (any, error) {
	m := params(p)
	path := rootPath(m, "path")
	switch method {
	case "fs.write":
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
		return map[string]any{"path": path, "bytes": n}, nil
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
		content := ""
		if off <= len(lines) {
			content = strings.Join(lines[off-1:end], "\n")
		}
		truncated := len(content) > 50000 || end < len(lines)
		if len(content) > 50000 {
			content = content[:50000]
		}
		return map[string]any{"path": path, "content": content, "totalLines": len(lines),
			"fromLine": off, "toLine": end, "truncated": truncated}, nil
	case "fs.edit":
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
		if err = os.WriteFile(path, []byte(s), 0644); err != nil {
			return nil, err
		}
		return map[string]any{"path": path, "editsApplied": len(edits)}, nil
	case "fs.grep":
		args := []string{"--no-heading", "--line-number", "--color", "never", str(m, "pattern")}
		target := str(m, "path")
		if target != "" {
			args = append(args, rootPath(m, "path"))
		}
		cmd := exec.Command("rg", args...)
		cmd.Dir = rootPath(m, "cwd")
		out, err := cmd.Output()
		if err != nil {
			return "", nil
		}
		return strings.TrimSuffix(string(out), "\n"), nil
	case "fs.find":
		base := path
		if str(m, "path") == "" {
			base = rootPath(m, "cwd")
		}
		var out []string
		err := filepath.Walk(base, func(p string, info os.FileInfo, err error) error {
			if err == nil && !info.IsDir() {
				rel, _ := filepath.Rel(base, p)
				glob := str(m, "glob")
				baseMatch, _ := filepath.Match(glob, filepath.Base(rel))
				pathMatch, _ := filepath.Match(glob, rel)
				if baseMatch || pathMatch {
					out = append(out, rel)
				}
			}
			return err
		})
		return strings.Join(out, "\n"), err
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
