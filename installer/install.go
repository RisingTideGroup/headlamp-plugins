package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/rest"

	"github.com/RisingTideGroup/headlamp-plugins/deploy"
)

type options struct {
	kubeconfig, context, hostname, allow, tunnel string
	takeOver                                     bool
}

type target struct {
	context, cluster string
	config           *rest.Config
}

// endpoints are the outside services; tests replace them.
type endpoints struct {
	cloudflare, digitalocean string
	publicIP                 func(context.Context) (string, error)
	// probe asks for the public URL and reports what answered.
	probe func(ctx context.Context, host string) probeResult
}

type probeResult int

const (
	probeDown probeResult = iota // no answer yet, or a Cloudflare error page
	probeLogin
	probeOpen // Headlamp answered without a login
)

var realEndpoints = endpoints{
	cloudflare:   "https://api.cloudflare.com/client/v4",
	digitalocean: "https://api.digitalocean.com",
	publicIP:     publicIPv4,
	probe:        probe,
}

const headlampService = "http://headlamp.headlamp.svc.cluster.local:4466"

var tunnelRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)

func install(ctx context.Context, u *ui, o options, t target, ep endpoints) error {
	u.say("\nCluster:  %s\nContext:  %s\nAddress:  %s", t.cluster, t.context, t.config.Host)
	if err := u.confirm("Is this the cluster to install on?"); err != nil {
		return err
	}
	k, err := newKube(t.config)
	if err != nil {
		return err
	}

	if err := openFirewall(ctx, u, t, ep); err != nil {
		return err
	}
	u.say("\nConnecting to the cluster ...")
	var last error
	if poll(ctx, reachLimit, func() (bool, error) { _, last = k.disco.ServerVersion(); return last == nil, nil }) != nil {
		return fmt.Errorf("cannot reach the cluster (is your address on its firewall list?): %w", last)
	}
	if err := checkCluster(ctx, u, k, o); err != nil {
		return err
	}

	p, err := planPublish(ctx, u, k, o, t, ep)
	if err != nil {
		return err
	}
	u.say("\nThis will install Headlamp, the Cloudflare Tunnel and Keel on %s.", t.context)
	if p != nil {
		u.say("  Account: %s\n  Tunnel:  %s\n  URL:     https://%s", p.zone.Account.Name, p.tunnel, p.host)
		if p.covered != nil {
			u.say("  Login:   Access application %q already covers it; its rules stay as they are", p.covered.Name)
		} else {
			u.say("  Login:   new Access application, for %s", p.allow)
		}
	}
	if err := u.confirm("Go ahead?"); err != nil {
		return err
	}

	u.say("\nInstalling ...")
	objs, err := parseBundle(deploy.InstallYAML)
	if err != nil {
		return err
	}
	if err := k.apply(ctx, objs); err != nil {
		return err
	}
	if err := ensureKeelPassword(ctx, u, k); err != nil {
		return err
	}
	if p == nil {
		// Without a tunnel token cloudflared waits; that is expected here.
		ws := slices.DeleteFunc(slices.Clone(workloads), func(w workload) bool { return w.name == "cloudflared" })
		if err := k.waitRollouts(ctx, rolloutLimit, ws); err != nil {
			return err
		}
		u.say("\nInstalled. To open Headlamp: kubectl -n headlamp port-forward svc/headlamp 4466")
		return nil
	}
	if err := p.publish(ctx, u, k, ep); err != nil {
		return err
	}
	u.say("Waiting for every workload ...")
	if err := k.waitRollouts(ctx, rolloutLimit, workloads); err != nil {
		return fmt.Errorf("https://%s is up, but %w", p.host, err)
	}
	u.say("\nDone: https://%s\nSign in to Cloudflare Access, then to Headlamp with a Kubernetes token.", p.host)
	return nil
}

var reachLimit, rolloutLimit, urlLimit, settle = 5 * time.Minute, 5 * time.Minute, 5 * time.Minute, 10 * time.Second

