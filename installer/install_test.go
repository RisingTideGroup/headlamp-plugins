package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
)

// startAPI runs a real etcd and kube-apiserver (KUBEBUILDER_ASSETS). There are no controllers
// or nodes: the test plays kubelet and tunnel manager by writing the statuses.
func startAPI(t *testing.T) *rest.Config {
	assets := os.Getenv("KUBEBUILDER_ASSETS")
	if assets == "" {
		t.Skip("KUBEBUILDER_ASSETS is not set")
	}
	dir := t.TempDir()
	port := func() string {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer l.Close()
		return fmt.Sprint(l.Addr().(*net.TCPAddr).Port)
	}
	run := func(name string, args ...string) {
		log, _ := os.Create(filepath.Join(dir, name+".log"))
		c := exec.Command(filepath.Join(assets, name), args...)
		c.Stdout, c.Stderr = log, log
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = c.Process.Kill()
			_ = c.Wait()
			if t.Failed() {
				b, _ := os.ReadFile(log.Name())
				t.Logf("%s: %s", name, b[max(0, len(b)-1500):])
			}
		})
	}
	etcd, peer, api := "http://127.0.0.1:"+port(), "http://127.0.0.1:"+port(), port()
	run("etcd", "--data-dir", dir+"/etcd", "--listen-client-urls", etcd, "--advertise-client-urls", etcd,
		"--listen-peer-urls", peer, "--initial-advertise-peer-urls", peer, "--initial-cluster", "default="+peer, "--unsafe-no-fsync")
	if out, err := exec.Command("openssl", "genrsa", "-out", dir+"/sa.key", "2048").CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	if err := os.WriteFile(dir+"/tokens.csv", []byte("admin-token,admin,1,system:masters\nviewer-token,viewer,2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	run("kube-apiserver", "--etcd-servers", etcd, "--secure-port", api, "--bind-address", "127.0.0.1", "--cert-dir", dir+"/certs",
		"--service-account-key-file", dir+"/sa.key", "--service-account-signing-key-file", dir+"/sa.key", "--service-account-issuer", "https://test",
		"--token-auth-file", dir+"/tokens.csv", "--authorization-mode", "RBAC", "--service-cluster-ip-range", "10.96.0.0/16",
		"--disable-admission-plugins", "ServiceAccount")
	return &rest.Config{Host: "https://127.0.0.1:" + api, BearerToken: "admin-token", TLSClientConfig: rest.TLSClientConfig{Insecure: true}}
}

type call struct{ method, path, auth, body string }

// fakeCloud answers for Cloudflare and DigitalOcean and records what was asked.
type fakeCloud struct {
	sync.Mutex
	*httptest.Server
	calls   []call
	server  string // the cluster's API address
	allowed []string
}

