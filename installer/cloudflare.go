package main

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

type cloudflare struct{ *apiClient }

type zone struct {
	ID, Name string
	Account  struct{ ID, Name string }
}

type accessApp struct {
	ID, Name, Type, Domain string
	Destinations           []struct{ Type, URI string }
}

// cfList reads every page.
func cfList[T any](ctx context.Context, c cloudflare, path string) ([]T, error) {
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	var all []T
	for page := 1; page <= 100; page++ {
		var r struct {
			Result     []T
			ResultInfo struct {
				TotalPages int `json:"total_pages"`
			} `json:"result_info"`
		}
		if err := c.call(ctx, "GET", fmt.Sprintf("%s%sper_page=50&page=%d", path, sep, page), nil, &r); err != nil {
			return nil, err
		}
		all = append(all, r.Result...)
		if page >= r.ResultInfo.TotalPages {
			return all, nil
		}
	}
	return nil, fmt.Errorf("Cloudflare: more than 100 pages at %s", path)
}

var hostRE = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$`)

// zoneFor returns the longest zone the hostname belongs to.
func zoneFor(host string, zones []zone) *zone {
	var best *zone
	for i, z := range zones {
		if (host == z.Name || strings.HasSuffix(host, "."+z.Name)) && (best == nil || len(z.Name) > len(best.Name)) {
			best = &zones[i]
		}
	}
	return best
}

func (c cloudflare) tunnelExists(ctx context.Context, account, name string) (bool, error) {
	list, err := cfList[struct{ Name string }](ctx, c, "/accounts/"+account+"/cfd_tunnel?is_deleted=false&name="+url.QueryEscape(name))
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(list, func(t struct{ Name string }) bool { return t.Name == name }), nil
}

func (c cloudflare) accessApps(ctx context.Context, account string) ([]accessApp, error) {
	return cfList[accessApp](ctx, c, "/accounts/"+account+"/access/apps")
}

// coveringApp finds the self-hosted Access application that already covers every path of host:
// one for exactly this hostname, else one for a wildcard above it.
func coveringApp(host string, apps []accessApp) *accessApp {
	var wild *accessApp
	for i, a := range apps {
		if a.Type != "self_hosted" {
			continue
		}
		uris := []string{a.Domain}
		for _, d := range a.Destinations {
			if d.Type == "" || d.Type == "public" {
				uris = append(uris, d.URI)
			}
		}
		for _, u := range uris {
			u = strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(u), "/*"), "/")
			if u == host {
				return &apps[i]
			}
			if _, parent, _ := strings.Cut(host, "."); u == "*."+parent {
				wild = &apps[i]
			}
		}
	}
	return wild
}

var emailRE = regexp.MustCompile(`^[^@\s,]+@([a-z0-9-]+\.)+[a-z]{2,63}$`)
var domainRE = regexp.MustCompile(`^@([a-z0-9-]+\.)+[a-z]{2,63}$`)

// parseAllow turns "a@x.com, @y.com" into Access include rules (a person; everyone at a domain).
func parseAllow(s string) ([]map[string]any, error) {
	var rules []map[string]any
	for _, f := range strings.FieldsFunc(strings.ToLower(s), func(r rune) bool { return r == ',' || r == ' ' || r == ';' }) {
		switch {
		case emailRE.MatchString(f):
			rules = append(rules, map[string]any{"email": map[string]string{"email": f}})
		case domainRE.MatchString(f):
			rules = append(rules, map[string]any{"email_domain": map[string]string{"domain": f[1:]}})
		default:
			return nil, fmt.Errorf("%q is neither an email address nor @domain", f)
		}
	}
	if len(rules) == 0 {
		return nil, fmt.Errorf("enter at least one email address or @domain")
	}
	return rules, nil
}

func (c cloudflare) createAccessApp(ctx context.Context, account, host string, include []map[string]any) error {
	return c.call(ctx, "POST", "/accounts/"+account+"/access/apps", map[string]any{
		"type":             "self_hosted",
		"name":             "Headlamp " + host,
		"domain":           host,
		"destinations":     []map[string]string{{"type": "public", "uri": host}},
		"session_duration": "24h",
		"policies": []map[string]any{{
			"name": "Allowed people", "decision": "allow", "precedence": 1, "include": include,
		}},
	}, nil)
}