// openFirewall adds this computer and the cluster's NAT gateway to the control-plane firewall.
func openFirewall(ctx context.Context, u *ui, t target, ep endpoints) error {
	u.say("\nIf the cluster has a DigitalOcean control-plane firewall, a DigitalOcean token lets me add\nyour address and its NAT gateway. Needs kubernetes read and update, nat_gateway read. Used once.")
	token, err := u.askSecret("DigitalOcean token, empty to skip", "DIGITALOCEAN_ACCESS_TOKEN", false)
	if err != nil || token == "" {
		return err
	}
	do := digitalocean{newAPIClient("DigitalOcean", ep.digitalocean, token)}
	c, err := do.clusterByEndpoint(ctx, t.config.Host)
	if err != nil {
		return err
	}
	if c.Firewall == nil || !c.Firewall.Enabled {
		u.say("%s has no control-plane firewall turned on; nothing to add.", c.Name)
		return nil
	}
	ips, err := do.natIPs(ctx, c.VPC)
	if err != nil {
		return err
	}
	if len(ips) == 0 {
		u.say("No active NAT gateway found in the cluster's VPC.")
	}
	me, err := ep.publicIP(ctx)
	if err != nil {
		return fmt.Errorf("cannot tell this computer's public IPv4 address: %w", err)
	}
	add, err := missingFrom(c.Firewall.Allowed, append(ips, me))
	if err != nil {
		return err
	}
	u.say("%s (%s) allows now: %s\n  This computer: %s\n  NAT gateway:   %s", c.Name, c.Region, orNone(c.Firewall.Allowed), me, orNone(ips))
	if len(add) == 0 {
		u.say("Both are already allowed.")
		return nil
	}
	if err := u.confirm("Add " + strings.Join(add, ", ") + " and keep the rest?"); err != nil {
		return err
	}
	if err := do.allow(ctx, c.ID, add); err != nil {
		return err
	}
	u.say("Added. DigitalOcean can take a few minutes to apply it.")
	return nil
}

func orNone(s []string) string {
	if len(s) == 0 {
		return "none"
	}
	return strings.Join(s, ", ")
}

func checkCluster(ctx context.Context, u *ui, k *kube, o options) error {
	review := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "authorization.k8s.io/v1", "kind": "SelfSubjectAccessReview",
		"spec": map[string]any{"resourceAttributes": map[string]any{"verb": "*", "group": "*", "resource": "*"}},
	}}
	r, err := k.dyn.Resource(schema.GroupVersionResource{Group: "authorization.k8s.io", Version: "v1", Resource: "selfsubjectaccessreviews"}).
		Create(ctx, review, metav1.CreateOptions{})
	if err != nil {
		return err
	}
	if ok, _, _ := unstructured.NestedBool(r.Object, "status", "allowed"); !ok {
		return errors.New("this kubeconfig is not a cluster admin")
	}
	if _, err := k.dyn.Resource(crds).Get(ctx, "ciliumnetworkpolicies.cilium.io", metav1.GetOptions{}); err != nil {
		if apierrors.IsNotFound(err) {
			return errors.New("the cluster does not run Cilium, which the network policies need")
		}
		return err
	}
	list, err := k.dyn.Resource(nodes).List(ctx, metav1.ListOptions{})
	if err != nil {
		return err
	}
	ready := 0
	for _, n := range list.Items {
		if condition(&n, "Ready") == "True" {
			ready++
		}
	}
	u.say("Connected: %d of %d nodes ready.", ready, len(list.Items))
	if ready == 0 {
		return errors.New("no node is ready")
	}
	old, err := k.unmanaged(ctx)
	if err != nil {
		return err
	}
	if len(old) > 0 && !o.takeOver {
		return fmt.Errorf("already installed another way: %s. To update it to this version, run again with -update-existing", strings.Join(old, ", "))
	}
	return nil
}

func ensureKeelPassword(ctx context.Context, u *ui, k *kube) error {
	d, err := k.data(ctx, secrets, "keel", "keel-auth")
	if err != nil || d["BASIC_AUTH_PASSWORD"] != "" {
		return err
	}
	u.say("Generated Keel's webhook password (Secret keel-auth in namespace keel).")
	return k.merge(ctx, secrets, "keel", "keel-auth", map[string]any{"stringData": map[string]string{
		"BASIC_AUTH_USER": "keel", "BASIC_AUTH_PASSWORD": rand.Text() + rand.Text(),
	}})
}

// publication is everything known, and checked, before anything is installed.
type publication struct {
	host, tunnel, token, allow string
	zone                       zone
	access                     cloudflare
	covered                    *accessApp
	include                    []map[string]any
}

