package main

import (
	"context"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strings"
)

type digitalocean struct{ *apiClient }

type doCluster struct {
	ID, Name, Endpoint string
	Region             string
	VPC                string `json:"vpc_uuid"`
	Firewall           *struct {
		Enabled bool     `json:"enabled"`
		Allowed []string `json:"allowed_addresses"`
	} `json:"control_plane_firewall"`
}

// clusterByEndpoint finds the DigitalOcean cluster the kubeconfig talks to, by its API address:
// never by name, so a wrong kubeconfig cannot open another cluster's firewall.
func (d digitalocean) clusterByEndpoint(ctx context.Context, server string) (*doCluster, error) {
	want, err := url.Parse(server)
	if err != nil {
		return nil, err
	}
	for page := 1; ; page++ {
		var r struct {
			Clusters []doCluster `json:"kubernetes_clusters"`
			Links    struct{ Pages struct{ Next string } }
		}
		if err := d.call(ctx, "GET", fmt.Sprintf("/v2/kubernetes/clusters?per_page=100&page=%d", page), nil, &r); err != nil {
			return nil, err
		}
		for _, c := range r.Clusters {
			if u, err := url.Parse(c.Endpoint); err == nil && u.Host != "" && u.Hostname() == want.Hostname() {
				return &c, nil
			}
		}
		if r.Links.Pages.Next == "" {
			return nil, fmt.Errorf("no DigitalOcean cluster of this token has the API address %s", want.Hostname())
		}
	}
}

func (d digitalocean) cluster(ctx context.Context, id string) (*doCluster, error) {
	var r struct {
		Cluster doCluster `json:"kubernetes_cluster"`
	}
	err := d.call(ctx, "GET", "/v2/kubernetes/clusters/"+url.PathEscape(id), nil, &r)
	return &r.Cluster, err
}

// natIPs lists the public addresses of the active NAT gateways in the cluster's VPC. Isolated
// nodes reach the Kubernetes API from there, so without it on the list they go NotReady.
func (d digitalocean) natIPs(ctx context.Context, vpc string) ([]string, error) {
	var ips []string
	for page := 1; ; page++ {
		var r struct {
			Gateways []struct {
				State string
				VPCs  []struct {
					VPC string `json:"vpc_uuid"`
				}
				Egresses struct {
					Public []struct{ IPv4 string } `json:"public_gateways"`
				}
			} `json:"vpc_nat_gateways"`
			Links struct{ Pages struct{ Next string } }
		}
		if err := d.call(ctx, "GET", fmt.Sprintf("/v2/vpc_nat_gateways?per_page=100&page=%d", page), nil, &r); err != nil {
			return nil, err
		}
		for _, g := range r.Gateways {
			if g.State != "ACTIVE" {
				continue
			}
			for _, v := range g.VPCs {
				if v.VPC != vpc {
					continue
				}
				for _, p := range g.Egresses.Public {
					if p.IPv4 != "" {
						ips = append(ips, p.IPv4)
					}
				}
			}
		}
		if r.Links.Pages.Next == "" {
			return ips, nil
		}
	}
}

// missingFrom returns the /32 of every ip that no entry of allowed covers.
func missingFrom(allowed, ips []string) ([]string, error) {
	var missing []string
	for _, s := range ips {
		ip, err := netip.ParseAddr(s)
		if err != nil || !ip.Is4() || ip.IsPrivate() || !ip.IsGlobalUnicast() {
			return nil, fmt.Errorf("%q is not a public IPv4 address", s)
		}
		covered := slices.ContainsFunc(allowed, func(a string) bool {
			if !strings.Contains(a, "/") {
				a += "/32"
			}
			p, err := netip.ParsePrefix(a)
			return err == nil && p.Contains(ip)
		})
		if e := s + "/32"; !covered && !slices.Contains(missing, e) {
			missing = append(missing, e)
		}
	}
	return missing, nil
}

// allow adds entries to the firewall list, keeping what is there. DigitalOcean replaces the
// whole list on every write, so the list is read again right before it.
func (d digitalocean) allow(ctx context.Context, id string, add []string) error {
	c, err := d.cluster(ctx, id)
	if err != nil {
		return err
	}
	if c.Firewall == nil || !c.Firewall.Enabled {
		return fmt.Errorf("the control-plane firewall was turned off meanwhile; nothing changed")
	}
	list := slices.Clone(c.Firewall.Allowed)
	for _, a := range add {
		if !slices.Contains(list, a) {
			list = append(list, a)
		}
	}
	return d.call(ctx, "PUT", "/v2/kubernetes/clusters/"+url.PathEscape(id), map[string]any{
		"name":                   c.Name,
		"control_plane_firewall": map[string]any{"enabled": true, "allowed_addresses": list},
	}, nil)
}
