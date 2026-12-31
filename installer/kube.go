package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
)

const (
	fieldManager = "headlamp-install"
	// Values people may change later (tokens, settings) have another owner than the bundle, so
	// applying the bundle again, which ships them empty, does not remove them.
	settingsManager = "headlamp-install-settings"
	tunnelNS        = "cloudflare-tunnel"
)

var (
	namespaces  = schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}
	nodes       = schema.GroupVersionResource{Version: "v1", Resource: "nodes"}
	secrets     = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	configMaps  = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	pods        = schema.GroupVersionResource{Version: "v1", Resource: "pods"}
	deployments = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}
	crds        = schema.GroupVersionResource{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}
	routes      = schema.GroupVersionResource{Group: "tunnel.risingtidegroup.github.io", Version: "v1alpha1", Resource: "tunnelroutes"}
)

type workload struct{ ns, name string }

var workloads = []workload{{"headlamp", "headlamp"}, {tunnelNS, "cloudflare-tunnel-manager"}, {tunnelNS, "cloudflared"}, {"keel", "keel"}}

type kube struct {
	dyn    dynamic.Interface
	disco  *discovery.DiscoveryClient
	mapper *restmapper.DeferredDiscoveryRESTMapper
}

func newKube(cfg *rest.Config) (*kube, error) {
	cfg = rest.CopyConfig(cfg)
	cfg.QPS, cfg.Burst, cfg.Timeout = 20, 40, 30*time.Second
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, err
	}
	d, err := discovery.NewDiscoveryClientForConfig(cfg)
	if err != nil {
		return nil, err
	}
	return &kube{dyn, d, restmapper.NewDeferredDiscoveryRESTMapper(memory.NewMemCacheClient(d))}, nil
}

func parseBundle(raw []byte) ([]*unstructured.Unstructured, error) {
	var out []*unstructured.Unstructured
	dec := yaml.NewYAMLOrJSONDecoder(bytes.NewReader(raw), 4096)
	for {
		o := &unstructured.Unstructured{}
		if err := dec.Decode(&o.Object); errors.Is(err, io.EOF) {
			return out, nil
		} else if err != nil {
			return nil, err
		}
		if len(o.Object) > 0 {
			out = append(out, o)
		}
	}
}