func planPublish(ctx context.Context, u *ui, k *kube, o options, t target, ep endpoints) (*publication, error) {
	host, err := u.ask(`Hostname for Headlamp ("none" to skip)`, strings.ToLower(o.hostname), "", "-hostname", func(s string) error {
		if s != "none" && !hostRE.MatchString(s) {
			return errors.New("enter a full hostname such as headlamp.example.com, in lower case")
		}
		return nil
	})
	if err != nil || host == "none" {
		return nil, err
	}
	p := &publication{host: host}
	u.say("\nThe Cloudflare API token stays in the cluster, for the tunnel manager. Permissions:\n  Account: Cloudflare Tunnel Edit.  Zone: Zone Read, DNS Edit.")
	if p.token, err = u.askSecret("Cloudflare API token", "CLOUDFLARE_API_TOKEN", true); err != nil {
		return nil, err
	}
	cf := cloudflare{newAPIClient("Cloudflare", ep.cloudflare, p.token)}
	zones, err := cfList[zone](ctx, cf, "/zones")
	if err != nil {
		return nil, err
	}
	z := zoneFor(host, zones)
	if z == nil {
		return nil, fmt.Errorf("this token sees no Cloudflare zone for %s", host)
	}
	p.zone = *z
	if strings.Count(strings.TrimSuffix(host, z.Name), ".") > 1 {
		u.say("Note: %s is more than one level below %s. Cloudflare's free certificate covers one level only.", host, z.Name)
	}

	// The tunnel: what the cluster already uses, else a new name nobody has.
	set, err := k.data(ctx, configMaps, tunnelNS, "cloudflare-tunnel-settings")
	if err != nil {
		return nil, err
	}
	if a := set["CLOUDFLARE_ACCOUNT_ID"]; a != "" && a != z.Account.ID {
		return nil, fmt.Errorf("the cluster's tunnel is in another Cloudflare account than %s", z.Name)
	}
	if have := set["TUNNEL_ID"] + set["TUNNEL_NAME"]; have != "" {
		p.tunnel = have + " (already set up)"
		if _, err := cf.tunnelExists(ctx, z.Account.ID, "x"); err != nil {
			return nil, err
		}
	} else if p.tunnel, err = u.ask("Name for the new tunnel", o.tunnel, t.cluster, "-tunnel", func(s string) error {
		if !tunnelRE.MatchString(s) {
			return errors.New("letters, digits, . _ - only, at most 63")
		}
		taken, err := cf.tunnelExists(ctx, z.Account.ID, s)
		if err == nil && taken {
			err = fmt.Errorf("a tunnel named %q exists already; two clusters must not share one", s)
		}
		return err
	}); err != nil {
		return nil, err
	}
	if err := checkRoute(ctx, k, host); err != nil {
		return nil, err
	}

	// The login. Reading the applications also shows whether the token may manage them.
	p.access = cf
	apps, err := cf.accessApps(ctx, z.Account.ID)
	if s := statusOf(err); s == http.StatusForbidden || s == http.StatusUnauthorized {
		u.say("\nThat token may not manage Cloudflare Access. A second one is used once and not stored.\n  Account: Access: Apps and Policies Edit.")
		token, err2 := u.askSecret("Cloudflare Access token", "CLOUDFLARE_ACCESS_TOKEN", true)
		if err2 != nil {
			return nil, err2
		}
		p.access = cloudflare{newAPIClient("Cloudflare", ep.cloudflare, token)}
		apps, err = p.access.accessApps(ctx, z.Account.ID)
	}
	if err != nil {
		return nil, err
	}
	if p.covered = coveringApp(host, apps); p.covered != nil {
		return p, nil
	}
	p.allow, err = u.ask("Who may open it (emails, or @domain for everyone there)", o.allow, "", "-allow", func(s string) (err error) {
		p.include, err = parseAllow(s)
		return err
	})
	return p, err
}

// checkRoute refuses a hostname the cluster already routes to something else.
func checkRoute(ctx context.Context, k *kube, host string) error {
	list, err := k.dyn.Resource(routes).Namespace(tunnelNS).List(ctx, metav1.ListOptions{})
	if apierrors.IsNotFound(err) {
		return nil // the CRD is not installed yet
	}
	if err != nil {
		return err
	}
	for _, r := range list.Items {
		h, _, _ := unstructured.NestedString(r.Object, "spec", "hostname")
		s, _, _ := unstructured.NestedString(r.Object, "spec", "service")
		if h == host && (s != headlampService || r.GetName() != routeName(host)) {
			return fmt.Errorf("%s is already published by TunnelRoute %q", host, r.GetName())
		}
	}
	return nil
}

func routeName(host string) string {
	n := strings.ReplaceAll(host, ".", "-")
	if len(n) > 60 {
		n = strings.TrimRight(n[:60], "-")
	}
	return n
}