func newCloud(t *testing.T, server string) *fakeCloud {
	f := &fakeCloud{server: server, allowed: []string{"192.0.2.50/32"}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		f.Lock()
		defer f.Unlock()
		auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		f.calls = append(f.calls, call{r.Method, r.URL.Path, auth, string(b)})
		cluster := map[string]any{"id": "c1", "name": "test", "region": "nyc1", "vpc_uuid": "v1", "endpoint": f.server,
			"control_plane_firewall": map[string]any{"enabled": true, "allowed_addresses": f.allowed}}
		var out any
		switch k := r.Method + " " + r.URL.Path; {
		case k == "GET /v2/kubernetes/clusters":
			other := map[string]any{"id": "c0", "name": "client", "endpoint": "https://other.example.com"}
			out = map[string]any{"kubernetes_clusters": []any{other, cluster}}
		case k == "GET /v2/kubernetes/clusters/c1":
			out = map[string]any{"kubernetes_cluster": cluster}
		case k == "PUT /v2/kubernetes/clusters/c1":
			var in struct {
				FW struct {
					Allowed []string `json:"allowed_addresses"`
				} `json:"control_plane_firewall"`
			}
			_ = json.Unmarshal(b, &in)
			f.allowed = in.FW.Allowed
			out = map[string]any{}
		case k == "GET /v2/vpc_nat_gateways":
			gw := func(vpc, ip string) any {
				return map[string]any{"state": "ACTIVE", "vpcs": []any{map[string]any{"vpc_uuid": vpc}},
					"egresses": map[string]any{"public_gateways": []any{map[string]any{"ipv4": ip}}}}
			}
			out = map[string]any{"vpc_nat_gateways": []any{gw("v1", "192.0.2.10"), gw("v2", "192.0.2.99")}}
		case k == "GET /zones":
			out = map[string]any{"result": []any{map[string]any{"id": "z1", "name": "example.com", "account": map[string]any{"id": "acct", "name": "Acme"}}}}
		case k == "GET /accounts/acct/cfd_tunnel":
			list := []any{}
			if r.URL.Query().Get("name") == "taken" {
				list = append(list, map[string]any{"name": "taken"})
			}
			out = map[string]any{"result": list}
		case strings.HasSuffix(k, "/accounts/acct/access/apps") && auth != "access-token":
			w.WriteHeader(http.StatusForbidden)
			out = map[string]any{"errors": []any{map[string]any{"message": "Authentication error"}}}
		case strings.HasSuffix(k, "/accounts/acct/access/apps"):
			out = map[string]any{"result": []any{}}
		default:
			w.WriteHeader(http.StatusNotFound)
			out = map[string]any{"message": "no such path"}
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeCloud) find(method, path string) []call {
	f.Lock()
	defer f.Unlock()
	var out []call
	for _, c := range f.calls {
		if c.method == method && c.path == path {
			out = append(out, c)
		}
	}
	return out
}

// operate plays the cluster's controllers: every Deployment becomes available, every
// TunnelRoute Ready once the settings and the token are there.
func operate(ctx context.Context, k *kube) {
	patch := func(r interface {
		Patch(context.Context, string, types.PatchType, []byte, metav1.PatchOptions, ...string) (*unstructured.Unstructured, error)
	}, name string, status any) {
		b, _ := json.Marshal(map[string]any{"status": status})
		_, _ = r.Patch(ctx, name, types.MergePatchType, b, metav1.PatchOptions{}, "status")
	}
	for ctx.Err() == nil {
		time.Sleep(50 * time.Millisecond)
		for _, w := range workloads {
			r := k.dyn.Resource(deployments).Namespace(w.ns)
			if d, err := r.Get(ctx, w.name, metav1.GetOptions{}); err == nil {
				n, _, _ := unstructured.NestedInt64(d.Object, "spec", "replicas")
				patch(r, w.name, map[string]any{"observedGeneration": d.GetGeneration(), "replicas": n, "updatedReplicas": n, "readyReplicas": n, "availableReplicas": n})
			}
		}
		token, _ := k.data(ctx, secrets, tunnelNS, "cloudflare-api")
		set, _ := k.data(ctx, configMaps, tunnelNS, "cloudflare-tunnel-settings")
		if token["CLOUDFLARE_API_TOKEN"] == "" || set["TUNNEL_NAME"] == "" {
			continue
		}
		r := k.dyn.Resource(routes).Namespace(tunnelNS)
		if l, err := r.List(ctx, metav1.ListOptions{}); err == nil {
			for _, x := range l.Items {
				patch(r, x.GetName(), map[string]any{"state": "Ready", "message": "ok"})
			}
		}
	}
}

func TestInstall(t *testing.T) {
	cfg := startAPI(t)
	pollEvery, settle = 100*time.Millisecond, 0
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	k, err := newKube(cfg)
	if err != nil {
		t.Fatal(err)
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(poll(ctx, time.Minute, func() (bool, error) {
		_, err := k.dyn.Resource(namespaces).Get(ctx, "default", metav1.GetOptions{})
		return err == nil, nil
	}))

	cloud := newCloud(t, cfg.Host)
	probed := probeLogin
	ep := endpoints{cloudflare: cloud.URL, digitalocean: cloud.URL,
		publicIP: func(context.Context) (string, error) { return "192.0.2.77", nil },
		probe:    func(context.Context, string) probeResult { return probed }}
	run := func(cfg *rest.Config, o options, answers string) (string, error) {
		var out bytes.Buffer
		u := &ui{in: bufio.NewReader(strings.NewReader(answers)), out: &out, interactive: true,
			secret: func() (string, error) { return "", fmt.Errorf("a secret was asked for") }}
		err := install(ctx, u, o, target{context: "do-nyc1-test", cluster: "do-nyc1-test", config: cfg}, ep)
		return out.String(), err
	}
	refuse := func(name string, cfg *rest.Config, o options, answers, want string) {
		t.Helper()
		out, err := run(cfg, o, answers)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: got %v, want %q\n%s", name, err, want, out)
		}
		if _, err := k.dyn.Resource(namespaces).Get(ctx, "headlamp", metav1.GetOptions{}); err == nil {
			t.Fatalf("%s: something was installed", name)
		}
	}
	good := options{hostname: "headlamp.example.com", allow: "@example.com", tunnel: "test"}
	t.Setenv("CLOUDFLARE_API_TOKEN", "cf-token")
	t.Setenv("CLOUDFLARE_ACCESS_TOKEN", "access-token")
	t.Setenv("DIGITALOCEAN_ACCESS_TOKEN", "do-token")

	// Refusals, before anything is installed.
	refuse("wrong cluster", cfg, good, "n\n", "stopped")
	if n := len(cloud.calls); n != 0 {
		t.Fatalf("%d outside calls before the cluster was confirmed", n)
	}
	refuse("firewall declined", cfg, good, "y\nn\n", "stopped")
	if len(cloud.find("PUT", "/v2/kubernetes/clusters/c1")) != 0 {
		t.Fatal("the firewall was changed without a yes")
	}
	refuse("no Cilium", cfg, good, "y\ny\n", "Cilium")
	if got := strings.Join(cloud.allowed, " "); got != "192.0.2.50/32 192.0.2.10/32 192.0.2.77/32" {
		t.Fatal("firewall list:", got)
	}
	viewer := rest.CopyConfig(cfg)
	viewer.BearerToken = "viewer-token"
	refuse("not an admin", viewer, good, "y\n", "not a cluster admin")

	objs, err := parseBundle([]byte(cilium))
	must(err)
	must(k.apply(ctx, objs))
	refuse("no nodes", cfg, good, "y\n", "no node is ready")
	_, err = k.dyn.Resource(nodes).Create(ctx, &unstructured.Unstructured{Object: map[string]any{"apiVersion": "v1", "kind": "Node", "metadata": map[string]any{"name": "n1"}}}, metav1.CreateOptions{})
	must(err)
	_, err = k.dyn.Resource(nodes).Patch(ctx, "n1", types.MergePatchType, []byte(`{"status":{"conditions":[{"type":"Ready","status":"True"}]}}`), metav1.PatchOptions{}, "status")
	must(err)

	bad := good
	bad.hostname = "headlamp.elsewhere.com"
	refuse("foreign zone", cfg, bad, "y\n", "no Cloudflare zone")
	bad = good
	bad.tunnel = "taken"
	refuse("shared tunnel", cfg, bad, "y\n", "exists already")
	refuse("final no", cfg, good, "y\nn\n", "stopped")
	if len(cloud.find("POST", "/accounts/acct/access/apps")) != 0 {
		t.Fatal("an Access application was created before the final yes")
	}

	// Headlamp answering without a login: the hostname is withdrawn.
	go operate(ctx, k)
	probed = probeOpen
	out, err := run(cfg, good, "y\ny\n")
	if err == nil || !strings.Contains(err.Error(), "withdrawn again") {
		t.Fatalf("open URL: %v\n%s", err, out)
	}
	rs, err := k.dyn.Resource(routes).Namespace(tunnelNS).List(ctx, metav1.ListOptions{})
	must(err)
	if len(rs.Items) != 0 {
		t.Fatal("the open hostname is still published")
	}

	// The normal run.
	probed = probeLogin
	keel, err := k.data(ctx, secrets, "keel", "keel-auth")
	must(err)
	if len(keel["BASIC_AUTH_PASSWORD"]) < 40 {
		t.Fatal("no Keel password")
	}
	out, err = run(cfg, good, "y\ny\n")
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	for _, s := range []string{"cf-token", "access-token", "do-token", keel["BASIC_AUTH_PASSWORD"]} {
		if strings.Contains(out, s) {
			t.Fatal("a secret was printed")
		}
	}
	post := cloud.find("POST", "/accounts/acct/access/apps")
	if len(post) == 0 || post[0].auth != "access-token" || !strings.Contains(post[0].body, `"email_domain":{"domain":"example.com"}`) {
		t.Fatalf("Access application: %+v", post)
	}
	token, err := k.data(ctx, secrets, tunnelNS, "cloudflare-api")
	must(err)
	if token["CLOUDFLARE_API_TOKEN"] == "" {
		t.Fatal("the tunnel manager's token is missing")
	}
	for _, d := range token {
		if strings.Contains(d, "YWNjZXNzLXRva2Vu") { // base64 of access-token
			t.Fatal("the Access token was stored")
		}
	}

	// Again, with the tunnel stopped meanwhile: scale, password and settings stay.
	must(k.merge(ctx, deployments, tunnelNS, "cloudflared", map[string]any{"spec": map[string]any{"replicas": 0}}))
	if out, err = run(cfg, options{hostname: "none"}, "y\ny\n"); err != nil {
		t.Fatalf("again: %v\n%s", err, out)
	}
	d, err := k.dyn.Resource(deployments).Namespace(tunnelNS).Get(ctx, "cloudflared", metav1.GetOptions{})
	must(err)
	if n, _, _ := unstructured.NestedInt64(d.Object, "spec", "replicas"); n != 0 {
		t.Error("running it again restarted a stopped tunnel")
	}
	again, err := k.data(ctx, secrets, "keel", "keel-auth")
	must(err)
	if again["BASIC_AUTH_PASSWORD"] != keel["BASIC_AUTH_PASSWORD"] {
		t.Error("running it again changed Keel's password")
	}
	set, err := k.data(ctx, configMaps, tunnelNS, "cloudflare-tunnel-settings")
	must(err)
	if set["TUNNEL_NAME"] != "test" || set["CLOUDFLARE_ACCOUNT_ID"] != "acct" {
		t.Error("running it again lost the tunnel settings:", set)
	}
}

// Enough of Cilium's CRD for the bundle's policies to be accepted.
const cilium = `
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: { name: ciliumnetworkpolicies.cilium.io }
spec:
  group: cilium.io
  scope: Namespaced
  names: { kind: CiliumNetworkPolicy, plural: ciliumnetworkpolicies, singular: ciliumnetworkpolicy }
  versions:
    - name: v2
      served: true
      storage: true
      schema: { openAPIV3Schema: { type: object, x-kubernetes-preserve-unknown-fields: true } }
`
