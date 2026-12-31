package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// apiClient is a bearer-token JSON client for one API host. Errors never contain the token.
type apiClient struct {
	name, base, token string
	http              *http.Client
}

func newAPIClient(name, base, token string) *apiClient {
	return &apiClient{name: name, base: base, token: token, http: &http.Client{
		Timeout: 30 * time.Second,
		// Neither API redirects; following one could carry the token to another host.
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("unexpected redirect") },
	}}
}

type apiError struct {
	Status  int
	Message string
}

func (e *apiError) Error() string { return e.Message }

func statusOf(err error) int {
	var e *apiError
	if errors.As(err, &e) {
		return e.Status
	}
	return 0
}

func (c *apiClient) call(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, body)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("%s: %w", c.name, err)
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 16<<20))
	if err != nil {
		return fmt.Errorf("%s: %w", c.name, err)
	}
	if res.StatusCode >= 300 {
		// Cloudflare: {errors:[{code,message}]}. DigitalOcean: {id,message}.
		var e struct {
			Message string
			Errors  []struct{ Message string }
		}
		_ = json.Unmarshal(raw, &e)
		why := []string{}
		if e.Message != "" {
			why = append(why, e.Message)
		}
		for _, x := range e.Errors {
			why = append(why, x.Message)
		}
		p, _, _ := strings.Cut(path, "?")
		return &apiError{res.StatusCode, fmt.Sprintf("%s %s %s: HTTP %d %s", c.name, method, p, res.StatusCode, strings.Join(why, "; "))}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s: unreadable answer: %w", c.name, err)
	}
	return nil
}