// publish puts the login in place first, then the hostname, then checks from outside that the
// login really stands in front. If Headlamp answers without one, the hostname is withdrawn.
func (p *publication) publish(ctx context.Context, u *ui, k *kube, ep endpoints) error {
	if p.covered == nil {
		u.say("Creating the Cloudflare Access login ...")
		if err := p.access.createAccessApp(ctx, p.zone.Account.ID, p.host, p.include); err != nil {
			return fmt.Errorf("%w\nHeadlamp is installed but not published. If Zero Trust was never set up on this account, open it once at https://one.dash.cloudflare.com, then run this again", err)
		}
		if err := sleep(ctx, settle); err != nil {
			return err
		}
	}
	if err := k.merge(ctx, secrets, tunnelNS, "cloudflare-api", map[string]any{"stringData": map[string]string{"CLOUDFLARE_API_TOKEN": p.token}}); err != nil {
		return err
	}
	if !strings.HasSuffix(p.tunnel, " (already set up)") {
		if err := k.merge(ctx, configMaps, tunnelNS, "cloudflare-tunnel-settings", map[string]any{"data": map[string]string{
			"CLOUDFLARE_ACCOUNT_ID": p.zone.Account.ID, "TUNNEL_NAME": p.tunnel,
		}}); err != nil {
			return err
		}
	}
	rc := k.dyn.Resource(routes).Namespace(tunnelNS)
	name := routeName(p.host)
	if _, err := rc.Apply(ctx, name, &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "tunnel.risingtidegroup.github.io/v1alpha1", "kind": "TunnelRoute",
		"metadata": map[string]any{"name": name, "namespace": tunnelNS},
		"spec":     map[string]any{"hostname": p.host, "service": headlampService},
	}}, metav1.ApplyOptions{FieldManager: fieldManager, Force: true}); err != nil {
		return err
	}

	u.say("Waiting for the tunnel and DNS ...")
	why := "the tunnel manager has not answered yet"
	if err := poll(ctx, rolloutLimit, func() (bool, error) {
		r, err := rc.Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			why = err.Error()
			return false, nil
		}
		state, _, _ := unstructured.NestedString(r.Object, "status", "state")
		msg, _, _ := unstructured.NestedString(r.Object, "status", "message")
		switch state {
		case "Ready":
			return true, nil
		case "Conflict":
			return false, errors.New(msg)
		case "Invalid":
			why = msg
		default:
			if e := k.managerError(ctx); e != "" {
				why = e
			} else if ok, reason := k.rolledOut(ctx, workload{tunnelNS, "cloudflare-tunnel-manager"}); !ok {
				why = "cloudflare-tunnel-manager: " + reason
			}
		}
		return false, nil
	}); errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("%s was not published: %s", p.host, why)
	} else if err != nil {
		return fmt.Errorf("%s was not published: %w", p.host, err)
	}

	u.say("Waiting for https://%s ...", p.host)
	open := 0
	err := poll(ctx, urlLimit, func() (bool, error) {
		switch ep.probe(ctx, p.host) {
		case probeLogin:
			return true, nil
		case probeOpen:
			// A new Access application can take a moment to reach every Cloudflare location.
			if open++; open >= 4 {
				return false, errOpen
			}
		}
		return false, nil
	})
	if errors.Is(err, errOpen) {
		if derr := rc.Delete(context.WithoutCancel(ctx), name, metav1.DeleteOptions{}); derr != nil {
			return fmt.Errorf("https://%s answers WITHOUT a login and could not be withdrawn: %w. Remove it now: kubectl -n %s delete tunnelroute %s", p.host, derr, tunnelNS, name)
		}
		return fmt.Errorf("https://%s answered without a login, so it was withdrawn again. Check its Access application in Cloudflare", p.host)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		_, reason := k.rolledOut(ctx, workload{tunnelNS, "cloudflared"})
		return fmt.Errorf("https://%s is published but does not answer yet (cloudflared: %s). DNS on this computer can lag; try the URL in a few minutes", p.host, orOK(reason))
	}
	return err
}

var errOpen = errors.New("open")

func orOK(s string) string {
	if s == "" {
		return "running"
	}
	return s
}

func sleep(ctx context.Context, d time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(d):
		return nil
	}
}

func probe(ctx context.Context, host string) probeResult {
	c := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, "GET", "https://"+host+"/", nil)
	if err != nil {
		return probeDown
	}
	res, err := c.Do(req)
	if err != nil {
		return probeDown
	}
	res.Body.Close()
	return classify(res.StatusCode, res.Header.Get("Location"))
}

func classify(status int, location string) probeResult {
	if status >= 300 && status < 400 {
		if req, err := http.NewRequest("GET", location, nil); err == nil && strings.HasSuffix(req.URL.Hostname(), ".cloudflareaccess.com") {
			return probeLogin
		}
	}
	if status < 400 {
		return probeOpen
	}
	return probeDown
}

// publicIPv4 asks Cloudflare over IPv4 which address this computer has.
func publicIPv4(ctx context.Context) (string, error) {
	d := net.Dialer{Timeout: 10 * time.Second}
	c := http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) { return d.DialContext(ctx, "tcp4", addr) },
	}}
	req, err := http.NewRequestWithContext(ctx, "GET", "https://www.cloudflare.com/cdn-cgi/trace", nil)
	if err != nil {
		return "", err
	}
	res, err := c.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 4096))
	if err != nil {
		return "", err
	}
	for _, l := range strings.Split(string(b), "\n") {
		if ip, ok := strings.CutPrefix(l, "ip="); ok {
			return strings.TrimSpace(ip), nil
		}
	}
	return "", errors.New("no address in the answer")
}
