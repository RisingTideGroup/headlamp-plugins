package main

import (
	"slices"
	"testing"
)

func TestMissingFrom(t *testing.T) {
	got, err := missingFrom([]string{"203.0.113.7", "198.51.100.0/24"}, []string{"203.0.113.7", "198.51.100.9", "192.0.2.4", "192.0.2.4"})
	if err != nil || !slices.Equal(got, []string{"192.0.2.4/32"}) {
		t.Fatal(got, err)
	}
	for _, bad := range []string{"10.0.0.1", "2001:db8::1", "x", ""} {
		if _, err := missingFrom(nil, []string{bad}); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestZoneFor(t *testing.T) {
	zones := []zone{{ID: "1", Name: "example.com"}, {ID: "2", Name: "sub.example.com"}}
	for host, want := range map[string]string{"a.example.com": "1", "a.sub.example.com": "2", "example.com": "1"} {
		if z := zoneFor(host, zones); z == nil || z.ID != want {
			t.Errorf("%s: %v", host, z)
		}
	}
	if z := zoneFor("badexample.com", zones); z != nil {
		t.Error("suffix without a dot matched")
	}
}

func TestParseAllow(t *testing.T) {
	if r, err := parseAllow("A@x.com, @y.com"); err != nil || len(r) != 2 {
		t.Fatal(r, err)
	}
	for _, bad := range []string{"", "x.com", "a@", "*", "@"} {
		if _, err := parseAllow(bad); err == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}

func TestCoveringApp(t *testing.T) {
	app := func(typ, domain string) accessApp { return accessApp{Name: domain, Type: typ, Domain: domain} }
	for _, c := range []struct {
		apps []accessApp
		want string
	}{
		{[]accessApp{app("self_hosted", "*.example.com"), app("self_hosted", "h.example.com")}, "h.example.com"},
		{[]accessApp{app("self_hosted", "*.example.com")}, "*.example.com"},
		{[]accessApp{app("self_hosted", "h.example.com/admin")}, ""}, // one path only: not covered
		{[]accessApp{app("bookmark", "h.example.com")}, ""},
		{[]accessApp{app("self_hosted", "other.example.com")}, ""},
	} {
		got := ""
		if a := coveringApp("h.example.com", c.apps); a != nil {
			got = a.Name
		}
		if got != c.want {
			t.Errorf("%v: got %q, want %q", c.apps, got, c.want)
		}
	}
}

func TestClassify(t *testing.T) {
	for _, c := range []struct {
		status int
		loc    string
		want   probeResult
	}{
		{302, "https://team.cloudflareaccess.com/cdn-cgi/access/login/h", probeLogin},
		{302, "https://evilcloudflareaccess.com/", probeOpen},
		{302, "/login", probeOpen},
		{200, "", probeOpen},
		{404, "", probeDown},
		{530, "", probeDown},
	} {
		if got := classify(c.status, c.loc); got != c.want {
			t.Errorf("%d %s: got %d", c.status, c.loc, got)
		}
	}
}