// unmanaged lists the bundle's Deployments that exist but were not installed by this program.
func (k *kube) unmanaged(ctx context.Context) ([]string, error) {
	var out []string
	for _, w := range workloads {
		d, err := k.dyn.Resource(deployments).Namespace(w.ns).Get(ctx, w.name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		ours := false
		for _, m := range d.GetManagedFields() {
			ours = ours || m.Manager == fieldManager
		}
		if !ours {
			out = append(out, w.ns+"/"+w.name)
		}
	}
	return out, nil
}

// apply server-side-applies every object in order; after a CRD it waits until it is served.
func (k *kube) apply(ctx context.Context, objs []*unstructured.Unstructured) error {
	for _, o := range objs {
		id := o.GetKind() + " " + strings.TrimPrefix(o.GetNamespace()+"/"+o.GetName(), "/")
		gvk := o.GroupVersionKind()
		m, err := k.mapper.RESTMapping(gvk.GroupKind(), gvk.Version)
		if err != nil {
			return fmt.Errorf("%s: %w", id, err)
		}
		var r dynamic.ResourceInterface = k.dyn.Resource(m.Resource)
		if m.Scope.Name() == meta.RESTScopeNameNamespace {
			r = k.dyn.Resource(m.Resource).Namespace(o.GetNamespace())
		}
		if gvk.Kind == "Deployment" {
			// Keep the current scale: a stopped tunnel or a paused Keel stays that way.
			live, err := r.Get(ctx, o.GetName(), metav1.GetOptions{})
			if err == nil {
				if n, ok, _ := unstructured.NestedInt64(live.Object, "spec", "replicas"); ok {
					o = o.DeepCopy()
					_ = unstructured.SetNestedField(o.Object, n, "spec", "replicas")
				}
			} else if !apierrors.IsNotFound(err) {
				return fmt.Errorf("%s: %w", id, err)
			}
		}
		if _, err := r.Apply(ctx, o.GetName(), o, metav1.ApplyOptions{FieldManager: fieldManager, Force: true}); err != nil {
			return fmt.Errorf("%s: %w", id, err)
		}
		if gvk.Kind == "CustomResourceDefinition" {
			if err := poll(ctx, time.Minute, func() (bool, error) {
				crd, err := k.dyn.Resource(crds).Get(ctx, o.GetName(), metav1.GetOptions{})
				return err == nil && condition(crd, "Established") == "True", nil
			}); err != nil {
				return fmt.Errorf("%s was not established: %w", id, err)
			}
			k.mapper.Reset()
		}
	}
	return nil
}

func condition(o *unstructured.Unstructured, kind string) string {
	list, _, _ := unstructured.NestedSlice(o.Object, "status", "conditions")
	for _, c := range list {
		if m, ok := c.(map[string]any); ok && m["type"] == kind {
			s, _ := m["status"].(string)
			return s
		}
	}
	return ""
}

func (k *kube) merge(ctx context.Context, gvr schema.GroupVersionResource, ns, name string, patch map[string]any) error {
	b, err := json.Marshal(patch)
	if err != nil {
		return err
	}
	_, err = k.dyn.Resource(gvr).Namespace(ns).Patch(ctx, name, types.MergePatchType, b, metav1.PatchOptions{FieldManager: settingsManager})
	return err
}

// data reads a Secret's or ConfigMap's data; nil when it does not exist.
func (k *kube) data(ctx context.Context, gvr schema.GroupVersionResource, ns, name string) (map[string]string, error) {
	o, err := k.dyn.Resource(gvr).Namespace(ns).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	d, _, err := unstructured.NestedStringMap(o.Object, "data")
	return d, err
}

// rolledOut reports whether a Deployment runs its current version; if not, why.
func (k *kube) rolledOut(ctx context.Context, w workload) (bool, string) {
	d, err := k.dyn.Resource(deployments).Namespace(w.ns).Get(ctx, w.name, metav1.GetOptions{})
	if err != nil {
		return false, err.Error()
	}
	num := func(f ...string) int64 { n, _, _ := unstructured.NestedInt64(d.Object, f...); return n }
	want := num("spec", "replicas")
	if num("status", "observedGeneration") >= d.GetGeneration() && num("status", "updatedReplicas") >= want &&
		num("status", "availableReplicas") >= want && num("status", "replicas") == num("status", "updatedReplicas") {
		return true, ""
	}
	list, err := k.dyn.Resource(pods).Namespace(w.ns).List(ctx, metav1.ListOptions{LabelSelector: "app.kubernetes.io/name=" + w.name})
	if err != nil {
		return false, err.Error()
	}
	for _, p := range list.Items {
		sts, _, _ := unstructured.NestedSlice(p.Object, "status", "containerStatuses")
		for _, s := range sts {
			m, _ := s.(map[string]any)
			if reason, _, _ := unstructured.NestedString(m, "state", "waiting", "reason"); reason != "" && reason != "ContainerCreating" {
				msg, _, _ := unstructured.NestedString(m, "state", "waiting", "message")
				return false, strings.TrimSpace(reason + " " + msg)
			}
		}
		if condition(&p, "PodScheduled") == "False" {
			return false, "a pod cannot be scheduled"
		}
	}
	return false, "still starting"
}

func (k *kube) waitRollouts(ctx context.Context, limit time.Duration, ws []workload) error {
	why := map[string]string{}
	err := poll(ctx, limit, func() (bool, error) {
		clear(why)
		for _, w := range ws {
			if ok, reason := k.rolledOut(ctx, w); !ok {
				why[w.ns+"/"+w.name] = reason
			}
		}
		return len(why) == 0, nil
	})
	if err != nil {
		return fmt.Errorf("not running after %s: %v", limit, why)
	}
	return nil
}

// managerError asks cloudflare-tunnel-manager, through the API server's service proxy, why its
// last pass failed; "" when it did not or cannot be asked.
func (k *kube) managerError(ctx context.Context) string {
	raw, err := k.disco.RESTClient().Get().
		AbsPath("/api/v1/namespaces/" + tunnelNS + "/services/http:cloudflare-tunnel-manager:http/proxy/api/status").DoRaw(ctx)
	if err != nil {
		return ""
	}
	var s struct {
		LastPass *struct {
			OK    bool
			Error string
		}
	}
	if json.Unmarshal(raw, &s) != nil || s.LastPass == nil || s.LastPass.OK {
		return ""
	}
	return s.LastPass.Error
}

var pollEvery = 3 * time.Second

func poll(ctx context.Context, limit time.Duration, done func() (bool, error)) error {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	for {
		if ok, err := done(); ok || err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(pollEvery):
		}
	}
}
